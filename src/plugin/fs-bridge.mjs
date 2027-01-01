import { msg } from "../shared/messages.mjs"
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs"
import { dirname, relative, resolve, sep } from "node:path"
import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"
import { randomUUID } from "node:crypto"
import { inside } from "../session/context.mjs"
import { nodeCommand, requirePipes } from "../shared/node-runtime.mjs"

const writer = fileURLToPath(new URL("./fs-write.mjs", import.meta.url))
const maxBytes = 10 * 1024 * 1024
const invalid = () => Object.assign(Error(msg("invalidFile")), { code: -32602 })
const denied = () => Object.assign(Error(msg("denied")), { code: -32000 })
const writeFailed = () => Object.assign(Error(msg("write")), { code: -32603 })
const positive = (n) => Number.isSafeInteger(n) && n > 0
const sameFile = (a, b) => a?.dev === b?.dev && a?.ino === b?.ino

function directory(path) {
  const stat = lstatSync(path)
  if (!stat.isDirectory() || realpathSync(path) !== path) throw invalid()
  return stat
}

// Use one unambiguous permission resource. An alias must not turn a denied
// file into an allowed path, including via a parent symlink or hard link.
function inspect(cwd, path, write) {
  if (!inside(cwd, path)) throw invalid()
  const file = resolve(cwd, path)
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (stat ? !stat.isFile() || stat.nlink !== 1 || stat.size > maxBytes || realpathSync(file) !== file : !write)
    throw invalid()
  let ancestor = dirname(file)
  while (ancestor !== cwd && !lstatSync(ancestor, { throwIfNoEntry: false })) ancestor = dirname(ancestor)
  return { file, stat, ancestor, parent: directory(ancestor) }
}

function verifyTarget(cwd, target, write) {
  const latest = inspect(cwd, target.file, write)
  if (
    target.ancestor !== latest.ancestor ||
    !sameFile(target.parent, latest.parent) ||
    !sameFile(target.stat, latest.stat) ||
    (write && target.stat?.ctimeMs !== latest.stat?.ctimeMs)
  )
    throw invalid()
}

// Node has no mkdirat/linkat. A private process can use its own working
// directory as the pinned directory handle without changing OpenCode's cwd.
function commitText({ file, stat, ancestor, parent }, content, check, signal) {
  const identity = ({ dev, ino }) => ({ dev, ino })
  const header = {
    file,
    ancestor,
    parent: identity(parent),
    original: stat && { ...identity(stat), ctimeMs: stat.ctimeMs },
  }
  const child = spawn(nodeCommand(), [writer], { cwd: ancestor, env: {}, stdio: ["pipe", "pipe", "ignore"] })
  requirePipes(child)
  return new Promise((resolve, reject) => {
    let sent = false,
      stopped = false,
      killTimer
    // EOF before commit lets the writer remove its own staging file. Once
    // permission has gone out the atomic operation may already have run.
    function stop() {
      if (sent || stopped) return
      stopped = true
      child.stdin.end()
    }
    const timer = setTimeout(() => {
      stop()
      // Allow the child to see EOF and unlink its temporary file first.
      killTimer = setTimeout(() => child.kill("SIGKILL"), 2_000)
      killTimer.unref?.()
    }, 30_000)
    timer.unref?.()
    child.on("error", stop)
    child.stdin.on("error", stop)
    child.stdout.on("error", stop)
    child.once("close", (code) => {
      const failed = code === 74 && !stopped && !signal?.aborted
      stopped = true
      clearTimeout(timer)
      clearTimeout(killTimer)
      signal?.removeEventListener("abort", stop)
      if (code === 0 && sent) resolve({})
      else reject(failed ? writeFailed() : denied())
    })
    child.stdout.once("data", async (data) => {
      if (stopped || data.toString() !== "?") return stop()
      try {
        await check()
        if (stopped || signal?.aborted) return stop()
        sent = true
        child.stdin.end("commit\n")
      } catch {
        stop()
      }
    })
    signal?.addEventListener("abort", stop, { once: true })
    child.stdin.write(JSON.stringify({ ...header, content }) + "\n")
  })
}

function readText(fd, size, line, limit) {
  const bytes = Buffer.alloc(size)
  for (let at = 0; at < size;) {
    const n = readSync(fd, bytes, at, size - at, at)
    if (!n) throw invalid()
    at += n
  }
  if (bytes.includes(0)) throw invalid()
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
  if (line == null && limit == null) return text
  // Avoid allocating one string per line for a newline-heavy 10 MiB file.
  let start = 0
  for (let i = 1; i < line; i++) {
    start = text.indexOf("\n", start) + 1
    if (!start) return ""
  }
  let end = start - 1
  for (let i = 0; i < limit; i++) {
    end = text.indexOf("\n", end + 1)
    if (end < 0) break
  }
  return !limit || end < 0 ? text.slice(start) : text.slice(start, end).replace(/\r$/, "")
}

