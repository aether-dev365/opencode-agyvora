import { msg, currentLocale } from "../../shared/messages.mjs"
import { execFile, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import {
  accessSync,
  closeSync,
  constants,
  createReadStream,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs"
import { homedir, tmpdir } from "node:os"
import { mkdtemp, rm } from "node:fs/promises"
import { delimiter, dirname, isAbsolute, join, relative, sep, parse } from "node:path"
import { executable, isLocal, contains, toolEnv } from "../../shared/platform.mjs"
import { CompatibilityError, requireVersion } from "../../config/compatibility.mjs"
import manifest from "../../../package.json" with { type: "json" }
import { CliError, diagnoses, cliFailure } from "./diagnostics.mjs"
import { timings } from "../../config/options.mjs"

// SHA-256 of the signed macOS arm64 binaries in Google's verified archives.
const releases = new Map([
  ["13582618a5470511c1fdecfb77f725757076785defb807e6803a06413e43f926", "1.6.4"],
  ["23261008e761db731c5537785fbd0352fa2b90bef97f63668d7b37a6f9d63b3b", "1.6.5"],
  ["dc6d00ab3927a299eb2acaab8495966a5546b2b03301f11f4ef174e44ce16aa5", "1.6.7"],
])
const home = homedir()
export const releaseVersion = /^[1-9]\d*\.\d+\.\d+$/
export const googleRequirement =
  'anchor apple generic and identifier "cli" and certificate leaf[subject.OU] = "EQHXZ8M8AV" ' +
  "and certificate leaf[field.1.2.840.113635.100.6.1.13] exists"

export function cliPath() {
  const configured = process.env.AGYVORA_PATH || process.env.OPENCODE_AGY_PATH
  if (configured && !isLocal(configured)) throw new CliError(msg("absolute"))
  const dirs = [join(home, ".local/bin"), ...(process.env.PATH ?? "").split(delimiter).filter((dir) => isLocal(dir))]
  const path = configured || dirs.map((dir) => join(dir, executable("agy"))).find((p) => existsSync(p))
  if (!path) throw new CliError(diagnoses().missing)
  try {
    return realpathSync(path)
  } catch (error) {
    throw cliFailure(error, "verify")
  }
}
// Historical read-only records stay at their original location. Never enroll or copy trust.
export const trustFile = join(home, ".local/share/opencode-agy-acp/trusted-cli.json")

export function workspace(input) {
  if (input?.startsWith("~/")) input = join(home, input.slice(2))
  if (isLocal(input)) {
    try {
      const cwd = realpathSync(input)
      const root = realpathSync(home)
      const child = relative(root, cwd).split(sep)[0]
      if (
        isLocal(cwd) &&
        statSync(cwd).isDirectory() &&
        cwd !== parse(cwd).root &&
        !contains(cwd, root) &&
        !(contains(root, cwd) && (child.startsWith(".") || (process.platform === "win32" && /^appdata$/i.test(child))))
      )
        return cwd
    } catch {}
  }
  throw new Error(msg("workspace"))
}

export function childEnv(source) {
  const env = toolEnv(home, source)
  for (const key of ["USER", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE"]) {
    if (source[key]) env[key] = source[key]
  }
  const safe = (value) => typeof value === "string" && value && !/[\x00-\x1f\x7f]/.test(value)
  for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"]) {
    for (const key of [name, name.toLowerCase()]) if (safe(source[key])) env[key] = source[key]
  }
  for (const key of ["SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS"]) {
    if (safe(source[key]) && isAbsolute(source[key])) env[key] = source[key]
  }
  return env
}

export function trustedEntries(path, allowMissing = false) {
  const owner = process.getuid()
  const check = (st, mode) => {
    if (st.uid !== owner || (st.mode & 0o7777) !== mode) throw Error(msg("trustAccess"))
  }
  const dir = lstatSync(dirname(path))
  check(dir, 0o700)
  if (!dir.isDirectory()) throw Error(msg("trustDir"))
  const file = lstatSync(path, { throwIfNoEntry: false })
  if (!file && allowMissing) return {}
  if (!file?.isFile()) throw Error(msg("trustRecord"))
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    check(stat, 0o600)
    if (
      !stat.isFile() ||
      stat.dev !== file.dev ||
      stat.ino !== file.ino ||
      stat.nlink !== 1 ||
      stat.size > 128 * 1024
    ) {
      throw Error(msg("trustRecord"))
    }
    const { entries } = JSON.parse(readFileSync(fd, "utf8"))
    if (
      !entries ||
      typeof entries !== "object" ||
      Array.isArray(entries) ||
      !Object.entries(entries).every(
        ([key, version]) => /^[a-f0-9]{64}$/.test(key) && typeof version === "string" && releaseVersion.test(version),
      )
    )
      throw Error(msg("trustFormat"))
    return entries
  } finally {
    closeSync(fd)
  }
}

const sameExecutable = (a, b) => ["dev", "ino", "size", "mtimeNs", "ctimeNs"].every((k) => a[k] === b[k])

export function checkExecutable(path, before) {
  const st = lstatSync(path, { bigint: true })
  if (process.platform !== "win32" && st.mode & 0o022n) throw new CliError(diagnoses().permission)
  if (!st.isFile() || (before && !sameExecutable(st, before))) {
    throw Error(msg("replaced"))
  }
  accessSync(path, constants.X_OK)
  return st
}

export async function cliDigest(path, before = checkExecutable(path)) {
  const hash = createHash("sha256")
  for await (const buf of createReadStream(path, { flags: constants.O_RDONLY | constants.O_NOFOLLOW })) hash.update(buf)
  checkExecutable(path, before)
  return hash.digest("hex")
}

async function probeVersion(path, before, signed) {
  const run = (bin, args, stage) =>
    new Promise((resolve, reject) => {
      execFile(
        bin,
        args,
        {
          cwd: parse(path).root,
          env: childEnv(process.platform === "win32" ? process.env : {}),
          timeout: 30_000,
          killSignal: "SIGKILL",
          encoding: "utf8",
          windowsHide: true,
        },
        (error, out) => (error ? reject(cliFailure(error, stage)) : resolve(out.trim())),
      )
    })
  if (signed)
    await run(
      "/usr/bin/codesign",
      ["--verify", "--strict", "--check-notarization", "-R=" + googleRequirement, path],
      "signature",
    )
  checkExecutable(path, before)
  const version = await run(path, ["--version"], "version")
  checkExecutable(path, before)
  if (!releaseVersion.test(version)) throw new CliError(diagnoses().version)
  return version
}

// Share pending and successful checks for the same file, never a trust-store decision.
const verified = new Map()
export async function verifyCli(path, store = trustFile) {
  return (await verifiedCommand(path, store)).version
}

async function verifiedCommand(path, store = trustFile) {
  try {
    const before = checkExecutable(path)
    const checked = (version) => ({ version: requireVersion("agy", version), before })
    const key = JSON.stringify([realpathSync(path), currentLocale()])
    let entry = verified.get(key)
    if (!entry || !sameExecutable(entry.stat, before)) {
      entry = { stat: before, digest: cliDigest(path, before) }
      verified.set(key, entry)
      entry.digest.catch(() => {
        if (verified.get(key) === entry) verified.delete(key)
      })
    }
    const digest = await entry.digest
    checkExecutable(path, before)
    const pin = process.env.AGYVORA_SHA256 ?? process.env.OPENCODE_AGY_SHA256
    if (pin !== undefined) {
      if (pin.toLowerCase() !== digest) throw new CliError(msg("pinMismatch"))
      entry.pinned ??= probeVersion(path, before, false).catch((error) => {
        entry.pinned = undefined
        throw error
      })
      const pinned = await entry.pinned
      checkExecutable(path, before)
      return checked(pinned)
    }
    if (process.platform !== "darwin") throw new CliError(msg("unverified"))
    const version = releases.get(digest)
    if (version) return checked(version)
    // Legacy records allow offline verification without another platform check.
    if (existsSync(store)) {
      try {
        const trusted = trustedEntries(store)[digest]
        if (trusted) return checked(trusted)
      } catch (err) {
        if (err instanceof CompatibilityError) throw err
      }
    }
    entry.signed ??= probeVersion(path, before, true).catch((err) => {
      entry.signed = undefined
      throw err
    })
    const signed = await entry.signed
    checkExecutable(path, before)
    return checked(signed)
  } catch (error) {
    throw cliFailure(error, "verify")
  }
}

// The offline probe exercises the same argument ordering and initialization
// contract as a live session, without opening a conversation.
export function acpArgs(agent, { defaultCustomizations, processPerSession, orchestrator } = {}) {
  const args = ["acp", "--sandbox"]
  if (orchestrator !== undefined) {
    const { planner, executor } = orchestrator ?? {}
    if (![planner, executor].every((id) => typeof id === "string" && /^[a-zA-Z0-9][\w.-]{0,159}$/.test(id))) {
      throw new Error(msg("orchestrator"))
    }
    // --settings is a global, process-local override, not an acp flag.
    args.unshift("--settings", JSON.stringify({ orchestrator: { planner, executor } }))
  }
  if (!defaultCustomizations) args.push("--include-default-customizations=false")
  if (processPerSession) args.push("--process-per-session")
  if (agent) args.push("--agent", agent)
  return args
}

export function initializeParams(files) {
  return {
    protocolVersion: 1,
    clientInfo: { name: manifest.name, version: manifest.version },
    clientCapabilities: {
      fs: { readTextFile: files, writeTextFile: files && process.platform === "darwin" },
      terminal: false,
      session: { compaction: {}, tokenUsage: {} },
    },
  }
}

export function checkHello(hello, version) {
  if (
    hello?.protocolVersion !== 1 ||
    hello.agentInfo?.name !== "Antigravity ACP Server" ||
    (version && hello.agentInfo.version !== version)
  ) {
    throw new CompatibilityError("agy")
  }
  requireVersion("agy", hello.agentInfo.version)
  return hello.agentCapabilities ?? {}
}

export async function launch(cwd, agent, options = {}) {
  const bin = cliPath()
  const { version, before } = await verifiedCommand(bin)
  if (workspace(cwd) !== cwd) throw new Error(msg("pathChanged"))
  const args = acpArgs(agent, options)
  options.checkProfile?.()
  checkExecutable(bin, before)
  const child = spawn(bin, args, {
    cwd,
    env: { ...childEnv(process.env), AGYVORA_BRIDGE: "1", OPENCODE_AGY_BRIDGE: "1" },
    stdio: ["pipe", "pipe", "ignore"],
  })
  child.cliVersion = version
  return child
}

// These two official read-only commands do not need to open a project or
// create an ACP session. Keep all input, flags and the working directory fixed.
export async function queryCli(kind, signal, timeout = timings().queryTimeoutMs) {
  const args = kind === "models" ? ["models"] : kind === "usage" ? ["usage", "--json"] : undefined
  if (!args) throw new Error(msg("unknownQuery"))
  signal?.throwIfAborted()
  const limit = AbortSignal.timeout(timeout)
  const wait = signal ? AbortSignal.any([signal, limit]) : limit
  try {
    return await runQuery(args, wait)
  } catch (error) {
    if (wait.aborted && wait.reason === limit.reason) throw new CliError(msg("timeout"))
    signal?.throwIfAborted()
    throw error
  }
}

async function runQuery(args, signal) {
  const bin = cliPath()
  // Another session can still be using the same bounded verification probe.
  const stop = Promise.withResolvers()
  const abort = () => stop.reject(signal.reason)
  signal.addEventListener("abort", abort, { once: true })
  let command
  try {
    command = await Promise.race([verifiedCommand(bin), stop.promise])
  } finally {
    signal.removeEventListener("abort", abort)
  }
  signal.throwIfAborted()
  const cwd = await mkdtemp(join(tmpdir(), "opencode-agy-query-"))
  try {
    signal.throwIfAborted()
    return await new Promise((resolve, reject) => {
      checkExecutable(bin, command.before)
      const child = execFile(
        bin,
        args,
        {
          cwd,
          env: childEnv(process.env),
          killSignal: "SIGKILL",
          maxBuffer: 256 * 1024,
          encoding: "utf8",
        },
        (error, output) => {
          if (error) reject(cliFailure(error))
          else resolve(output)
        },
      )
      // execFile forwards an AbortSignal to spawn without its configured killSignal.
      const stopChild = () => {
        // Descendants can keep inherited pipes open after the CLI exits.
        child.stdout?.destroy()
        child.stderr?.destroy()
        child.kill("SIGKILL")
        reject(signal.reason)
      }
      signal.addEventListener("abort", stopChild, { once: true })
      child.once("close", () => signal.removeEventListener("abort", stopChild))
      child.stdin?.end()
    })
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
}
