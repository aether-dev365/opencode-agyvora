import test from "node:test"
import assert from "node:assert/strict"
import { checkHello, initializeParams } from "../src/agents/agy/cli.mjs"
import plugin from "../server.mjs"

test("ACP identifies the public package and rejects outdated or incompatible peers", () => {
  assert.equal(initializeParams(true).clientInfo.name, "opencode-agyvora")
  assert.equal(plugin.id, "local.agyvora")
  const hello = (version, protocolVersion = 1) =>
    checkHello({ protocolVersion, agentInfo: { name: "Antigravity ACP Server", version } }, version)
  for (const invalid of [undefined, "", "1.6.4", "1.6.7-rc.1", "01.6.7", "2.0.0", "1.5.999"]) {
    assert.throws(() => hello(invalid), /1\.6\.7/)
  }
  assert.throws(() => hello("1.6.7", 2), /1\.6\.7/)
  assert.deepEqual(hello("1.6.5"), {})
  assert.deepEqual(hello("1.10.3"), {})
})

test("incompatible hosts stop before side effects and advertise the recovery target", async () => {
  for (const version of ["2.6.6", "3.0.0", "2.8.0", undefined]) {
    await assert.rejects(plugin.setup({ app: { version } }), /OpenCode.*2\.7\.0/)
  }
})

test("host registration requires session context before any project access", async () => {
  const { checkHost } = await import("../src/config/compatibility.mjs")
  const method = () => assert.fail("unexpected host call")
  const ctx = {
    app: { version: "2.7.0" },
    location: { directory: "/fixture" },
    integration: { transform: method, connection: { active: method } },
    provider: { transform: method, reload: method },
    session: { get: method, hook: method },
    permission: { assert: method },
    aisdk: { hook: method },
    event: { subscribe: method },
    rpc: { register: method },
    storage: { get: method, set: method, remove: method },
  }
  assert.throws(() => checkHost(ctx), /OpenCode.*2\.7\.0/)
  ctx.session.context = method
  assert.throws(() => checkHost(ctx), /OpenCode.*2\.7\.0/)
  const form = { create: method, get: method, cancel: method }
  for (const key of Object.keys(form)) {
    ctx.session.form = { ...form, [key]: undefined }
    assert.throws(() => checkHost(ctx), /OpenCode.*2\.7\.0/, key)
  }
  ctx.session.form = form
  checkHost(ctx)
})

test("compatible stable releases pass unless explicitly denied", async () => {
  const { requireVersion } = await import("../src/config/compatibility.mjs")
  assert.equal(requireVersion("opencode", "2.8.0"), "2.8.0")
  assert.equal(requireVersion("opencode", "2.6.7"), "2.6.7")
  assert.throws(() => requireVersion("opencode", "2.6.6"), /2\.7\.0/)
  assert.throws(() => requireVersion("agy", "1.8.2", [["1.8.1", "1.8.4"]]), /1\.6\.7/)
  assert.equal(requireVersion("agy", "1.8.4", [["1.8.1", "1.8.4"]]), "1.8.4")
})
