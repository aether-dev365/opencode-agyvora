import test from "node:test"
import assert from "node:assert/strict"
import { EventEmitter, once } from "node:events"
import { PassThrough } from "node:stream"
import { homedir, tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import fs, {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs"
import { createHash } from "node:crypto"
import { syncBuiltinESMExports } from "node:module"
import childProcess, { spawnSync } from "node:child_process"
import { Socket } from "node:net"
import { canListen } from "../fixtures/listeners.mjs"
import { deadline } from "../src/shared/deadline.mjs"
import { Rpc } from "../src/agents/agy/transport.mjs"
import { workspace, verifyCli, childEnv } from "../src/agents/agy/cli.mjs"
import { registerMenu } from "../src/plugin/menu.mjs"
import { pathToFileURL } from "node:url"

const windows = process.platform === "win32"

test("an idle or absolute deadline alone cannot hold the process open", (t) => {
  const timers = () => process.getActiveResourcesInfo().filter((type) => type === "Timeout").length
  const before = timers()
  const timer = deadline(15, 60, assert.fail)
  t.after(timer.stop)
  timer.progress()
  assert.equal(timers(), before)
})

test("socket preflight skips when listen succeeds but the sandbox denies connect", async (t) => {
  const reasons = []
  t.mock.method(Socket.prototype, "connect", function () {
    process.nextTick(() => this.destroy(Object.assign(Error("denied"), { code: "EPERM" })))
    return this
  })
  assert.equal(await canListen({ skip: (reason) => reasons.push(reason) }, false, false), false)
  assert.match(reasons[0], /local IPC.*E(PERM|ACCES)/)
  await assert.rejects(canListen(t, false, true), { code: "EPERM" })
})

test("only a project may be opened; paths are canonical", () => {
  for (const path of ["/", homedir(), "~/", "~/.config", ".", "", "/path/that/does/not/exist"]) {
    assert.throws(() => workspace(path))
  }
  assert.equal(workspace(resolve("test/..")), process.cwd())
})

test("a HOME alias cannot make the home directory or its settings a project", (t) => {
  const root = mkdtempSync(join(tmpdir(), "agy-home-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, "real/.config"), { recursive: true })
  symlinkSync(join(root, "real"), join(root, "alias"), windows ? "junction" : "dir")
  const child = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import assert from "node:assert/strict"
    import { workspace } from "./src/agents/agy/cli.mjs"
    assert.throws(() => workspace("~/"))
    assert.throws(() => workspace("~/.config"))
    assert.equal(workspace(process.cwd()), process.cwd())
  `,
    ],
    { env: { HOME: join(root, "alias"), USERPROFILE: join(root, "alias") }, encoding: "utf8" },
  )
  assert.equal(child.status, 0, child.stderr)
})

test("personal compactHost validates only the chosen scope and rejects shadowing roles", (t) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "agy-user-role-")))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const child = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import assert from "node:assert/strict"
    import { execFileSync } from "node:child_process"
    import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
    import { checkHostProfile } from "./host-profile.mjs"
    const { join } = await import("node:path")
    const project = join(process.env.HOME, "project"), cwd = join(project, "nested")
    const dir = process.env.HOME + "/.gemini/config/agents"
    const file = dir + "/opencode-host-v1.md"
    const bytes = execFileSync(process.execPath, ["host-profile.mjs"])
    const verify = () => checkHostProfile(cwd, "user", project)
    mkdirSync(dir, { recursive: true })
    mkdirSync(cwd, { recursive: true })
    assert.throws(verify, /opencode-host-v1/)
    writeFileSync(file, bytes)
    verify()
    assert.throws(() => checkHostProfile(cwd), /opencode-host-v1/)
    mkdirSync(project + "/.agents/agents/opencode-host-v1", { recursive: true })
    writeFileSync(project + "/.agents/agents/opencode-host-v1/agent.md", "different")
    assert.throws(verify, /opencode-host-v1/)
    const alias = process.env.HOME + "/alias"
    symlinkSync(project, alias, process.platform === "win32" ? "junction" : "dir")
    assert.throws(() => checkHostProfile(cwd, "user", project + "/"), /opencode-host-v1/)
    assert.throws(() => checkHostProfile(cwd, "user", alias), /opencode-host-v1/)
    rmSync(project + "/.agents", { recursive: true })
    checkHostProfile(cwd, "user", alias)
    assert.throws(() => checkHostProfile(cwd, "user", dir), /opencode-host-v1/)
    assert.throws(() => checkHostProfile(cwd, "user", project + "/gone"), /opencode-host-v1/)
    mkdirSync(cwd + "/.agents/agents", { recursive: true })
    writeFileSync(cwd + "/.agents/agents/opencode-host-v1.md", "different")
    assert.throws(verify, /opencode-host-v1/)
    rmSync(cwd + "/.agents", { recursive: true })
    writeFileSync(file, Buffer.alloc(bytes.length))
    assert.throws(verify, /opencode-host-v1/)
    rmSync(file)
    writeFileSync(dir + "/other", bytes)
    symlinkSync("other", file)
    assert.throws(verify, /opencode-host-v1/)
  `,
    ],
    { env: { HOME: home, USERPROFILE: home }, encoding: "utf8", timeout: 10_000 },
  )
  assert.equal(child.status, 0, child.stderr)
})

test("rejects a different executable before launch and omits inherited billing settings", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agy-unlisted-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  await assert.rejects(verifyCli(process.execPath, join(dir, "trusted-cli.json")), /AGY/)
  const env = childEnv({
    LANG: "en_US.UTF-8",
    PATH: "/project",
    GEMINI_API_KEY: "unused",
    GOOGLE_APPLICATION_CREDENTIALS: "/not-a-file",
    GOOGLE_CLOUD_PROJECT: "none",
    OTHER: "unused",
  })
  assert.equal(env.HOME, homedir())
  assert.equal(env.LANG, "en_US.UTF-8")
  assert.ok(!env.PATH.includes("/project"))
  assert.deepEqual(
    Object.keys(env).filter((k) => /GOOGLE|GEMINI|OTHER/.test(k)),
    [],
  )
})

test("child tools get a fixed search path and only safe proxy and CA settings", () => {
  const env = childEnv({
    HOME: "/project",
    LANG: "zh_CN.UTF-8",
    HTTPS_PROXY: "http://127.0.0.1:7890",
    no_proxy: "localhost",
    SSL_CERT_FILE: "/etc/ssl/cert.pem",
    HTTP_PROXY: "bad\nvalue",
    NODE_EXTRA_CA_CERTS: "relative/cert.pem",
    GEMINI_API_KEY: "secret",
    PATH: "/project",
    ALL_PROXY: "",
    all_proxy: "bad\x7fvalue",
  })
  assert.equal(env.HTTPS_PROXY, "http://127.0.0.1:7890")
  assert.equal(env.no_proxy, "localhost")
  assert.equal(env.SSL_CERT_FILE, "/etc/ssl/cert.pem")
  if (windows) assert.ok(env.PATH.includes("System32"))
  else assert.ok(env.PATH.startsWith(join(homedir(), ".local/bin") + ":"))
  assert.ok(!env.PATH.includes("/project"))
  for (const key of ["HTTP_PROXY", "ALL_PROXY", "all_proxy", "NODE_EXTRA_CA_CERTS", "GEMINI_API_KEY"]) {
    assert.equal(env[key], undefined)
  }
})

test("profile entry without import.meta.main prints the full template only on direct invocation", (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "agy-entry-")))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, "profile.mjs")
  mkdirSync(join(dir, "src/shared"), { recursive: true })
  writeFileSync(
    join(dir, "src/shared/messages.mjs"),
    readFileSync(new URL("../src/shared/messages.mjs", import.meta.url)),
  )
  writeFileSync(
    path,
    "delete import.meta.main\n" + readFileSync(new URL("../host-profile.mjs", import.meta.url), "utf8"),
  )
  const direct = spawnSync(process.execPath, [path], { encoding: "utf8" })
  assert.equal(direct.status, 0, direct.stderr)
  assert.match(direct.stdout, /^---\nname: opencode-host-v1\n/)
  assert.equal(direct.stdout, spawnSync(process.execPath, ["host-profile.mjs"], { encoding: "utf8" }).stdout)
  const imported = spawnSync(process.execPath, ["--input-type=module", "-e", 'import "./profile.mjs"'], { cwd: dir })
  assert.equal(imported.status, 0, imported.stderr.toString())
  assert.equal(imported.stdout.length, 0)
  const viaArgument = spawnSync(process.execPath, [
    "--input-type=module",
    "-e",
    "await import(process.argv[1])",
    pathToFileURL(path).href,
  ])
  assert.equal(viaArgument.status, 0, viaArgument.stderr.toString())
  assert.equal(viaArgument.stdout.length, 0)
})