// Unlike a native tool, permission.assert has no tool fiber for OpenCode to
// interrupt. Associate only our own tagged requests with their originating
// turn, whether the permission event arrives before or after cancellation.
export function turnPermissions(ctx) {
  const pending = new Map()
  return {
    asked: (request) => pending.get(request.metadata?.agyTurnRequest)?.(request),
    async authorize(input, signal) {
      if (!signal || !ctx.permission.reply) return ctx.permission.assert(input)
      const tag = randomUUID()
      let requestID
      const withdraw = () => {
        if (!requestID) return
        void ctx.permission.reply({ sessionID: input.sessionID, requestID, decision: "reject" }).catch(() => {})
      }
      pending.set(tag, (request) => {
        if (request.sessionID !== input.sessionID || request.source || request.action !== input.action || requestID)
          return
        requestID = request.id
        if (signal.aborted) withdraw()
        else signal.addEventListener("abort", withdraw, { once: true })
      })
      try {
        return await ctx.permission.assert({ ...input, metadata: { agyTurnRequest: tag } })
      } finally {
        pending.delete(tag)
        signal.removeEventListener("abort", withdraw)
      }
    },
  }
}

export function createFsBridge(
  ctx,
  { cwd, sessionID, getAgent, isReadOnly, isActiveTurn, validate, authorize = (input) => ctx.permission.assert(input) },
) {
  return async (method, params, current = () => true, signal) => {
    const write = method === "fs/write_text_file"
    const { sessionId, path, content, line, limit } = params ?? {}
    // Node cannot safely reproduce a Windows DACL on replacement files.
    if (write && process.platform !== "darwin") throw denied()
    if (
      (!write && method !== "fs/read_text_file") ||
      typeof path !== "string" ||
      (sep !== "\\" && path.includes("\\")) ||
      (line != null && !positive(line)) ||
      (limit != null && !positive(limit)) ||
      (write && (typeof content !== "string" || content.includes("\0") || Buffer.byteLength(content) > maxBytes))
    )
      throw invalid()
    const agent = getAgent()
    const guard = () => {
      if (
        signal?.aborted ||
        !current() ||
        !isActiveTurn(sessionId) ||
        agent !== getAgent() ||
        typeof agent !== "string" ||
        !agent ||
        (write && (agent === "plan" || isReadOnly()))
      )
        throw denied()
    }
    const check = async () => {
      guard()
      try {
        await validate()
      } catch {
        throw denied()
      }
      guard()
    }
    await check()
    let target
    try {
      target = inspect(cwd, path, write)
    } catch {
      throw invalid()
    }
    const { file, stat } = target
    // OpenCode 2.6.7 applies "edit" even when its write tool creates a file.
    // Also honor a project rule specifically limiting new-file writes.
    const actions = write ? (stat ? ["edit"] : ["edit", "write"]) : ["read"]
    try {
      for (const action of actions) {
        guard()
        if (
          (await authorize(
            { sessionID, agent, action, resources: [relative(cwd, file).split(sep).join("/")] },
            signal,
          )) === false
        )
          throw denied()
      }
    } catch {
      throw denied()
    }
    await check()
    // Open the original without truncation to enforce OS permissions as
    // well as the host rule, and check that it is still the approved file.
    guard()
    let fd
    try {
      verifyTarget(cwd, target, write)
      if (stat) {
        const access = write ? constants.O_WRONLY : constants.O_RDONLY
        fd = openSync(file, access | constants.O_NOFOLLOW | constants.O_NONBLOCK)
        const opened = fstatSync(fd)
        if (!opened.isFile() || opened.nlink !== 1 || opened.size > maxBytes || !sameFile(stat, opened)) throw invalid()
        if (!write) return { content: readText(fd, opened.size, line, limit) }
      }
      guard()
      return await commitText(target, content, check, signal)
    } catch (error) {
      if (write && error?.code === -32603) throw writeFailed()
      if (error?.code === -32602 || error?.code === "ERR_ENCODING_INVALID_ENCODED_DATA") throw invalid()
      throw denied()
    } finally {
      if (fd !== undefined) closeSync(fd)
    }
  }
}
