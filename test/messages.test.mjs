import test from "node:test"
import assert from "node:assert/strict"
import { registerMenu } from "../src/plugin/menu.mjs"
import { cliFailure } from "../src/agents/agy/diagnostics.mjs"
import plugin from "../server.mjs"

test("English diagnostics never include command output", () => {
  const failure = cliFailure(Object.assign(Error("PRIVATE"), { code: "ENOENT" }))
  assert.match(failure.message, /not found/)
  assert.doesNotMatch(failure.message, /PRIVATE/)
})

test("concurrent RPC calls keep their own language, with English fallback", async () => {
  async function request(locale) {
    let rpc
    const ctx = {
      options: { locale },
      rpc: {
        register(_menu, methods) {
          rpc = methods
        },
      },
    }
    await registerMenu(ctx, {
      async quota() {
        await Promise.resolve()
        throw Error("PRIVATE")
      },
    })
    return (await rpc.balance({ modelID: "current" })).text
  }
  assert.deepEqual(await Promise.all(["zh-CN", "es", undefined].map(request)), [
    "额度不可用",
    "Quota unavailable",
    "Quota unavailable",
  ])
})

test("incompatible versions have an actionable Chinese diagnostic when requested", async () => {
  await assert.rejects(
    plugin.setup({ options: { locale: "zh-CN" }, app: { version: "1.0.0" } }),
    /OpenCode.*版本.*2\.7\.0/,
  )
})