if (!windows)
  test("CLI diagnosis distinguishes inaccessible executables and missing files without paths", async (t) => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "agy-diagnosis-")))
    t.after(() => rmSync(home, { recursive: true, force: true }))
    const file = join(home, "PRIVATE")
    await assert.rejects(verifyCli(file), (e) => /not found/.test(e.message) && !e.message.includes(home))
    writeFileSync(file, "not executable", { mode: 0o600 })
    await assert.rejects(verifyCli(file), (e) => /permissions/.test(e.message) && !e.message.includes(home))
  })

if (!windows)
  test("shared CLI probe failures retain the language of each caller", async (t) => {
    const home = mkdtempSync(join(tmpdir(), "agy-locale-"))
    t.after(() => rmSync(home, { force: true, recursive: true }))
    const bin = join(home, "agy")
    const bytes = "#!/bin/sh\nexit 1\n"
    writeFileSync(bin, bytes, { mode: 0o700 })
    const result = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
      import {verifyCli} from "./src/agents/agy/cli.mjs"
      import {localized} from "./src/shared/messages.mjs"
      import assert from "node:assert/strict"
      const errors=await Promise.all(["en","zh-CN"].map(locale=>localized({options:{locale}},()=>verifyCli(process.env.HOME+"/agy").catch(e=>e.message))()))
      assert.match(errors[0],/version/)
      assert.match(errors[1],/版本/)
    `,
      ],
      { env: { HOME: home, AGYVORA_SHA256: createHash("sha256").update(bytes).digest("hex") }, encoding: "utf8" },
    )
    assert.equal(result.status, 0, result.stderr)
  })

if (!windows)
  test("CLI diagnosis of signature, version and timeout errors never echoes the process output", async (t) => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "agy-diagnosis-")))
    t.after(() => rmSync(home, { recursive: true, force: true }))
    const file = join(home, "PRIVATE")
    writeFileSync(file, "fixture", { mode: 0o700 })
    const result = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
    import child from "node:child_process"
    import { syncBuiltinESMExports } from "node:module"
    import assert from "node:assert/strict"
    Object.defineProperty(process, "platform", {value:"darwin"})
    let fault
    child.execFile = (bin, args, options, cb) => {
      if (fault === "timeout") return cb(Object.assign(Error("PRIVATE"), {killed:true}))
      if (fault === "signature") return cb(Error("PRIVATE"))
      cb(null, "PRIVATE")
    }
    syncBuiltinESMExports()
    const { verifyCli } = await import("./src/agents/agy/cli.mjs")
    for (const [kind, pattern] of [["signature", /signature/], ["timeout", /timed out/], ["version", /version/]]) {
      fault = kind
      await assert.rejects(verifyCli(process.env.OPENCODE_AGY_PATH), err =>
        pattern.test(err.message) && !err.message.includes("PRIVATE"))
    }
  `,
      ],
      { env: { HOME: home, OPENCODE_AGY_PATH: file }, encoding: "utf8" },
    )
    assert.equal(result.status, 0, result.stderr)
  })

for (const kind of ["models", "acp"]) {
  test(`${kind} rechecks the verified executable identity after preparation`, (t) => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "agy-identity-")))
    t.after(() => rmSync(home, { recursive: true, force: true }))
    const bin = join(home, "agy.exe")
    writeFileSync(bin, "inert fixture", { mode: 0o700 })
    const result = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
      import assert from "node:assert/strict"
      import fs from "node:fs"
      import promises from "node:fs/promises"
      import child from "node:child_process"
      import {syncBuiltinESMExports} from "node:module"
      const stat = fs.lstatSync, temp = promises.mkdtemp
      let changed = false
      fs.lstatSync = (...args) => {
        const value = stat(...args)
        if (changed && args[0] === process.env.AGYVORA_PATH && args[1]?.bigint) value.ino += 1n
        return value
      }
      promises.mkdtemp = async (...args) => {
        const dir = await temp(...args)
        changed = true
        return dir
      }
      child.spawn = () => assert.fail("unexpected ACP launch")
      child.execFile = (_, args, options, callback) => {
        assert.deepEqual(args, ["--version"])
        callback(null, "1.6.7")
      }
      syncBuiltinESMExports()
      const {launch, queryCli} = await import("./src/agents/agy/cli.mjs")
      const work = process.env.KIND === "models" ? queryCli("models") :
        launch(fs.realpathSync(process.cwd()), undefined, {checkProfile() { changed = true }})
      await assert.rejects(work, /has changed/)
    `,
      ],
      {
        encoding: "utf8",
        env: {
          HOME: home,
          USERPROFILE: home,
          KIND: kind,
          AGYVORA_PATH: bin,
          AGYVORA_SHA256: createHash("sha256").update("inert fixture").digest("hex"),
          ...(windows && { SystemRoot: process.env.SystemRoot, TEMP: home, TMP: home }),
        },
      },
    )
    assert.equal(result.status, 0, result.stderr)
  })
}

if (!windows)
  test("an unsafe trust store still requires a valid signature, shared across concurrent launches", (t) => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "agy-signed-")))
    t.after(() => rmSync(home, { recursive: true, force: true }))
    const path = join(home, "agy")
    writeFileSync(path, "signed fixture", { mode: 0o700 })
    const dir = join(home, ".local/share/opencode-agy-acp")
    mkdirSync(dir, { recursive: true })
    chmodSync(dir, 0o755)
    writeFileSync(join(dir, "trusted-cli.json"), "{}")
    const result = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
    import child from "node:child_process"
    import { writeFileSync } from "node:fs"
    import { syncBuiltinESMExports } from "node:module"
    import assert from "node:assert/strict"
    Object.defineProperty(process, "platform", { value: "darwin" })
    const calls = []
    let reject = true
    child.execFile = (bin, args, options, callback) => {
      calls.push([bin, args])
      if (reject) return callback(Error("invalid signature"))
      callback(null, bin === process.env.OPENCODE_AGY_PATH ? "1.8.0" : "")
    }
    child.spawn = (bin, args, { env }) => ({ bin, args, env })
    syncBuiltinESMExports()
    const { launch } = await import("./src/agents/agy/cli.mjs")
    const start = () => launch(process.cwd(), "my-reviewer")
    await assert.rejects(start(), /AGY/)
    assert.deepEqual(calls.map(c => c[0]), ["/usr/bin/codesign"])
    reject = false
    const [peer] = await Promise.all([start(), start()])
    await start()
    assert.deepEqual(calls.slice(1).map(c => c[0]), ["/usr/bin/codesign", process.env.OPENCODE_AGY_PATH])
    assert.equal(peer.bin, process.env.OPENCODE_AGY_PATH)
    assert.deepEqual(peer.args.slice(-2), ["--agent", "my-reviewer"])
    assert.ok(peer.args.includes("--include-default-customizations=false"))
    assert.ok(!peer.args.includes("--process-per-session"))
    const compact = await launch(process.cwd(), "opencode-host-v1", { processPerSession: true })
    assert.deepEqual(compact.args, ["acp", "--sandbox", "--include-default-customizations=false",
      "--process-per-session", "--agent", "opencode-host-v1"])
    assert.equal(compact.env.OPENCODE_AGY_BRIDGE, "1")
    const full = await launch(process.cwd(), undefined, { defaultCustomizations: true })
    assert.ok(!full.args.includes("--include-default-customizations=false"))
    assert.equal(peer.args[0], "acp")
    assert.equal(peer.env.OPENCODE_AGY_BRIDGE, "1")
    assert.ok(peer.args.includes("--sandbox"))
    assert.equal(calls[0][0], "/usr/bin/codesign")
    assert.match(calls[0][1].join(" "), /EQHXZ8M8AV/)
    assert.equal(peer.cliVersion, "1.8.0")
    const { Session } = await import("./src/session/session.mjs")
    const orchestrator = { planner: "gemini-4-neon-high", executor: "gemini-helium-low" }
    let argv
    child.spawn = (_, args) => { argv = args; throw Error("captured argv") }
    syncBuiltinESMExports()
    const session = new Session(process.cwd(), {
      agent: "opencode-host-v1", processPerSession: true, orchestrator: { ...orchestrator, mode: "auto" },
    })
    await assert.rejects(session.connect(), /captured argv/)
    assert.deepEqual(argv, ["--settings", JSON.stringify({ orchestrator }), ...compact.args])
    for (const executor of ["--unsafe", "a\\nb", "../path", null, {}]) {
      await assert.rejects(launch(process.cwd(), undefined, { orchestrator: { ...orchestrator, executor } }), /Orchestrator/)
    }
    writeFileSync(peer.bin, "signed fixturE")
    reject = true
    await assert.rejects(start(), /AGY/)
  `,
      ],
      { env: { HOME: home, OPENCODE_AGY_PATH: path }, encoding: "utf8" },
    )
    assert.equal(result.status, 0, result.stderr)
  })

