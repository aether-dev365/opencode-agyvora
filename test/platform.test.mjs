import { test } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtempSync, writeFileSync, rmSync, realpathSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { cliPath, initializeParams, verifyCli } from "../src/agents/agy/cli.mjs"
import { createFsBridge } from "../src/plugin/fs-bridge.mjs"

test("Agyvora accepts existing CLI paths and prioritizes the branded override", (t) => {
  t.after(() => {
    delete process.env.AGYVORA_PATH
    delete process.env.OPENCODE_AGY_PATH
  })
  process.env.OPENCODE_AGY_PATH = process.execPath
  assert.equal(cliPath(), realpathSync(process.execPath))
  process.env.AGYVORA_PATH = "relative"
  assert.throws(() => cliPath(), /absolute/)
})

test("a process-level pin verifies the executable before any version probe", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agy-pin-"))
  const file = join(dir, "agy")
  t.after(() => {
    delete process.env.OPENCODE_AGY_SHA256
    delete process.env.AGYVORA_SHA256
    rmSync(dir, { force: true, recursive: true })
  })
  const script = "#!/bin/sh\necho 1.7.8\n"
  writeFileSync(file, script, { mode: 0o700 })
  process.env.OPENCODE_AGY_SHA256 = createHash("sha256").update(script).digest("hex")
  if (process.platform !== "win32") assert.equal(await verifyCli(file), "1.7.8")
  process.env.AGYVORA_SHA256 = "invalid"
  await assert.rejects(verifyCli(file), /AGYVORA_SHA256/)
  delete process.env.AGYVORA_SHA256
  writeFileSync(file, script.replace("1.7.8", "1.7.9"))
  await assert.rejects(verifyCli(file), /SHA256/)
})

test("native paths use Windows drive boundaries and reject ambiguous aliases", async () => {
  const { isLocal, contains, executable, channel, toolEnv } = await import("../src/shared/platform.mjs")
  assert.equal(executable("agy", "win32"), "agy.exe")
  assert.equal(executable("agy", "linux"), "agy")
  const root = "C:\\Example\\Test User\\repo"
  assert.ok(isLocal(root, "win32"))
  assert.ok(contains(root, root + "\\file", "win32"))
  for (const path of ["C:file", "\\\\server\\dir", "\\tmp", "C:\\a:b", "C:\\NUL.txt", "C:\\a.\\b"]) {
    assert.equal(isLocal(path, "win32"), false, path)
  }
  for (const file of ["C:\\Example\\Test User\\repo2\\file", "D:\\repo\\file", root + "\\..\\file"]) {
    assert.equal(contains(root, file, "win32"), false)
  }
  assert.match(channel(root, "win32"), /^\\\\\.\\pipe\\agy-[\w-]+$/)
  assert.notEqual(channel(root, "win32"), channel(root, "win32"))
  const env = toolEnv(root, { SystemRoot: "C:\\Windows", PATH: "D:\\workspace", GOOGLE_TOKEN: "private" }, "win32")
  assert.equal(env.USERPROFILE, root)
  assert.equal(env.SystemRoot, "C:\\Windows")
  assert.ok(env.PATH.includes("C:\\Windows\\System32"))
  assert.ok(!env.PATH.includes("workspace"))
  assert.ok(!env.GOOGLE_TOKEN)
})

test("native file access honors host authorization and refuses a redirected folder", async (t) => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "agy files ")))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const file = join(cwd, "example.txt")
  writeFileSync(file, "example")
  symlinkSync(tmpdir(), join(cwd, "out"), process.platform === "win32" ? "junction" : "dir")
  const read = createFsBridge(
    {},
    {
      cwd,
      sessionID: "chat",
      getAgent: () => "build",
      isReadOnly: () => false,
      isActiveTurn: () => true,
      validate: async () => {},
      authorize: async ({ resources }) => resources[0] === "example.txt",
    },
  )
  assert.deepEqual(await read("fs/read_text_file", { path: file }), { content: "example" })
  await assert.rejects(read("fs/read_text_file", { path: join(cwd, "out", "outside") }))
  if (process.platform !== "darwin") {
    assert.equal(initializeParams(true).clientCapabilities.fs.writeTextFile, false)
    await assert.rejects(read("fs/write_text_file", { path: file, content: "replace" }), { code: -32000 })
  }
})

test("Linux only advertises ACP reads and rejects direct writes before authorization", async (t) => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "agy-linux-fs-")))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const file = join(cwd, "test.txt")
  writeFileSync(file, "original")
  const platform = Object.getOwnPropertyDescriptor(process, "platform")
  let authorized = false
  try {
    Object.defineProperty(process, "platform", { value: "linux" })
    const handle = createFsBridge(
      {},
      {
        cwd,
        sessionID: "chat",
        getAgent: () => "build",
        isReadOnly: () => false,
        isActiveTurn: () => true,
        validate: async () => {},
        authorize: async () => {
          authorized = true
          return false
        },
      },
    )
    await assert.rejects(handle("fs/write_text_file", { path: file, content: "new" }), { code: -32000 })
    assert.equal(authorized, false)
    assert.deepEqual(initializeParams(true).clientCapabilities.fs, { readTextFile: true, writeTextFile: false })
  } finally {
    Object.defineProperty(process, "platform", platform)
  }
})
