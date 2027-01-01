// @ts-check
import { registerMenu } from "./src/plugin/menu.mjs"
import { registerNative } from "./src/plugin/native.mjs"
import { createRuntime } from "./src/plugin/runtime.mjs"
import { defaultPool } from "./src/session/pool.mjs"
import { checkHost } from "./src/config/compatibility.mjs"
import { localized } from "./src/shared/messages.mjs"

/** @satisfies {import("@opencode/plugin").Plugin.Plugin} */
const agyvora = {
  id: "local.agyvora",
  async setup(ctx) {
    return localized(ctx, async () => {
      checkHost(ctx)
      const runtime = createRuntime(ctx, { pool: defaultPool })
      const reportToolError = await registerMenu(ctx, runtime)
      return registerNative(ctx, runtime, reportToolError)
    })()
  },
}

export default agyvora