function hookFixture(t, linked = false) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "agy-hook-")))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const home = join(dir, linked ? "alias" : "home")
  mkdirSync(join(dir, "home"))
  if (linked) symlinkSync(join(dir, "home"), home, windows ? "junction" : "dir")
  const conversationId = "a1c04e42-ed91-4d27-bd39-a2677d8b661f"
  function run(name, args = {}, enabled = true) {
    const input = name ? JSON.stringify({ hookEventName: "PreToolUse", conversationId, toolCall: { name, args } }) : "{"
    const result = spawnSync(process.execPath, ["opencode-hook.mjs"], {
      input,
      env: { HOME: home, USERPROFILE: home, ...(enabled && { OPENCODE_AGY_BRIDGE: "1" }) },
      encoding: "utf8",
      timeout: 3000,
    })
    assert.equal(result.status, 0, result.stderr)
    assert.doesNotMatch(result.stdout + result.stderr, /PRIVATE/)
    return JSON.parse(result.stdout)
  }
  return { home, conversationId, run, root: join(home, ".gemini/antigravity-cli") }
}

test("the PreToolUse hook redirects AGY built-ins only in bridge sessions", (t) => {
  const { home, conversationId, run, root } = hookFixture(t)
  assert.deepEqual(run("run_command", {}, false), {})
  assert.deepEqual(run("call_mcp_tool", { ServerName: "opencode_host", ToolName: "read" }), {})
  for (const name of [
    "read_file",
    "write_file",
    "edit_file",
    "run_command",
    "ask_question",
    "invoke_subagent",
    "schedule",
    "manage_task",
    "define_subagent",
    "manage_subagents",
    "search_web",
    "run_workflow",
    "swarm",
    "send_message",
  ]) {
    const denied = run(name, { Path: "/PRIVATE", CommandLine: "PRIVATE" })
    assert.equal(denied.decision, "deny", name)
    assert.match(denied.reason, /opencode_host/)
  }
  assert.equal(run(null).decision, "deny")
  const schemas = join(root, "mcp/opencode_host"),
    steps = join(root, `brain/${conversationId}/.system_generated/steps/16`)
  for (const dir of [schemas, steps]) mkdirSync(dir, { recursive: true })
  const schema = join(schemas, "read.json"),
    output = join(steps, "output.txt")
  for (const file of [schema, output]) writeFileSync(file, "PRIVATE")
  symlinkSync(output, join(schemas, "escape.json"))
  for (const Path of [schema, schema.replace(home, "~"), output]) assert.deepEqual(run("read_file", { Path }), {})
  for (const Path of [
    join(schemas, "escape.json"),
    `${schemas}/../bad.json`,
    "read.json",
    output.replace(conversationId, "other"),
    output.replace("output.txt", "metadata.json"),
    schema.replace("opencode_host", "other"),
  ]) {
    assert.equal(run("read_file", { Path }).decision, "deny", Path)
  }
  assert.equal(run("edit_file", { Path: schema }).decision, "deny")
})

test("PreToolUse leaves only reads of regular builtin Markdown files to AGY", (t) => {
  const { home, run, root } = hookFixture(t)
  const skills = join(root, "builtin/skills/cli")
  const doc = join(skills, "SKILL.md"),
    guide = join(root, "builtin/guide.md")
  const outside = join(root, "private.md"),
    config = join(skills, "config.json")
  const link = join(skills, "link.md"),
    directory = join(skills, "folder.md")
  mkdirSync(directory, { recursive: true })
  for (const file of [doc, guide, outside, config]) writeFileSync(file, "PRIVATE")
  symlinkSync(outside, link)
  for (const Path of [guide, doc, doc.replace(home, "~")]) assert.deepEqual(run("read_file", { Path }), {})
  for (const Path of [config, directory, outside, link, `${root}/builtin/../private.md`]) {
    assert.equal(run("read_file", { Path }).decision, "deny", Path)
  }
  for (const name of ["edit_file", "write_file"]) assert.equal(run(name, { Path: doc }).decision, "deny")
})

test("PreToolUse accepts a symlinked HOME but no links below the AGY root", (t) => {
  const { home, conversationId, run, root } = hookFixture(t, true)
  for (const suffix of [
    "mcp/opencode_host/read.json",
    `brain/${conversationId}/.system_generated/steps/1/output.txt`,
    "builtin/skills/cli/SKILL.md",
  ]) {
    const file = join(root, suffix)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, "PRIVATE")
    for (const Path of [file, file.replace(home, "~"), realpathSync(file)])
      assert.deepEqual(run("read_file", { Path }), {})
  }
  const link = join(root, "builtin/alias")
  symlinkSync(join(root, "builtin/skills/cli"), link, windows ? "junction" : "dir")
  assert.equal(run("read_file", { Path: join(link, "SKILL.md") }).decision, "deny")
})

