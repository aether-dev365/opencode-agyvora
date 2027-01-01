import { msg, localized } from "../shared/messages.mjs"
import { requireVersion } from "../config/compatibility.mjs"

function doctor(ctx) {
  try {
    const version = requireVersion("opencode", ctx.app?.version)
    return msg("doctorOk", version)
  } catch {
    return msg("doctorHost")
  }
}

// The host owns the reactive layer and disposes it on plugin deactivation.
export function registerCommands(ctx, rpc) {
  if (!ctx.keymap?.layer || !ctx.ui?.dialog?.alert) return
  ctx.keymap.layer(
    localized(ctx, () => {
      const command = (name, title, read) => ({
        id: `agy.${name}`,
        title,
        group: "Agyvora",
        palette: true,
        slash: name === "help" ? { name: "agy", aliases: ["agy-help"] } : { name: `agy-${name}` },
        run: localized(ctx, async () => {
          const message = await read()
          await ctx.ui.dialog.alert({ title, message })
        }),
      })
      return {
        mode: "global",
        commands: [
          command("help", msg("helpTitle"), () => msg("helpText")),
          command("status", msg("statusTitle"), () =>
            ctx.ui.model?.current?.()?.providerID === "agy-agent" ? msg("selected") : msg("selectAgy"),
          ),
          command("doctor", msg("doctorTitle"), () => doctor(ctx)),
          command("usage", msg("usage"), async () => {
            try {
              return (await rpc.balance({ modelID: "current" }, { location: ctx.location })).text
            } catch {
              return msg("usageUnavailable")
            }
          }),
          command("about", msg("aboutTitle"), () => msg("aboutText")),
        ],
      }
    }),
  )
}

export function syncForms(ctx) {
  // In 2.6.7 form.created from a streaming callback may lack a location.
  // The native form store then needs an explicit sync for its owning chat.
  return ctx.data.on("form.created", ({ data: { form } }) => {
    if (!["local.agyvora", "local.agy.acp"].includes(form.metadata?.source)) return
    const forms = ctx.data.session.form
    forms.invalidate(form.sessionID)
    return forms.sync(form.sessionID).catch(() => {})
  })
}

// Older plugin versions saved the window as a provider-executed tool.
function legacyWindow(content) {
  const card = content?.findLast(
    (p) =>
      p.type === "tool" &&
      p.name === "agy_usage" &&
      p.executed === true &&
      /^agy_view_[0-9a-f]{32}$/.test(p.id) &&
      p.state?.status === "completed",
  )
  const value = card?.state.input?.context
  const counts = typeof value === "string" && /^(?:Context|上下文) (\d{1,16})\/(\d{1,16})$/.exec(value)
  if (counts) return { used: Number(counts[1]), size: Number(counts[2]) }
}

function windowLabel({ used, size } = {}) {
  if (!Number.isSafeInteger(used) || used < 0 || !Number.isSafeInteger(size) || size <= 0 || used > size) return ""
  const number =
    used >= 999950 ? (used / 1000000).toFixed(1) + "M" : used >= 1000 ? (used / 1000).toFixed(1) + "K" : String(used)
  return `${number} (${Math.round((used / size) * 100)}%)`
}

// A turn may read the same history many times. Its input already includes
// cache reads and writes and can be much larger than the current window.
function turnCacheLabel(usage) {
  const { inputTokens: input, cachedReadTokens: read, cachedWriteTokens: write = 0, partialCache } = usage ?? {}
  if (
    partialCache ||
    !Number.isSafeInteger(input) ||
    input <= 0 ||
    !Number.isSafeInteger(read) ||
    read <= 0 ||
    !Number.isSafeInteger(write) ||
    write < 0 ||
    read + write > input
  )
    return ""
  // Like OpenCode, distinguish a nearly warm prompt from a full cache hit.
  const percent = (read * 100) / input
  const rate = percent >= 99 && read < input ? Math.floor((read * 1000) / input) / 10 : Math.round(percent)
  return msg("cacheRate", rate)
}

