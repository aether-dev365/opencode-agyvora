import { msg, localized } from "../shared/messages.mjs"

// Shared JSON Schema definition for the local server and TUI RPC client.
const id = /** @type {const} */ ({ type: "string", minLength: 1, maxLength: 200 })
const empty = /** @type {const} */ ({ type: "object", additionalProperties: false })
export const menu = /** @type {const} */ ({
  id: "agy-menu",
  methods: {
    balance: {
      // Older TUIs send the agent. The quota depends only on the model.
      input: { ...empty, properties: { modelID: id, agent: id }, required: ["modelID"] },
      output: { ...empty, properties: { text: { type: "string" } }, required: ["text"] },
    },
    manage: {
      input: {
        ...empty,
        properties: {
          sessionID: id,
          action: { type: "string", enum: ["usage", "sessions", "forget"] },
        },
        required: ["action"],
      },
      output: empty,
      errors: { unavailable: empty },
    },
  },
  events: {
    toolInterrupted: {
      schema: { ...empty, properties: { sessionID: id, reason: id }, required: ["sessionID", "reason"] },
    },
  },
})

function balance(modelID, groups) {
  const format = (row) => msg("quota", row.fiveHour, row.weekly)
  if (modelID === "current") {
    return [groups.gemini && `Gemini ${format(groups.gemini)}`, groups.other && `Claude/GPT ${format(groups.other)}`]
      .filter(Boolean)
      .join("  ")
  }
  const row = modelID.startsWith("gemini-") ? groups.gemini : /^(claude|gpt)-/.test(modelID) && groups.other
  return row && format(row)
}

export async function registerMenu(ctx, runtime) {
  const registration = await ctx.rpc.register(menu, {
    balance: localized(ctx, async ({ modelID }) => {
      let text
      try {
        text = balance(modelID, await runtime.quota())
      } catch {}
      return { text: text ? msg("balance", text) : msg("noQuota") }
    }),
    manage: localized(ctx, async (input, { signal, error }) => {
      if (!input.sessionID && input.action !== "forget") return error("unavailable", msg("openSession"), {})
      try {
        await runtime.manage(input, signal)
        // Forget clears the model cache too. Restore the selector before
        // returning so the next prompt can reach the new consent check.
        if (input.action === "forget") await runtime.start(true).catch(() => {})
        return {}
      } catch (err) {
        return error("unavailable", err.message || msg("stopped"), {})
      }
    }),
  })
  return localized(ctx, async (sessionID, error) => {
    const promptReasons = new Map([
      ["safety", msg("safetyReason")],
      ["location", msg("regionReason")],
    ])
    // Never forward the error message or an unrecognized diagnosis to the TUI.
    const reason = ["cancelled", "max_tokens", "max_turn_requests", "refusal"].includes(error.stopReason)
      ? error.stopReason
      : (promptReasons.get(error.diagnosis) ??
        (Number.isSafeInteger(error.code) ? `ACP ${error.code}` : msg("acpFailed")))
    await registration.events.emit("toolInterrupted", { sessionID, reason })
  })
}