if (!windows)
  test("Linux requires a pin even with matching private records", (t) => {
    const home = mkdtempSync(join(tmpdir(), "agy-linux-"))
    t.after(() => rmSync(home, { recursive: true, force: true }))
    const bin = join(home, "agy")
    const bytes = "#!/bin/sh\necho 1.6.7\n"
    const hash = createHash("sha256").update(bytes).digest("hex")
    writeFileSync(bin, bytes, { mode: 0o700 })
    writeFileSync(join(home, "record.json"), JSON.stringify({ entries: { [hash]: "1.6.7" } }), { mode: 0o600 })
    const result = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
      import assert from "node:assert/strict"
      Object.defineProperty(process,"platform",{value:"linux"})
      const {verifyCli}=await import("./src/agents/agy/cli.mjs")
      const check=()=>verifyCli(process.env.HOME+"/agy",process.env.HOME+"/record.json")
      await assert.rejects(check())
      process.env.AGYVORA_SHA256="${hash}"
      assert.equal(await check(),"1.6.7")
      process.env.AGYVORA_SHA256="0".repeat(64)
      await assert.rejects(check())
    `,
      ],
      { env: { HOME: home }, encoding: "utf8" },
    )
    assert.equal(result.status, 0, result.stderr)
  })

if (process.platform === "darwin")
  test("CLI verification shares one digest but rechecks private records and same-size edits", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "agy-digest-"))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const bin = join(dir, "agy"),
      trust = join(dir, "trusted-cli.json")
    const hash = createHash("sha256").update("fixture").digest("hex")
    writeFileSync(bin, "fixture", { mode: 0o700 })
    writeFileSync(trust, JSON.stringify({ entries: { [hash]: "1.6.6" } }), { mode: 0o600 })
    const stream = t.mock.method(fs, "createReadStream")
    syncBuiltinESMExports()
    t.after(() => {
      stream.mock.restore()
      syncBuiltinESMExports()
    })
    const verify = () => verifyCli(bin, trust)
    assert.deepEqual(await Promise.all([verify(), verify()]), ["1.6.6", "1.6.6"])
    assert.equal(await verify(), "1.6.6")
    assert.equal(stream.mock.callCount(), 1)
    chmodSync(trust, 0o644)
    await assert.rejects(verify())
    chmodSync(trust, 0o600)
    assert.equal(await verify(), "1.6.6")
    assert.equal(stream.mock.callCount(), 1)
    writeFileSync(bin, "fixturE")
    await assert.rejects(verify())
    assert.equal(stream.mock.callCount(), 2)
  })

if (process.platform === "darwin")
  for (const field of ["mtimeNs", "ctimeNs"]) {
    test(`same-millisecond CLI replacement is detected when only ${field} changes`, async (t) => {
      const dir = mkdtempSync(join(tmpdir(), "agy-nanos-"))
      t.after(() => rmSync(dir, { recursive: true, force: true }))
      const bin = join(dir, "agy"),
        trust = join(dir, "trusted-cli.json")
      const hash = createHash("sha256").update("fixture").digest("hex")
      writeFileSync(bin, "fixture", { mode: 0o700 })
      writeFileSync(trust, JSON.stringify({ entries: { [hash]: "1.6.6" } }), { mode: 0o600 })
      // Supply a deterministic sub-millisecond clock. Keep the real inode,
      // permissions, streaming reads and private record checks.
      const original = fs.lstatSync
      let delta = 0n
      const clock = t.mock.method(fs, "lstatSync", (path, options) => {
        const st = original(path, options)
        if (path === bin) {
          st.mtimeMs = st.ctimeMs = options?.bigint ? 1000n : 1000
          st.mtimeNs = st.ctimeNs = 1_000_000_000n
          st[field] += delta
        }
        return st
      })
      syncBuiltinESMExports()
      t.after(() => {
        clock.mock.restore()
        syncBuiltinESMExports()
      })
      assert.equal(await verifyCli(bin, trust), "1.6.6")
      writeFileSync(bin, "fixturE")
      delta = 1n
      await assert.rejects(verifyCli(bin, trust), /AGY/)
    })
  }

if (process.platform === "darwin")
  test("a private CLI record requires matching bytes, owner, modes and version format", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "agy-trust-"))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const bin = join(dir, "agy"),
      trust = join(dir, "trusted-cli.json")
    const hash = createHash("sha256").update("fixture").digest("hex")
    const save = (version) => writeFileSync(trust, JSON.stringify({ entries: { [hash]: version } }), { mode: 0o600 })
    writeFileSync(bin, "fixture", { mode: 0o700 })
    await assert.rejects(verifyCli(bin, trust), /AGY/)
    save("1.6.6")
    assert.equal(await verifyCli(bin, trust), "1.6.6")
    for (const [path, mode, original] of [
      [trust, 0o644, 0o600],
      [dir, 0o755, 0o700],
      [bin, 0o600, 0o700],
    ]) {
      chmodSync(path, mode)
      await assert.rejects(verifyCli(bin, trust))
      chmodSync(path, original)
    }
    symlinkSync(trust, join(dir, "alias"))
    await assert.rejects(verifyCli(bin, join(dir, "alias")))
    symlinkSync(dir, join(dir, "alias-dir"))
    await assert.rejects(verifyCli(bin, join(dir, "alias-dir/trusted-cli.json")))
    save("2.0.0")
    await assert.rejects(verifyCli(bin, trust), /1\.6\.7/)
    for (const version of ["0.9.0", "1.x", "1.6.6-beta", 1, null]) {
      save(version)
      await assert.rejects(verifyCli(bin, trust))
    }
    save("1.6.6")
    const user = process.getuid()
    const mock = t.mock.method(process, "getuid", () => user + 1)
    await assert.rejects(verifyCli(bin, trust))
    mock.mock.restore()
    assert.equal(await verifyCli(bin, trust), "1.6.6")
    writeFileSync(bin, "fixturE")
    await assert.rejects(verifyCli(bin, trust))
  })

function link(t, handlers = {}, timing) {
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stdin: new PassThrough(),
    kill() {
      this.killed = true
    },
  })
  const sent = []
  child.stdin.on("data", (data) => sent.push(JSON.parse(data)))
  const rpc = new Rpc(child, handlers, timing)
  const reply = (fields) => child.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...fields }) + "\n")
  t.after(() => rpc.close())
  return { child, sent, rpc, reply }
}

test("ACP dispatch respects the original frame owner and accepts fresh callbacks", async (t) => {
  let owner
  const calls = []
  const { child, sent, reply } = link(t, {
    owner: () => owner,
    permission: async () => {
      calls.push("permission")
    },
    fs: async () => {
      calls.push("file")
    },
  })
  for (const method of ["session/request_permission", "fs/read_text_file"]) {
    const frame = { id: 1, method, params: { sessionId: "chat" } }
    const text = JSON.stringify({ jsonrpc: "2.0", ...frame })
    child.stdout.write(text.slice(0, 6))
    owner = {}
    child.stdout.write(text.slice(6) + "\n")
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(calls, [])
    assert.ok(sent.at(-1).error || sent.at(-1).result.outcome.outcome === "cancelled")
    reply({ ...frame, id: 2 })
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(calls.splice(0), [method.startsWith("fs/") ? "file" : "permission"])
  }
})

test("prompt errors retire the turn before subsequent callbacks in the same read", async (t) => {
  let active = true
  const seen = []
  const { child, sent, rpc } = link(t, { update: () => seen.push(active) })
  const pending = rpc.request("session/prompt", { sessionId: "s", prompt: [{ text: "sample" }] }, undefined, () => {
    active = false
  })
  const frames = [
    { id: sent[0].id, error: { code: -32603 } },
    { method: "session/update", params: { sessionId: "s" } },
  ]
  child.stdout.write(frames.map((f) => JSON.stringify({ jsonrpc: "2.0", ...f }) + "\n").join(""))
  await assert.rejects(pending, { code: -32603 })
  assert.deepEqual(seen, [false])
})

if (!windows)
  test("closing a session during verification prevents ACP launch", (t) => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "agy-cancel-start-")))
    t.after(() => rmSync(home, { recursive: true, force: true }))
    const bin = join(home, "agy")
    mkdirSync(join(home, "project"))
    const bytes = "#!/bin/sh\necho 1.6.7\n"
    writeFileSync(bin, bytes, { mode: 0o700 })
    const result = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
    import child from "node:child_process"
    import {syncBuiltinESMExports} from "node:module"
    import assert from "node:assert/strict"
    let launches=0
    child.spawn=()=>{launches++;throw Error("synthetic launch")}
    syncBuiltinESMExports()
    const {Session}=await import("./src/session/session.mjs")
    const session=new Session(process.env.HOME+"/project",{})
    const pending=session.connect()
    session.close()
    await assert.rejects(pending)
    assert.equal(launches,0)
    await assert.rejects(new Session(process.env.HOME+"/project",{}).connect(),/synthetic launch/)
    assert.equal(launches,1)
  `,
      ],
      {
        env: { HOME: home, AGYVORA_PATH: bin, AGYVORA_SHA256: createHash("sha256").update(bytes).digest("hex") },
        encoding: "utf8",
        timeout: 5000,
      },
    )
    assert.equal(result.status, 0, result.stderr)
  })

if (!windows)
  test("cold queries can time out or abort during CLI verification", (t) => {
    const home = mkdtempSync(join(tmpdir(), "agy-cold-"))
    t.after(() => rmSync(home, { recursive: true, force: true }))
    const bin = join(home, "agy")
    const bytes = `#!/bin/sh
if [ "$1" = "--version" ]; then sleep 1; echo 1.6.7; exit 0; fi
echo unexpected
`
    writeFileSync(bin, bytes, { mode: 0o700 })
    const result = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
    import {queryCli} from "./src/agents/agy/cli.mjs"
    import assert from "node:assert/strict"
    const controller=new AbortController()
    const started=performance.now()
    const aborted=queryCli("models",controller.signal)
    setTimeout(()=>controller.abort(),20)
    await Promise.all([assert.rejects(aborted,{name:"AbortError"}),assert.rejects(queryCli("usage",undefined,100),/timed out/)])
    assert.ok(performance.now()-started < 800)
  `,
      ],
      {
        env: {
          HOME: home,
          TMPDIR: home,
          AGYVORA_PATH: bin,
          AGYVORA_SHA256: createHash("sha256").update(bytes).digest("hex"),
        },
        timeout: 4000,
        encoding: "utf8",
      },
    )
    assert.equal(result.status, 0, result.stderr)
  })

if (!windows)
  test("CLI probes and discovery use hard deadlines for a nonresponsive executable", (t) => {
    const home = mkdtempSync(join(tmpdir(), "agy-hard-stop-"))
    t.after(() => rmSync(home, { force: true, recursive: true }))
    const bin = join(home, "agy")
    const bytes = `#!/bin/sh
if [ "$1" = "--version" ]; then echo 1.6.7; exit 0; fi
trap '' TERM
sleep 3 &
end=$(( $(date +%s) + 3 ))
while [ "$(date +%s)" -lt "$end" ]; do sleep 0.1; done
`
    writeFileSync(bin, bytes, { mode: 0o700 })
    const result = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
    import {queryCli} from "./src/agents/agy/cli.mjs"
    import assert from "node:assert/strict"
    import {readdirSync} from "node:fs"
    for(const kind of ["models","usage"]) await assert.rejects(queryCli(kind,undefined,200),/timed out/)
    assert.deepEqual(readdirSync(process.env.HOME),["agy"])
  `,
      ],
      {
        env: {
          HOME: home,
          TMPDIR: home,
          AGYVORA_PATH: bin,
          AGYVORA_SHA256: createHash("sha256").update(bytes).digest("hex"),
        },
        timeout: 2500,
        encoding: "utf8",
      },
    )
    assert.equal(result.status, 0, result.stderr)
  })

test("a project ACP deadline distinguishes control and task requests", async (t) => {
  const { timings } = await import("../src/config/options.mjs")
  t.mock.timers.enable({ apis: ["setTimeout"] })
  for (const [method, limit] of [
    ["initialize", 2500],
    ["session/prompt", 5000],
  ]) {
    const { rpc } = link(t, {}, timings({ requestTimeoutMs: 2500, taskIdleMs: 5000, taskTimeoutMs: 9000 }))
    const result = assert.rejects(rpc.request(method, { prompt: [{ text: "pending" }] }), /timed out/)
    t.mock.timers.tick(limit - 1)
    assert.equal(rpc.signal.aborted, false)
    t.mock.timers.tick(1)
    assert.equal(rpc.signal.aborted, true)
    await result
  }
})

