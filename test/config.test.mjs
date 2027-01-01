import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import manifest from "../package.json" with { type: "json" }

test("public entry points are stable while internals live under src", () => {
  assert.deepEqual(manifest.exports, { ".": "./server.mjs", "./tui": "./tui.tsx" })
  assert.equal(manifest.license, "MIT")
  assert.match(readFileSync("LICENSE", "utf8"), /^MIT License/)
  assert.ok(manifest.files.includes("src/session/session.mjs"))
  assert.ok(manifest.files.includes("src/acp/rpc.mjs"))
  assert.ok(manifest.files.includes("src/agents/agy/cli.mjs"))
  assert.ok(manifest.files.includes("src/config/options.mjs"))
})

test("bounded timing settings preserve defaults and reject invalid values before use", async () => {
  const { timings } = await import("../src/config/options.mjs")
  assert.equal(timings().sessionIdleMs, 1800000)
  assert.equal(timings({ modelCacheMs: 2000 }).modelCacheMs, 2000)
  assert.equal(timings().modelCacheMs, 900000)
  for (const value of ["1000", NaN, {}, Infinity, 1.2, -1, 86400001, null]) {
    assert.throws(() => timings({ queryTimeoutMs: value }), /queryTimeoutMs/)
  }
  assert.throws(() => timings({ taskIdleMs: 60000, taskTimeoutMs: 30000 }), /taskTimeoutMs/)
  assert.throws(() => timings({ childIdleMs: 999 }), /childIdleMs/)
  assert.equal(timings({ executable: "ignored" }).executable, undefined)
})

test("the model cache honors a per-project TTL", async (t) => {
  const { inventory } = await import("../src/agents/agy/inventory.mjs")
  let queries = 0
  const models = "example-low\tExample (Low)"
  const ctx = {
    options: { modelCacheMs: 1000, queryTimeoutMs: 4000 },
    integration: { connection: { active: async () => ({ id: "fixture", method: "external" }) } },
    storage: { get: async () => ({ time: Date.now() - 2000, rows: models }), set: async () => {} },
    provider: { reload: async () => {} },
  }
  const catalog = inventory(ctx, async (_kind, _signal, timeout) => {
    assert.equal(timeout, 4000)
    queries++
    return models
  })
  t.after(catalog.close)
  await catalog.start()
  assert.equal(queries, 1)
})

test("every configurable limit reaches the timing policy and has a valid default", async () => {
  const { timings, TIMING_RULES } = await import("../src/config/options.mjs")
  assert.deepEqual(Object.keys(timings()).sort(), Object.keys(TIMING_RULES).sort())
  for (const [name, [initial, min, max]] of Object.entries(TIMING_RULES)) {
    assert.equal(timings()[name], initial)
    assert.ok(initial >= min && initial <= max)
    assert.throws(() => timings({ [name]: max + 1 }), new RegExp(name))
    assert.throws(() => timings({ [name]: min - 1 }), new RegExp(name))
  }
})
