import { msg } from "../shared/messages.mjs"
// One authorized ACP write. All mutations use single names relative to the
// process's current directory. A renamed parent cannot redirect those calls.
import { execFileSync } from "node:child_process"
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs"
import { basename, dirname, join, relative } from "node:path"
import { randomUUID } from "node:crypto"
import { createInterface } from "node:readline"

const same = (a, b) => a && b && a.dev === b.dev && a.ino === b.ino
const stat = (name) => lstatSync(name, { throwIfNoEntry: false })
const check = (valid) => {
  if (!valid) throw Object.assign(Error(msg("stale")), { code: "STALE" })
}

function system(bin, args, ...files) {
  return execFileSync(bin, args, {
    env: {},
    stdio: ["ignore", "pipe", "pipe", ...files],
    encoding: "utf8",
    timeout: 10_000,
    killSignal: "SIGKILL",
  })
}

// Never put contents under an inherited sharing rule. Remove the ACL on the
// pinned empty directory before creating the file, including for new files.
function isolate(slot, folder) {
  const fd = openSync(slot, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    check(same(folder, fstatSync(fd)))
    system("/bin/chmod", ["-N", "/dev/fd/3"], fd)
    const current = fstatSync(fd)
    check(same(current, stat(slot)) && current.uid === process.getuid() && !(current.mode & 0o077))
    if (acl(slot).length) throw Error(msg("staging"))
  } finally {
    closeSync(fd)
  }
}

const acl = (name) =>
  system("/bin/ls", ["-ledq", "./" + name])
    .split("\n")
    .slice(1)
    .filter(Boolean)

// macOS copyFileSync omits ACLs and extended attributes. Give cp only pinned
// descriptors. Its output descriptor shares the copy offset, so keep a
// separate, zero-offset descriptor for the replacement text.
function copyMetadata(name, original, temp, staged) {
  const from = openSync(name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  let to
  try {
    const source = fstatSync(from)
    check(same(original, source) && source.nlink === 1 && source.ctimeMs === original.ctimeMs)
    to = openSync(temp, constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    check(same(staged, fstatSync(to)))
    system("/bin/cp", ["-p", "/dev/fd/3", "/dev/fd/4"], from, to)
    // cp -p copies explicit ACLs, but the private directory no longer
    // supplies inherited entries. Restore their original order or stop.
    const entries = acl(name)
    for (const row of entries) {
      const inherited = /^\s*(\d+): (.+) inherited (allow|deny) (.+)$/.exec(row)
      if (!inherited) continue
      const [, index, who, rule, rights] = inherited
      system("/bin/chmod", ["+ai#", index, `${who} ${rule} ${rights}`, "/dev/fd/3"], to)
    }
    if (acl(temp).join("\n") !== entries.join("\n")) throw Error(msg("acl"))
    const result = fstatSync(to)
    if (result.uid !== source.uid || result.gid !== source.gid) throw Error(msg("owner"))
    ftruncateSync(to, 0)
  } finally {
    if (to !== undefined) closeSync(to)
    closeSync(from)
  }
}

// On rollback, walk up from the pinned cwd. Stop at a changed directory,
// an existing ancestor, or anything concurrently added to an empty parent.
function removeEmptyParents(created) {
  for (const { child, parent, part } of created.reverse()) {
    try {
      if (!same(child, stat("."))) return
      process.chdir("..")
      if (!same(parent, stat(".")) || !same(child, stat(part))) return
      rmdirSync(part)
    } catch {
      return
    }
  }
}

async function commit({ file, original, ancestor, parent, content }, commands, created) {
  const verifyDirectory = () => {
    check(same(parent, stat(".")) && same(parent, stat(ancestor)) && realpathSync(ancestor) === ancestor)
  }
  verifyDirectory()
  const path = relative(ancestor, dirname(file))
  for (const part of path ? path.split("/") : []) {
    check(part !== ".." && part !== ".")
    const missing = !stat(part)
    if (missing) mkdirSync(part, { mode: 0o755 })
    const child = stat(part)
    check(child?.isDirectory())
    if (missing) created.push({ child, parent, part })
    process.chdir(part)
    ancestor = join(ancestor, part)
    parent = child
    verifyDirectory()
  }

  const name = basename(file)
  const slot = `.agy-${randomUUID()}.tmp`
  const protectedSlot = process.platform === "darwin"
  const temp = protectedSlot ? join(slot, "text") : slot
  let fd, staged, folder
  try {
    // Copied attributes can grant access before publication. Keep the
    // replacement inside a private directory until the host confirms.
    if (protectedSlot) {
      mkdirSync(slot, { mode: 0o700 })
      folder = stat(slot)
      check(folder.isDirectory() && folder.uid === process.getuid() && !(folder.mode & 0o077))
      isolate(slot, folder)
    }
    fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
    staged = fstatSync(fd)
    verifyDirectory()
    if (original && protectedSlot) copyMetadata(name, original, temp, staged)
    writeFileSync(fd, content)
    fsyncSync(fd)
    // The host revalidates the turn after staging. EOF means cancellation.
    writeSync(1, "?")
    check((await commands.next()).value === "commit")
    verifyDirectory()
    if (original) {
      const current = stat(name)
      check(same(original, current) && current.nlink === 1 && current.ctimeMs === original.ctimeMs)
      fchmodSync(fd, current.mode & 0o777)
    }
    closeSync(fd)
    fd = undefined
    verifyDirectory()
    if (protectedSlot) check(same(folder, stat(slot)))
    const ready = stat(temp)
    check(same(staged, ready) && ready.nlink === 1)
    if (original) {
      const latest = stat(name)
      check(same(original, latest) && latest.ctimeMs === original.ctimeMs)
      renameSync(temp, name)
      verifyDirectory()
    } else {
      linkSync(temp, name)
      try {
        verifyDirectory()
      } catch (error) {
        if (same(staged, stat(name))) unlinkSync(name)
        throw error
      }
    }
  } finally {
    if (fd !== undefined) closeSync(fd)
    if (!protectedSlot || same(folder, stat(slot))) {
      if (same(staged, stat(temp))) unlinkSync(temp)
      if (protectedSlot) rmdirSync(slot)
    }
  }
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity })
const commands = input[Symbol.asyncIterator]()
const created = []
try {
  await commit(JSON.parse((await commands.next()).value), commands, created)
} catch (error) {
  removeEmptyParents(created)
  // Never pass filesystem details or the original path to the peer.
  process.exitCode = error.code === "STALE" ? 1 : 74
} finally {
  input.close()
  process.stdin.destroy()
}