test("split UTF-8 frames, interleaved responses, and notifications stay distinct", async (t) => {
  const seen = []
  const { child, sent, rpc, reply } = link(t, { update: (p) => seen.push(p) })
  const a = rpc.request("session/list", { cwd: "/project" })
  const b = rpc.request("session/new", { cwd: "/project", mcpServers: [] })
  assert.equal(sent[0].method, "session/list")
  assert.deepEqual(sent[1].params.mcpServers, [])
  const buf = Buffer.from(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { text: "结果" } }) + "\n")
  for (const byte of buf) child.stdout.write(Buffer.from([byte]))
  reply({ id: sent[1].id, result: { sessionId: "new" } })
  reply({ id: sent[0].id, result: { sessions: [] } })
  assert.deepEqual(await b, { sessionId: "new" })
  assert.deepEqual(await a, { sessions: [] })
  assert.deepEqual(seen, [{ text: "结果" }])
  rpc.notify("session/cancel", { sessionId: "new" })
  assert.deepEqual(sent.at(-1), { jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "new" } })
})

test("ACP rejects a single frame above 32 MiB in UTF-8 bytes, even before newline", async (t) => {
  for (const ending of ["x", "测\n"]) {
    const { child, rpc } = link(t)
    const pending = rpc.request("initialize", {})
    const block = Buffer.alloc(1024 * 1024, 32)
    for (let i = 0; i < 31; i++) child.stdout.write(block)
    child.stdout.write(block.subarray(ending === "x" ? 0 : 2))
    assert.ok(!child.killed)
    child.stdout.write(ending)
    if (!child.killed) rpc.close()
    await assert.rejects(pending, /output frame too large/)
    assert.equal(child.killed, true)
  }
})

test("exact AGY prompt failures produce safe English diagnostics and tool interruption reasons", async (t) => {
  const { rpc, reply, sent } = link(t)
  const events = []
  const report = await registerMenu(
    {
      rpc: {
        register: async () => ({
          events: { emit: (name, data) => events.push([name, data]) },
        }),
      },
    },
    {},
  )
  for (const [code, message, match] of [
    [-32603, "The response was blocked by content safety filters.", /[Cc]ontent safety/],
    [-32001, "This feature is not available in your location.", /region/],
  ]) {
    const call = rpc.request("session/prompt", { sessionId: "session", prompt: [{ text: "demo" }] })
    reply({ id: sent.at(-1).id, error: { code, message, data: { detail: "PRIVATE" } } })
    const error = await call.catch((e) => e)
    assert.equal(error.code, code)
    assert.match(error.message, match)
    assert.doesNotMatch(error.message, /PRIVATE|The response|This feature/)
    await report("chat", error)
    assert.match(events.at(-1)[1].reason, match)
  }
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE|The response|This feature/)
  assert.equal(sent.length, 2)
})

test("a similar string, non-task or protocol error cannot be reclassified as a content block", async (t) => {
  const { rpc, reply, sent } = link(t)
  const known = "The response was blocked by content safety filters."
  for (const [method, text, code, message] of [
    ["session/new", "", -32603, known],
    ["session/prompt", "/usage", -32603, known],
    ["session/prompt", "demo", -32603, `PRIVATE ${known}`],
    ["session/prompt", "demo", -32603, known + "\n"],
    ["session/prompt", "demo", -32000, known],
    ["session/prompt", "demo", -32002, known],
    ["session/prompt", "demo", -32800, known],
    ["session/prompt", "demo", -32602, known],
  ]) {
    const call = rpc.request(method, { sessionId: "session", prompt: [{ text }] })
    reply({ id: sent.at(-1).id, error: { code, message, data: { message: known } } })
    await assert.rejects(
      call,
      (e) =>
        e.code === code &&
        !/PRIVATE|[Cc]ontent safety|The response/.test(e.message) &&
        (code === -32000 ? e.message.includes("Sign in") : e.message.includes(`ACP ${code}`)),
    )
  }
})

test("auth errors never echo upstream details or retry; unadvertised file requests are unsupported", async (t) => {
  const { child, sent, rpc, reply } = link(t)
  const pending = rpc.request("session/new", {})
  reply({ id: sent[0].id, error: { code: -32000, message: "SENSITIVE-DIAGNOSTIC" } })
  await assert.rejects(
    pending,
    (e) => e.code === -32000 && e.message.includes("agy acp --login") && !e.message.includes("SENSITIVE"),
  )
  await assert.rejects(rpc.request("authenticate", {}))
  assert.equal(sent.length, 1)
  const data = once(child.stdin, "data")
  reply({ id: 8, method: "fs/read_text_file", params: { path: "ignored" } })
  await data
  assert.equal(sent.at(-1).error.code, -32601)
})

test("ACP file requests extend the matching prompt, return sanitized errors and keep the connection", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const { child, sent, rpc, reply } = link(t, {
    async fs(method, params) {
      if (params.path === "bad") throw Object.assign(Error("private path"), { code: -32602 })
      if (params.path === "full") throw Object.assign(Error("private storage details"), { code: -32603 })
      if (params.path === "blocked") throw Error("private denial")
      return method === "fs/read_text_file" ? { content: params.path } : {}
    },
  })
  const pending = prompt(rpc)
  t.mock.timers.tick(29 * minute)
  for (const [path, code] of [["bad", -32602], ["blocked", -32000], ["allowed"], ["write"], ["full", -32603]]) {
    const data = once(child.stdin, "data")
    reply({
      method: ["write", "full"].includes(path) ? "fs/write_text_file" : "fs/read_text_file",
      id: path,
      params: { sessionId: "current", path },
    })
    await data
    const frame = sent.at(-1)
    assert.equal(frame.id, path)
    if (code) assert.equal(frame.error?.code, code)
    else assert.deepEqual(frame.result, path === "write" ? {} : { content: "allowed" })
    if (path === "full") assert.match(frame.error.message, /write failed/i)
    assert.doesNotMatch(JSON.stringify(frame), /private/)
  }
  t.mock.timers.tick(2 * minute)
  assert.ok(!child.killed)
  reply({ id: sent[0].id, result: { stopReason: "end_turn" } })
  await pending
})

// Inject the failure at the filesystem call in the isolated writer. All
// permission, staging, publication and cleanup code still runs normally.
function writerFault(t, body) {
  const preload = `import fs from "node:fs"
    import { syncBuiltinESMExports } from "node:module"
    ${body}
    syncBuiltinESMExports()`
  const run = childProcess.spawn
  const stub = t.mock.method(childProcess, "spawn", (cmd, args, options) =>
    run(cmd, ["--import", "data:text/javascript," + encodeURIComponent(preload), ...args], options),
  )
  syncBuiltinESMExports()
  return () => {
    stub.mock.restore()
    syncBuiltinESMExports()
  }
}

if (process.platform === "darwin")
  for (const scenario of ["success", "cancelled", "changed"]) {
    test(`async writer yields and checks the live turn before publication: ${scenario}`, async (t) => {
      const { createFsBridge } = await import("../src/plugin/fs-bridge.mjs")
      const cwd = realpathSync(mkdtempSync(join(tmpdir(), "agy-stage-")))
      t.after(() => rmSync(cwd, { recursive: true, force: true }))
      const path = join(cwd, "sample")
      writeFileSync(path, "old")
      const controller = new AbortController()
      let yielded = false,
        staged = false
      const handle = createFsBridge(
        {},
        {
          cwd,
          sessionID: "chat",
          getAgent: () => "build",
          isReadOnly: () => false,
          isActiveTurn: () => true,
          authorize: async () => true,
          validate: async () => {
            if (!fs.readdirSync(cwd).some((name) => name.endsWith(".tmp"))) return
            staged = true
            if (scenario === "cancelled") controller.abort()
            if (scenario === "changed") writeFileSync(path, "external edit")
          },
        },
      )
      setImmediate(() => {
        yielded = true
      })
      const content = "数据\n".repeat(50000)
      const writing = handle("fs/write_text_file", { sessionId: "live", path, content }, () => true, controller.signal)
      if (scenario === "success") await writing
      else await assert.rejects(writing, { code: -32000 })
      assert.ok(yielded)
      assert.ok(staged)
      assert.deepEqual(fs.readdirSync(cwd), ["sample"])
      assert.equal(
        readFileSync(path, "utf8"),
        scenario === "success" ? content : scenario === "changed" ? "external edit" : "old",
      )
    })
  }

