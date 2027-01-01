import { msg } from "../shared/messages.mjs"
import { createBridge } from "./bridge.mjs"

// One MCP channel per ACP conversation. Skills, CodeGraph and other MCP
// tools are resolved by the host with the permissions of the current turn.
export function createTools(ctx, getTools) {
  const enabled = Boolean(ctx.tool?.list)
  let bridge,
    closed = false
  function close() {
    closed = true
    bridge?.close()
    bridge = undefined
  }
  function servers() {
    return bridge ? [bridge.server] : []
  }
  async function refresh() {
    if (closed) throw new Error(msg("tools"))
    if (!enabled) return []
    bridge?.close()
    bridge = await createBridge(getTools)
    if (closed) {
      close()
      throw new Error(msg("tools"))
    }
    return servers()
  }
  return {
    get servers() {
      return servers()
    },
    get bridge() {
      return bridge
    },
    close,
    refresh,
  }
}
