import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path"
import { contains, isLocal } from "../shared/platform.mjs"

const formats = new Map([
  [".png", ["image/png", Buffer.from("89504e470d0a1a0a", "hex")]],
  [".jpg", ["image/jpeg", Buffer.from("ffd8ff", "hex")]],
  [".gif", ["image/gif", Buffer.from("GIF8")]],
  [".webp", ["image/webp", Buffer.from("RIFF")]],
])

// Only the extension and the numbered suffix come from the completion text.
// The authorized stem and the model must both come from the starting tool.
function savedImages(text, { path, model, jobID }) {
  const [header, line] = text.split("\n", 2)
  if (header !== `<background-result kind="image" id="${jobID}" state="completed">`) return []
  const saved =
    /^(?:Image request finished\. )?Saved (image|\d+(?: of \d+)? images): (.+) \(([^()\r\n]+)\)(?:\.|; stopped at .+)$/.exec(
      line,
    )
  if (!saved || saved[3] !== model) return []
  const files = saved[1] === "image" ? [saved[2]] : saved[2].split(", ")
  if (saved[1] !== "image" && Number.parseInt(saved[1], 10) !== files.length) return []
  return files.filter((file, i) => {
    const extension = extname(file)
    return formats.has(extension) && file === path + (i ? `-${i}` : "") + extension
  })
}

function collectTools(message, cwd, jobs, paths) {
  function started({ input, metadata }) {
    if (metadata?.jobID) jobs.set(metadata.jobID, { input, metadata, start: message.time?.created })
  }
  for (const part of message.content ?? []) {
    if (part.type !== "tool" || part.executed || part.state?.status !== "completed") continue
    const { input, metadata, content } = part.state
    // The host already renders a read that returned the same image.
    if (
      part.name === "read" &&
      typeof input?.path === "string" &&
      Array.isArray(content) &&
      content.some((p) => p.type === "file" && p.mime?.startsWith("image/"))
    )
      paths.delete(resolve(cwd, input.path))
    if (message.model?.providerID !== "agy-agent" || !/^agy_[0-9a-f]{32}$/.test(part.id)) continue
    if (part.name === "generate_image") started(part.state)
    if (part.name === "execute" && Array.isArray(metadata?.toolCalls)) {
      for (const call of metadata.toolCalls) {
        if (call?.tool === "generate_image" && call.status === "completed") started(call)
      }
    }
  }
}

function imagePaths(messages, reports, { cwd, sessionID }) {
  const pending = new Map(
    reports.filter((r) => r.source === "generate_image" && r.state === "completed").map((r) => [r.id, r]),
  )
  const jobs = new Map(),
    paths = new Map()
  const temp = join(realpathSync(tmpdir()), "opencode", "images")
  for (const message of messages) {
    if (message.type === "location-switched") {
      jobs.clear()
      paths.clear()
      continue
    }
    if (message.type === "assistant" && !message.error) collectTools(message, cwd, jobs, paths)
    const notice = message.metadata
    if (message.type !== "synthetic" || notice?.source !== "generate_image") continue
    // Consume the first terminal notice even if a later duplicate woke this turn.
    const job = jobs.get(notice.jobID)
    jobs.delete(notice.jobID)
    const report = pending.get(message.id)
    if (!report || report.text !== message.text || notice.state !== "completed" || notice.jobID !== report.jobID)
      continue
    const stem = job?.metadata.path
    if (
      !isLocal(stem) ||
      stem !== notice.path ||
      resolve(stem) !== stem ||
      /[\x7f-\x9f]/.test(stem) ||
      (process.platform !== "win32" && /[\\:]/.test(stem))
    )
      continue
    const external = job.input?.path == null
    if (external) {
      if (
        !/^ses_[\w-]+$/.test(sessionID) ||
        dirname(stem) !== join(temp, sessionID) ||
        !/^image_[\w-]+$/.test(basename(stem))
      )
        continue
    } else {
      if (typeof job.input.path !== "string") continue
      const requested = resolve(cwd, job.input.path)
      if (requested.slice(0, requested.length - extname(requested).length) !== stem) continue
    }
    for (const file of savedImages(message.text, job.metadata)) {
      if (!external && (!contains(cwd, file) || contains(temp, file))) continue
      paths.set(file, { external, start: job.start, end: message.time?.created })
    }
  }
  return paths
}

function readImage(file, before) {
  const same = (st) =>
    st.isFile() &&
    st.nlink === 1 &&
    st.dev === before.dev &&
    st.ino === before.ino &&
    st.size === before.size &&
    st.ctimeMs === before.ctimeMs
  if (realpathSync(file) !== file) return
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    if (!same(fstatSync(fd))) return
    const bytes = Buffer.alloc(before.size)
    for (let offset = 0; offset < bytes.length;) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, offset)
      if (!n) return
      offset += n
    }
    if (!same(fstatSync(fd)) || !same(lstatSync(file)) || realpathSync(file) !== file) return
    const [mime, header] = formats.get(extname(file))
    if (
      !bytes.subarray(0, header.length).equals(header) ||
      (mime === "image/webp" && bytes.toString("ascii", 8, 12) !== "WEBP")
    )
      return
    return { type: "file", name: basename(file), mime, uri: `data:${mime};base64,${bytes.toString("base64")}` }
  } finally {
    closeSync(fd)
  }
}

export async function imagePreviews(messages, reports, options) {
  const { sessionID, agent, cwd, authorize, validate, signal } = options
  let remaining = 20 * 1024 * 1024
  const images = []
  const check = async (action, resource) => {
    signal.throwIfAborted()
    return (await authorize({ sessionID, agent, action, resources: [resource] }, signal)) !== false
  }
  for (const [file, { external, start, end }] of imagePaths(messages, reports, options)) {
    if (images.length >= 16 || !remaining) break
    try {
      if (external && !(await check("external_directory", join(dirname(file), "*")))) continue
      const before = lstatSync(file)
      if (
        !before.isFile() ||
        before.nlink !== 1 ||
        !before.size ||
        before.size > remaining ||
        realpathSync(file) !== file
      )
        continue
      const changed = Math.floor(before.ctimeMs)
      if (changed < start || changed > end) continue
      if (!(await check("read", external ? file : relative(cwd, file).split(sep).join("/")))) continue
      await validate()
      signal.throwIfAborted()
      remaining -= before.size
      const image = readImage(file, before)
      if (image) images.push(image)
    } catch {
      // A removed file or a denied preview must not lose the completed answer.
      if (signal.aborted) return []
    }
  }
  return images
}