test("missing child pipes are reported without crashing the host on a deferred spawn error", (t) => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "agy-pipes-")))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import { EventEmitter } from "node:events"
    import childProcess from "node:child_process"
    import { syncBuiltinESMExports } from "node:module"
    import assert from "node:assert/strict"
    import { setImmediate as tick } from "node:timers/promises"
    childProcess.spawn = () => {
      const child = new EventEmitter()
      process.nextTick(() => {
        child.emit("error", Object.assign(Error("PRIVATE"), {code:"EMFILE"}))
        child.emit("close", -1)
      })
      return child
    }
    syncBuiltinESMExports()
    const { Rpc } = await import("./src/agents/agy/transport.mjs")
    const { createFsBridge } = await import("./src/plugin/fs-bridge.mjs")
    const handle = createFsBridge({}, { cwd: process.argv[1], sessionID: "chat",
      getAgent: () => "build", isReadOnly: () => false, isActiveTurn: () => true,
      authorize: async () => true, validate: async () => {} })
    await assert.rejects(handle("fs/write_text_file", {sessionId:"session",path:"example",content:"x"}), {code:-32000})
    await tick()
    await assert.rejects(async () => new Rpc(childProcess.spawn()).request("initialize", {}), /AGY.*(pipes|start)/)
    await tick()
  `,
      cwd,
    ],
    { encoding: "utf8", timeout: 5000 },
  )
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(fs.readdirSync(cwd), [])
})

if (process.platform === "darwin")
  for (const otherFile of [false, true]) {
    test(`cancelled nested staging preserves preexisting directories and concurrent files (${otherFile})`, async (t) => {
      const cwd = realpathSync(mkdtempSync(join(tmpdir(), "agy-cancel-")))
      t.after(() => rmSync(cwd, { recursive: true, force: true }))
      const base = join(cwd, "existing"),
        nested = join(base, "new/deeper")
      mkdirSync(base)
      const controller = new AbortController()
      const { createFsBridge } = await import("../src/plugin/fs-bridge.mjs")
      const handle = createFsBridge(
        {},
        {
          cwd,
          sessionID: "chat",
          getAgent: () => "build",
          isReadOnly: () => false,
          isActiveTurn: () => true,
          authorize: async () => true,
          validate: async () => {
            if (!existsSync(nested)) return
            if (otherFile) writeFileSync(join(nested, "concurrent"), "keep")
            controller.abort()
          },
        },
      )
      await assert.rejects(
        handle(
          "fs/write_text_file",
          { sessionId: "remote", path: "existing/new/deeper/file", content: "draft" },
          () => true,
          controller.signal,
        ),
        { code: -32000 },
      )
      if (otherFile) assert.deepEqual(fs.readdirSync(nested), ["concurrent"])
      else assert.deepEqual(fs.readdirSync(base), [])
    })
  }

if (process.platform === "darwin")
  test("async writer times out a stalled revalidation without abandoning a staged file", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const { createFsBridge } = await import("../src/plugin/fs-bridge.mjs")
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "agy-stalled-")))
    t.after(() => rmSync(cwd, { recursive: true, force: true }))
    const ready = Promise.withResolvers(),
      resume = Promise.withResolvers()
    const write = createFsBridge(
      {},
      {
        cwd,
        sessionID: "chat",
        getAgent: () => "build",
        isReadOnly: () => false,
        isActiveTurn: () => true,
        authorize: async () => true,
        validate: async () => {
          if (!fs.readdirSync(cwd).length) return
          ready.resolve()
          await resume.promise
        },
      },
    )
    const pending = write("fs/write_text_file", { sessionId: "live", path: "draft", content: "new" })
    await ready.promise
    t.mock.timers.tick(30_000)
    await assert.rejects(pending, { code: -32000 })
    resume.resolve()
    assert.deepEqual(fs.readdirSync(cwd), [])
  })

if (process.platform === "darwin")
  test("macOS staging excludes inherited access until publication or cancellation", async (t) => {
    const { createFsBridge } = await import("../src/plugin/fs-bridge.mjs")
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "agy-inherit-")))
    t.after(() => rmSync(cwd, { recursive: true, force: true }))
    const run = (path, ...args) => childProcess.execFileSync(path, args, { encoding: "utf8" })
    const acl = (path) => run("/bin/ls", "-led", path).split("\n").slice(1).join("").trim()
    run("/bin/chmod", "+a", "everyone allow list,search,readattr,file_inherit,directory_inherit", cwd)
    const original = join(cwd, "original")
    writeFileSync(original, "old")
    const before = acl(original)
    assert.match(before, /inherited allow/)
    run("/usr/bin/xattr", "-w", "org.example.label", "sample", original)
    for (const cancel of [true, false]) {
      const stop = new AbortController()
      let staging
      const handle = createFsBridge(
        {},
        {
          cwd,
          sessionID: "chat",
          getAgent: () => "build",
          isReadOnly: () => false,
          isActiveTurn: () => true,
          authorize: async () => true,
          validate: async () => {
            const slot = fs.readdirSync(cwd).find((p) => p.endsWith(".tmp"))
            if (!slot) return
            const path = join(cwd, slot)
            staging = { acl: acl(path), mode: fs.statSync(path).mode & 0o777, original: readFileSync(original, "utf8") }
            if (cancel) stop.abort()
          },
        },
      )
      const write = handle(
        "fs/write_text_file",
        { sessionId: "live", path: original, content: "new" },
        () => true,
        stop.signal,
      )
      if (cancel) await assert.rejects(write, { code: -32000 })
      else await write
      assert.deepEqual(staging, { acl: "", mode: 0o700, original: "old" })
      assert.equal(acl(original), before)
      assert.equal(readFileSync(original, "utf8"), cancel ? "old" : "new")
      assert.equal(run("/usr/bin/xattr", "-p", "org.example.label", original).trim(), "sample")
      assert.deepEqual(fs.readdirSync(cwd), ["original"])
    }
    const stop = new AbortController()
    let inherited
    const create = createFsBridge(
      {},
      {
        cwd,
        sessionID: "chat",
        getAgent: () => "build",
        isReadOnly: () => false,
        isActiveTurn: () => true,
        authorize: async () => true,
        validate: async () => {
          const slot = fs.readdirSync(cwd).find((p) => p.endsWith(".tmp"))
          if (!slot) return
          inherited = acl(join(cwd, slot))
          stop.abort()
        },
      },
    )
    await assert.rejects(
      create("fs/write_text_file", { sessionId: "live", path: "new", content: "draft" }, () => true, stop.signal),
      { code: -32000 },
    )
    assert.equal(inherited, "")
    assert.deepEqual(fs.readdirSync(cwd), ["original"])
    const restore = writerFault(
      t,
      `
    import cp from "node:child_process"
    const run = cp.execFileSync
    cp.execFileSync = (bin, args, opts) => {
      if (bin === "/bin/chmod" && args[0] === "-N") return ""
      return run(bin, args, opts)
    }`,
    )
    try {
      await assert.rejects(create("fs/write_text_file", { sessionId: "live", path: "new", content: "draft" }), {
        code: -32603,
      })
    } finally {
      restore()
    }
    assert.deepEqual(fs.readdirSync(cwd), ["original"])
  })

if (process.platform === "darwin")
  test("authorized replacement keeps macOS ACL and extended attributes or leaves the original intact", async (t) => {
    const { createFsBridge } = await import("../src/plugin/fs-bridge.mjs")
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "agy-attributes-")))
    t.after(() => rmSync(cwd, { recursive: true, force: true }))
    const file = join(cwd, "original"),
      attr = "org.example.tag"
    writeFileSync(file, "long original text", { mode: 0o640 })
    const run = (path, ...args) => childProcess.execFileSync(path, args, { encoding: "utf8" })
    run("/usr/bin/xattr", "-w", attr, "test-value", file)
    run("/bin/chmod", "+a", "everyone allow readattr", file)
    const handle = createFsBridge(
      {},
      {
        cwd,
        sessionID: "chat",
        getAgent: () => "build",
        isReadOnly: () => false,
        isActiveTurn: () => true,
        authorize: async () => true,
        validate: async () => {},
      },
    )
    const edit = (content) => handle("fs/write_text_file", { sessionId: "session", path: file, content })
    await edit("短")
    assert.equal(readFileSync(file, "utf8"), "短")
    assert.equal(run("/usr/bin/xattr", "-p", attr, file).trim(), "test-value")
    assert.match(run("/bin/ls", "-le", file), /everyone allow readattr/)
    assert.equal(fs.statSync(file).mode & 0o777, 0o640)
    const restore = writerFault(
      t,
      `
    import cp from "node:child_process"
    const run = cp.execFileSync
    cp.execFileSync = (bin, ...args) => {
      if (bin === "/bin/cp") throw Error("metadata unavailable")
      return run(bin, ...args)
    }`,
    )
    try {
      await assert.rejects(edit("unpublished"), { code: -32603 })
    } finally {
      restore()
    }
    assert.equal(readFileSync(file, "utf8"), "短")
    assert.deepEqual(fs.readdirSync(cwd), ["original"])
  })

if (process.platform === "darwin")
  test("failed file commits leave the old bytes and mode intact and never publish a partial new file", async (t) => {
    const { createFsBridge } = await import("../src/plugin/fs-bridge.mjs")
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "agy-atomic-")))
    t.after(() => rmSync(cwd, { recursive: true, force: true }))
    const file = join(cwd, "existing")
    writeFileSync(file, "original", { mode: 0o700 })
    const handle = createFsBridge(
      { permission: { assert: async () => {} } },
      {
        cwd,
        sessionID: "chat",
        getAgent: () => "build",
        isReadOnly: () => false,
        isActiveTurn: () => true,
        validate: async () => {},
      },
    )
    const write = (path) => handle("fs/write_text_file", { sessionId: "session", path, content: "replacement" })
    const restore = writerFault(
      t,
      `
    const original = fs.writeFileSync
    fs.writeFileSync = fd => {
      original(fd, "partial")
      throw Object.assign(Error("full disk"), { code: "ENOSPC" })
    }`,
    )
    try {
      for (const name of ["existing", "new"]) {
        await assert.rejects(
          write(name),
          (e) => e.code === -32603 && /write failed/.test(e.message) && !e.message.includes(cwd),
        )
      }
    } finally {
      restore()
    }
    assert.equal(readFileSync(file, "utf8"), "original")
    assert.deepEqual(fs.readdirSync(cwd), ["existing"])
    await write("existing")
    assert.equal(fs.statSync(file).mode & 0o777, 0o700)
    assert.equal(readFileSync(file, "utf8"), "replacement")
  })

if (process.platform === "darwin")
  test("nested writes create parents only after both permissions and reject replaced ancestors", async (t) => {
    const { createFsBridge } = await import("../src/plugin/fs-bridge.mjs")
    const base = realpathSync(mkdtempSync(join(tmpdir(), "agy-nested-")))
    t.after(() => rmSync(base, { recursive: true, force: true }))
    const cwd = join(base, "work"),
      outside = join(base, "outside")
    mkdirSync(cwd)
    mkdirSync(outside)
    const seen = []
    let onCheck = () => {}
    const handle = createFsBridge(
      {},
      {
        cwd,
        sessionID: "chat",
        getAgent: () => "build",
        isReadOnly: () => false,
        isActiveTurn: () => true,
        validate: async () => {},
        authorize: async ({ action, resources }) => {
          seen.push([action, ...resources])
          if (action === "write") return onCheck()
        },
      },
    )
    const write = (path, content) => handle("fs/write_text_file", { sessionId: "remote", path, content })
    const file = "nested/deep/new.txt"
    onCheck = () => false
    await assert.rejects(write(file, "no"), { code: -32000 })
    assert.ok(!existsSync(join(cwd, "nested")))
    onCheck = () => {
      assert.ok(!existsSync(join(cwd, "nested")))
    }
    await write(file, "hello")
    assert.deepEqual(seen.slice(-2), [
      ["edit", file],
      ["write", file],
    ])
    assert.equal(readFileSync(join(cwd, file), "utf8"), "hello")
    onCheck = () => {
      fs.renameSync(join(cwd, "nested"), join(cwd, "saved"))
      symlinkSync(outside, join(cwd, "nested"))
    }
    await assert.rejects(write("nested/escape.txt", "no"))
    onCheck = () => symlinkSync(outside, join(cwd, "new"))
    await assert.rejects(write("new/a/b/c.txt", "no"))
    assert.deepEqual(fs.readdirSync(outside), [])
    onCheck = () => {
      fs.renameSync(join(cwd, "saved"), join(cwd, "moved"))
      mkdirSync(join(cwd, "saved"))
    }
    await assert.rejects(write("saved/deeper/f.txt", "no"))
    assert.ok(!existsSync(join(cwd, "saved/deeper")))
  })

if (process.platform === "darwin")
  for (const operation of ["mkdirSync", "openSync", "linkSync"]) {
    test(`a parent change at ${operation} cannot redirect an approved nested write`, async (t) => {
      const { createFsBridge } = await import("../src/plugin/fs-bridge.mjs")
      const base = realpathSync(mkdtempSync(join(tmpdir(), "agy-parent-")))
      t.after(() => rmSync(base, { recursive: true, force: true }))
      const cwd = join(base, "work"),
        outside = join(base, "outside")
      const parent = join(cwd, "nested"),
        moved = join(cwd, "original")
      mkdirSync(parent, { recursive: true })
      mkdirSync(outside)
      if (operation !== "mkdirSync") mkdirSync(join(outside, "deep"))
      const untouched = operation === "mkdirSync" ? outside : join(outside, "deep")
      fs.utimesSync(untouched, 1, 1)
      const handle = createFsBridge(
        {},
        {
          cwd,
          sessionID: "chat",
          getAgent: () => "build",
          isReadOnly: () => false,
          isActiveTurn: () => true,
          validate: async () => {},
          authorize: async () => true,
        },
      )
      const restore = writerFault(
        t,
        `
      const { operation, parent, moved, outside } = ${JSON.stringify({ operation, parent, moved, outside })}
      const original = fs[operation]
      fs[operation] = (...args) => {
        if (!fs.existsSync(moved) && (operation !== "openSync" || String(args[0]).endsWith(".tmp"))) {
          fs.renameSync(parent, moved)
          fs.symlinkSync(outside, parent)
        }
        return original(...args)
      }`,
      )
      try {
        await assert.rejects(
          handle("fs/write_text_file", { sessionId: "remote", path: "nested/deep/new.txt", content: "hello" }),
        )
      } finally {
        restore()
      }
      assert.ok(existsSync(moved))
      assert.deepEqual(fs.readdirSync(outside, { recursive: true }), operation === "mkdirSync" ? [] : ["deep"])
      assert.equal(fs.statSync(untouched).mtimeMs, 1000, "even a temporary creation changes the directory")
      assert.deepEqual(
        fs.readdirSync(moved, { recursive: true }).filter((p) => p !== "deep"),
        [],
      )
    })
  }

test("file approval cleanup ignores unrelated permissions and handles a late permission event", async () => {
  const { turnPermissions } = await import("../src/plugin/fs-bridge.mjs")
  const controller = new AbortController(),
    gate = Promise.withResolvers()
  const replies = []
  let tagged
  const permissions = turnPermissions({
    permission: {
      assert: async (input) => {
        tagged = input
        return gate.promise
      },
      reply: async (input) => {
        replies.push(input)
        gate.reject(Error("cancelled"))
      },
    },
  })
  const request = permissions.authorize({ sessionID: "chat", action: "edit", resources: ["a"] }, controller.signal)
  controller.abort()
  permissions.asked({ ...tagged, sessionID: "another", id: "other-chat" })
  permissions.asked({ ...tagged, source: { type: "tool" }, id: "native" })
  permissions.asked({ ...tagged, metadata: {}, id: "unrelated" })
  assert.deepEqual(replies, [])
  permissions.asked({ ...tagged, id: "own" })
  await assert.rejects(request, /cancelled/)
  permissions.asked({ ...tagged, id: "stale" })
  assert.deepEqual(replies, [{ sessionID: "chat", requestID: "own", decision: "reject" }])
})

test("file bridge enforces project paths, bounded text, host read/edit/write and read-only turns", async (t) => {
  const { createFsBridge } = await import("../src/plugin/fs-bridge.mjs")
  const base = realpathSync(mkdtempSync(join(tmpdir(), "agy-files-")))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const cwd = join(base, "work"),
    outside = join(base, "out")
  mkdirSync(cwd)
  writeFileSync(outside, "outside")
  symlinkSync(base, join(cwd, "link"), windows ? "junction" : "dir")
  linkSync(outside, join(cwd, "alias"))
  writeFileSync(join(cwd, "a.txt"), "one\ntwo\nthree\nfour\n")
  writeFileSync(join(cwd, "blocked"), "hidden")
  writeFileSync(join(cwd, "huge"), "")
  truncateSync(join(cwd, "huge"), 10 * 1024 * 1024 + 1)
  const seen = []
  let active = true,
    plan = false,
    agent = "build",
    onCheck = () => {}
  const ctx = {
    permission: {
      async assert(request) {
        seen.push(request)
        if (
          request.resources.includes("blocked") ||
          (request.action === "edit" && request.resources.includes("new-denied"))
        ) {
          throw Error("private")
        }
        onCheck()
      },
    },
  }
  const fs = createFsBridge(ctx, {
    cwd,
    sessionID: "chat",
    getAgent: () => agent,
    isReadOnly: () => plan,
    isActiveTurn: (id) => active && id === "remote",
    validate: async () => {},
  })
  const read = (path, more) => fs("fs/read_text_file", { sessionId: "remote", path, ...more })
  const write = (path, content) => fs("fs/write_text_file", { sessionId: "remote", path, content })
  assert.deepEqual(await read(join(cwd, "a.txt"), { line: 2, limit: 2 }), { content: "two\nthree" })
  assert.deepEqual(seen[0], { sessionID: "chat", agent: "build", action: "read", resources: ["a.txt"] })
  agent = "team/reviewer"
  assert.deepEqual(await read("a.txt", { limit: 1 }), { content: "one" })
  assert.equal(seen.at(-1).agent, "team/reviewer")
  for (const path of ["../out", outside, "link/out", "alias", "huge", ".", ""]) {
    await assert.rejects(read(path), { code: -32602 })
    await assert.rejects(write(path, "no"), { code: process.platform === "darwin" ? -32602 : -32000 })
  }
  for (const extra of [{ line: 0 }, { line: 1.2 }, { limit: -1 }, { limit: "1" }]) {
    await assert.rejects(read("a.txt", extra), { code: -32602 })
  }
  await assert.rejects(write("new", "字".repeat(4 * 1024 * 1024)), {
    code: process.platform === "darwin" ? -32602 : -32000,
  })
  await assert.rejects(read("blocked"), { code: -32000 })
  await assert.rejects(write("blocked", "no"), { code: -32000 })
  assert.equal(readFileSync(join(cwd, "blocked"), "utf8"), "hidden")
  await assert.rejects(write("new-denied", "no"), { code: -32000 })
  assert.equal(existsSync(join(cwd, "new-denied")), false)
  if (process.platform !== "darwin") {
    await assert.rejects(write("new", "draft"), { code: -32000 })
    assert.equal(existsSync(join(cwd, "new")), false)
    return
  }
  assert.deepEqual(await write("new", "draft"), {})
  assert.equal(seen.at(-1).action, "write")
  assert.equal(seen.at(-1).agent, "team/reviewer")
  await write("new", "ok")
  assert.equal(seen.at(-1).action, "edit")
  assert.deepEqual(await read("new"), { content: "ok" })
  plan = true
  await assert.rejects(write("plan", "no"), { code: -32000 })
  assert.equal(existsSync(join(cwd, "plan")), false)
  assert.deepEqual(await read("new"), { content: "ok" })
  plan = false
  onCheck = () => symlinkSync(outside, join(cwd, "race"))
  await assert.rejects(write("race", "no"))
  assert.equal(readFileSync(outside, "utf8"), "outside")
  onCheck = () => {
    active = false
  }
  await assert.rejects(write("new", "late"), { code: -32000 })
  assert.equal(readFileSync(join(cwd, "new"), "utf8"), "ok")
})

test("unknown or failed permission UI cannot authorize a tool", async (t) => {
  const { child, sent, reply } = link(t, {
    permission: () => {
      throw new Error("dismiss")
    },
  })
  const data = once(child.stdin, "data")
  reply({ id: 12, method: "session/request_permission", params: {} })
  await data
  assert.deepEqual(sent.at(-1).result.outcome, { outcome: "cancelled" })
})

test("ACP drains a final response after exit without accepting new requests", async (t) => {
  const { child, rpc, sent } = link(t)
  const result = rpc.request("session/prompt", { sessionId: "chat", prompt: [{ text: "hello" }] })
  const line = JSON.stringify({ jsonrpc: "2.0", id: sent[0].id, result: { stopReason: "end_turn" } }) + "\n"
  child.stdout.write(line.slice(0, 10))
  child.emit("exit", 0)
  await assert.rejects(rpc.request("initialize", {}))
  child.stdout.end(line.slice(10))
  assert.deepEqual(await result, { stopReason: "end_turn" })
})

test("ACP cannot acknowledge a drained response after losing a buffered update", async (t) => {
  const calls = []
  const { child, rpc, sent } = link(t, {
    fs: async () => calls.push("file"),
    permission: async () => calls.push("permission"),
  })
  const result = rpc.request("session/prompt", { sessionId: "chat", prompt: [{ text: "hello" }] })
  child.emit("exit", 0)
  const frames = [
    { id: 44, method: "fs/read_text_file", params: { sessionId: "chat" } },
    { id: 45, method: "session/request_permission", params: { sessionId: "chat" } },
    {
      method: "session/update",
      params: {
        sessionId: "chat",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "final" } },
      },
    },
    { id: sent[0].id, result: { stopReason: "end_turn" } },
  ]
  child.stdout.write(frames.map((f) => JSON.stringify({ jsonrpc: "2.0", ...f }) + "\n").join(""))
  await assert.rejects(result, /exited/)
  assert.deepEqual(calls, [])
})

test("CLI diagnosis reports a safe process exit or malformed ACP frame", async (t) => {
  for (const [reason, pattern] of [
    ["exit", /exit code 17/],
    ["signal", /SIGTERM/],
    ["invalid", /ACP.*format/],
  ]) {
    const { child, rpc } = link(t)
    const pending = rpc.request("initialize", {})
    if (reason === "invalid") child.stdout.write("PRIVATE\n")
    else {
      child.stdout.emit("end")
      child.emit("exit", reason === "exit" ? 17 : null, reason === "signal" ? "SIGTERM" : null)
    }
    await assert.rejects(pending, (e) => pattern.test(e.message) && !e.message.includes("PRIVATE"))
  }
})

test("CLI diagnosis retains an exit arriving after stdout closes, with bounded wait on a live process", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  for (const exits of [true, false]) {
    const { child, rpc } = link(t)
    const pending = rpc.request("initialize", {}).catch((error) => error.message)
    child.stdout.emit("end")
    child.stdout.emit("close")
    await assert.rejects(rpc.request("session/new", {}))
    await new Promise((resolve) => setImmediate(resolve))
    if (exits) child.emit("exit", 17)
    else t.mock.timers.tick(100)
    assert.match(await pending, exits ? /exit code 17/ : /connection closed/)
    assert.equal(!!child.killed, !exits)
  }
})

test("pipe closure, invalid messages and shutdown reject requests without replay", async (t) => {
  for (const why of ["exit", "invalid", "close"]) {
    const { child, rpc, sent } = link(t)
    const pending = rpc.request("initialize", {})
    if (why === "exit") child.emit("exit", 1)
    if (why === "invalid") child.stdout.write("invalid\n")
    if (why === "close") rpc.close()
    await assert.rejects(pending)
    await assert.rejects(rpc.request("initialize", {}))
    assert.equal(sent.length, 1)
    if (why !== "exit") assert.ok(child.killed)
  }
})

test("shutdown escalates only if the CLI did not exit after termination", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  for (const exited of [true, false]) {
    const { child, rpc } = link(t)
    const signals = []
    child.kill = (signal) => signals.push(signal)
    rpc.close()
    if (exited) child.emit("exit", 0)
    t.mock.timers.tick(4000)
    assert.deepEqual(signals, exited ? ["SIGTERM"] : ["SIGTERM", "SIGKILL"])
    child.emit("close", 0)
  }
})

const minute = 60_000
const prompt = (rpc, text = "work") =>
  rpc.request("session/prompt", { sessionId: "current", prompt: [{ type: "text", text }] })
const update = (reply, sessionId, update) => reply({ method: "session/update", params: { sessionId, update } })

test("fresh ACP output extends a long task, stale traffic cannot reset its idle deadline", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const { child, rpc, reply } = link(t)
  const pending = assert.rejects(prompt(rpc), /timed out/)
  const tools = { sessionUpdate: "tool_call_update", toolCallId: "tool", status: "in_progress" }
  t.mock.timers.tick(29 * minute)
  update(reply, "current", tools)
  t.mock.timers.tick(25 * minute)
  assert.ok(!child.killed)
  update(reply, "current", tools)
  update(reply, "other", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "other" } })
  update(reply, "current", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "" } })
  t.mock.timers.tick(5 * minute)
  assert.ok(child.killed)
  await pending
})

test("alternating unchanged tool snapshots cannot keep a stalled ACP task alive", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const { child, rpc, reply } = link(t)
  const task = assert.rejects(prompt(rpc), /timed out/)
  const snapshot = (toolCallId) =>
    update(reply, "current", { sessionUpdate: "tool_call_update", toolCallId, status: "in_progress" })
  snapshot("a")
  snapshot("b")
  t.mock.timers.tick(20 * minute)
  snapshot("a")
  snapshot("b")
  t.mock.timers.tick(10 * minute)
  assert.ok(child.killed)
  await task
})

test("activity cannot extend the two-hour limit or the 60-second quota check", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const { child, rpc, reply } = link(t)
  const task = assert.rejects(prompt(rpc), /timed out/)
  for (let n = 0; n < 5; n++) {
    t.mock.timers.tick(20 * minute)
    assert.ok(!child.killed)
    update(reply, "current", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "chunk" } })
  }
  t.mock.timers.tick(20 * minute)
  assert.ok(child.killed)
  await task
  const quota = link(t)
  const lookup = assert.rejects(prompt(quota.rpc, "/usage"), /timed out/)
  t.mock.timers.tick(40_000)
  update(quota.reply, "current", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "quota" } })
  t.mock.timers.tick(20_000)
  assert.ok(quota.child.killed)
  await lookup
})