function footerLabels(messages, modelID, boundary) {
  const end = boundary ? messages.findIndex((m) => m.id === boundary) : messages.length
  for (let i = end - 1; i >= 0; i--) {
    const m = messages[i]
    if (m.type === "location-switched" || (m.type === "compaction" && m.status === "completed")) break
    if (m.type !== "assistant") continue
    if (m.model?.providerID !== "agy-agent" || m.model.id !== modelID || m.error) break
    const t = m.tokens
    if (!t) {
      if (m.finish && m.finish !== "tool-calls") break
      continue
    }
    const nativeCache = t.cache?.read || t.cache?.write
    const nativeWindow = t.input || t.output || t.reasoning || nativeCache
    // Intermediate host tool steps do not replace the last complete reading.
    if (!nativeWindow && m.finish === "tool-calls") continue
    return {
      nativeWindow,
      context: nativeWindow ? "" : windowLabel(m.native?.contextWindow ?? legacyWindow(m.content)),
      cache: nativeCache || m.finish !== "stop" ? "" : turnCacheLabel(m.native?.turnUsage),
    }
  }
  return { context: "", cache: "" }
}

export function contextLabel(messages, modelID, boundary) {
  return footerLabels(messages, modelID, boundary).context
}

export function footerStatus(ctx, input) {
  const { sessionID } = input
  if (input.mode !== "normal" || !input.showDetails || !sessionID) return ""
  const model = ctx.ui.model.current()
  if (model?.providerID !== "agy-agent" || !model.modelID) return ""
  const session = ctx.data.session.get(sessionID)
  if (!session) return ""
  const { context, cache, nativeWindow } = localized(ctx, footerLabels)(
    ctx.data.session.message.list(sessionID),
    model.modelID,
    session.revert?.messageID,
  )
  if (nativeWindow && cache) return ` · ${cache}`
  return [context, cache].filter(Boolean).join(" · ")
}

// A host frame can replace the usage row or change its siblings without a resize.
// Solid ignores an unchanged row reference. Only request the initial render.
export function waitForCacheRow(renderer, place) {
  const stop = () => renderer.off("frame", onFrame)
  function onFrame() {
    place()
  }
  renderer.on("frame", onFrame)
  renderer.requestRender()
  return stop
}

// OpenCode 2.7 has no dedicated cache slot. Limit placement to a unique
// context reading (optionally followed by cost) beside our own slot.
const usageText = /^(?: · )?\d+(?:\.\d[KM])? \(\d+%\)(?: · \$[\d,]+\.\d{2}(?: sub)?)*$/
export function cacheRow(anchor, columns, suffix, mounted) {
  const siblings = anchor?.parent?.getChildren() ?? []
  const index = siblings.indexOf(anchor)
  if (index < 0) return
  const following = siblings.slice(index + 1).filter((node) => node.visible && !node.isDestroyed)
  const rows = following.filter(
    (node) =>
      node.primaryAxis === "row" &&
      node.getChildren().some((child) => !child.isDestroyed && usageText.test(child.plainText)),
  )
  if (rows.length !== 1) return

  // Match the native status budget, including the separator before hints.
  const width = Math.min(columns - 8, anchor.parent.width ?? columns)
  const available = width - Math.min(28, Math.floor(width / 2))
  const occupied = following.reduce((total, node) => total + node.width, 0) + 3 * (following.length - 1)
  const cells = suffix.replace(/\p{Script=Han}/gu, "  ").length
  if (occupied + (rows[0] === mounted ? 0 : cells) <= available) return rows[0]
}

export function syncToolErrors(ctx, rpc) {
  return rpc.events.on(
    "toolInterrupted",
    localized(ctx, ({ location, data: { sessionID, reason } }) => {
      const route = ctx.ui.router.current()
      if (
        route.type !== "session" ||
        route.sessionID !== sessionID ||
        location?.directory !== ctx.data.session.get(sessionID)?.location?.directory
      )
        return
      ctx.ui.toast.show({ title: "Agyvora", variant: "error", message: msg("interrupt", reason) })
    }),
  )
}
