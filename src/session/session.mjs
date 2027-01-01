import { msg } from "../shared/messages.mjs"
import { Rpc } from "../agents/agy/transport.mjs"
import { timings } from "../config/options.mjs"
import { checkHello, initializeParams, launch } from "../agents/agy/cli.mjs"
import { createHash } from "node:crypto"
import { planInfo, toolRoute } from "./display.mjs"

const cancelled = { outcome: "cancelled" }
const pickers = new Set(["model", "thought_level", "mode"])
const textBlock = (text) => ({ type: "text", text })
const count = (n) => Number.isSafeInteger(n) && n >= 0
const recentCompactions = 64

function measured(usage) {
  const {
    inputTokens: input,
    outputTokens,
    totalTokens,
    cachedReadTokens = 0,
    cachedWriteTokens = 0,
    thoughtTokens = 0,
  } = usage ?? {}
  if (![input, outputTokens, cachedReadTokens, cachedWriteTokens, thoughtTokens].every(count)) return
  const cache = cachedReadTokens + cachedWriteTokens
  // AGY 1.6.5 reports uncached input separately on cache hits. Only the
  // explicit total can distinguish this from an inclusive ACP breakdown.
  const inputTokens = totalTokens === input + cache + outputTokens ? input + cache : input
  if (
    !count(inputTokens + outputTokens) ||
    cache > inputTokens ||
    thoughtTokens > outputTokens ||
    (totalTokens !== undefined && totalTokens !== inputTokens + outputTokens)
  )
    return
  const tokens = { inputTokens, outputTokens }
  for (const key of ["cachedReadTokens", "cachedWriteTokens", "thoughtTokens"]) {
    if (usage[key] !== undefined) tokens[key] = usage[key]
  }
  return tokens
}

function addUsage(previous, call) {
  if (!call || previous === null) return null
  if (!previous) return call
  const total = {}
  for (const [key, value] of Object.entries(call)) {
    if (Object.hasOwn(previous, key)) total[key] = previous[key] + value
  }
  const tokens = measured(total)
  if (!tokens) return null
  // Distinguish a field lost across calls from an optional field that the
  // peer never reports (e.g. cache writes on a read-only cache).
  if (
    previous.partialCache ||
    ["cachedReadTokens", "cachedWriteTokens"].some((key) => Object.hasOwn(previous, key) !== Object.hasOwn(call, key))
  )
    tokens.partialCache = true
  return tokens
}

export class Session {
  #rpc
  #caps
  #listed = new Set()
  #config = []
  #compactions = new Set()
  #expectsMode = false
  #turn
  #replaying = false
  #closed = false
  #running = false
  id

  constructor(cwd, ui) {
    this.cwd = cwd
    this.ui = ui
    this.timing = ui.timing ?? timings()
  }

  async connect(transport) {
    const files = typeof this.ui.fs === "function"
    this.#rpc =
      transport ??
      new Rpc(
        await launch(this.cwd, this.ui.agent, {
          defaultCustomizations: this.ui.defaultCustomizations,
          orchestrator: this.ui.orchestrator,
          processPerSession: this.ui.processPerSession,
          checkProfile: () => {
            if (this.#closed) throw new Error(msg("disconnected"))
            this.ui.checkProfile?.()
            if (this.#closed) throw new Error(msg("disconnected"))
          },
        }),
        {
          owner: () => this.#turn,
          update: (p) => this.update(p),
          permission: (p) => this.permission(p),
          fs: files ? (method, params) => this.fs(method, params) : undefined,
          lost: (e) => {
            this.close()
            this.ui.lost(e)
          },
        },
        this.timing,
      )
    if (this.#closed) {
      this.#rpc.close()
      throw new Error(msg("disconnected"))
    }
    const hello = await this.#rpc.request("initialize", initializeParams(files))
    try {
      this.#caps = checkHello(hello, this.#rpc.cliVersion)
    } catch (error) {
      this.close()
      throw error
    }
  }

  async #exclusive(work) {
    if (!this.#caps || this.#closed || this.#running) throw new Error(msg("notReady"))
    this.#running = true
    try {
      return await work()
    } finally {
      this.#running = false
    }
  }

  async list() {
    return this.#exclusive(async () => {
      if (!this.#caps.sessionCapabilities?.list) throw new Error(msg("noList"))
      const rows = []
      const cursors = new Set()
      let scanned = 0
      let cursor
      do {
        if (cursors.size >= 100) throw new Error(msg("listLimit"))
        const result = await this.#rpc.request("session/list", { cwd: this.cwd, ...(cursor ? { cursor } : {}) })
        scanned += result.sessions.length
        if (scanned > 10_000) throw new Error(msg("listLimit"))
        for (const row of result.sessions) {
          if (row.cwd === this.cwd && typeof row.sessionId === "string" && row.sessionId) {
            rows.push({ sessionId: row.sessionId, title: row.title, updatedAt: row.updatedAt })
          }
        }
        cursor = result.nextCursor
        if (cursor != null && (typeof cursor !== "string" || cursors.has(cursor))) throw new Error(msg("pagination"))
        cursors.add(cursor)
      } while (cursor && !this.#closed)
      this.#listed = new Set(rows.map((x) => x.sessionId))
      return rows
    })
  }

  get canLoad() {
    return this.#caps?.loadSession === true
  }
  get canFork() {
    return !!this.#caps?.sessionCapabilities?.fork
  }
  get canAppend() {
    return this.#caps?._meta?.antigravity?.systemPrompt?.append === true
  }
  get compactions() {
    return [...this.#compactions]
  }

  async open(id, { trusted = false, fork = false, compactions } = {}) {
    return this.#exclusive(async () => {
      if (
        id !== undefined &&
        (typeof id !== "string" || !id.trim() || (!(trusted && this.canLoad) && !this.#listed.has(id)))
      )
        throw new Error(msg("directory"))
      if (fork && (!this.canFork || !id)) throw new Error(msg("noFork"))
      if (id && id === this.id && !fork) return
      const caps = this.#caps.sessionCapabilities
      const method = !id
        ? "session/new"
        : fork
          ? "session/fork"
          : this.canLoad
            ? "session/load"
            : caps?.resume
              ? "session/resume"
              : null
      if (!method) throw new Error(msg("noResume"))
      if (this.id && caps?.close) await this.#rpc.request("session/close", { sessionId: this.id })
      this.#config = []
      this.#expectsMode = false
      // session/load may replay completed updates before its response.
      this.#compactions = new Set(
        id && Array.isArray(compactions)
          ? compactions.slice(-recentCompactions).filter((key) => typeof key === "string" && /^[a-f0-9]{64}$/.test(key))
          : [],
      )
      this.id = fork ? undefined : id // load replays history before the response
      this.ui.clear()
      try {
        const mcpServers = (await this.ui.mcpServers?.()) ?? []
        if (this.#closed) throw new Error(msg("disconnected"))
        const guide =
          this.canAppend && mcpServers.some((s) => s.name === "opencode_host") ? this.ui.bridgeGuide : undefined
        const append = this.canAppend && [this.ui.instructions, guide].filter(Boolean).join("\n\n")
        this.ui.checkProfile?.()
        this.#replaying = method === "session/load"
        await this.#rpc.request(
          method,
          {
            cwd: this.cwd,
            mcpServers,
            ...(id ? { sessionId: id } : {}),
            ...(append && { _meta: { antigravity: { systemPrompt: { append } } } }),
          },
          (result) => {
            this.#replaying = false
            if (fork ? result.sessionId === id : id && result.sessionId != null && result.sessionId !== id) {
              throw Error(msg("wrongSession"))
            }
            this.id = fork ? result.sessionId : (id ?? result.sessionId)
            if (typeof this.id !== "string" || !this.id.trim() || this.#closed) throw new Error(msg("noSession"))
            if (result.modes != null) this.#expectsMode = true
            this.#configure(result.configOptions ?? this.#config)
            this.appliedBridgeGuide = guide
          },
        )
        // A worker may have read a changed role during startup. Don't bind it.
        this.ui.checkProfile?.()
      } catch (error) {
        this.#replaying = false
        this.id = undefined
        this.#configure([])
        throw error
      }
    })
  }

  #configure(config) {
    this.#config = Array.isArray(config) ? config : []
    if (this.#config.some((c) => c.id === "mode")) this.#expectsMode = true
    this.ui.changed()
  }

  options(key) {
    if (!pickers.has(key)) return []
    const field = this.#config.find((c) => c.id === key && c.type === "select")
    return (field?.options ?? [])
      .flatMap((item) => item.options ?? [item])
      .filter((item) => typeof item.value === "string" && item.value)
  }

  current(key) {
    const selected = this.#config.find((c) => c.id === key)?.currentValue
    return this.options(key).find((item) => item.value === selected)
  }

  // Undefined means this peer never advertised mode support. Null means
  // it advertised a mode but the latest configuration cannot establish it.
  get mode() {
    if (!this.#expectsMode) return undefined
    const fields = this.#config.filter((c) => c.id === "mode")
    if (fields.length !== 1 || fields[0].type !== "select") return null
    const value = fields[0].currentValue
    if (!["default", "auto", "accept-edits", "plan"].includes(value)) return null
    return this.options("mode").filter((o) => o.value === value).length === 1 ? value : null
  }

  async select(key, value) {
    return this.#exclusive(async () => {
      if (!this.id || !this.options(key).some((item) => item.value === value)) {
        throw new Error(msg("option"))
      }
      await this.#rpc.request("session/set_config_option", { sessionId: this.id, configId: key, value }, (result) =>
        this.#configure(result.configOptions),
      )
      if (this.current(key)?.value !== value) throw new Error(msg("unconfirmed"))
    })
  }

  update(params) {
    const { sessionId, update } = params ?? {}
    if (this.#closed || !this.id || sessionId !== this.id || !update) return
    const type = update.sessionUpdate
    if (type === "config_option_update") return this.#configure(update.configOptions)
    const turn = this.#turn
    // ACP v1 permits a single completed update. Summary patches and chunks
    // are optional display data: never forward or persist their contents.
    if (type === "compaction_update") {
      const { status, compactionId } = update
      if (status !== "completed" || typeof compactionId !== "string" || !compactionId.trim()) return
      const key = createHash("sha256").update(compactionId).digest("hex")
      if (this.#compactions.has(key)) return
      this.#compactions.add(key)
      if (this.#compactions.size > recentCompactions) this.#compactions.delete(this.#compactions.values().next().value)
      // The old prompt is gone, but those calls still belong to the bill.
      if (turn) turn.context = turn.lastCall = undefined
      this.ui.compacted?.(this.compactions)
      return
    }
    if (turn?.ended) return
    if (turn && !turn.usage && !turn.cancelled) {
      if (type === "plan") {
        const next = planInfo(update.entries)
        if (next && turn.plan !== next.summary) this.ui.message("plan", next.summary, next)
        turn.plan = next?.summary
        return
      }
      if (type === "usage_update") {
        if (update.model != null && update.model !== this.current("model")?.value) return
        const { used, size } = update
        if (count(size) && size > 0 && count(used) && used <= size) {
          this.ui.contextSize?.(size)
          turn.context = { used, size }
        }
        return
      }
      if (type === "token_usage") {
        const call = measured(update.usage)
        turn.tokens = addUsage(turn.tokens, call)
        // A separate model's work counts towards consumption only. An invalid
        // reading on the active model invalidates the previous fallback.
        if (update.model == null || update.model === this.current("model")?.value) turn.lastCall = call
        return
      }
    }
    if (type === "tool_call" || type === "tool_call_update") {
      const { toolCallId, title, kind, status, locations, content } = update
      if (!turn || turn.usage || turn.silent || turn.cancelled || typeof toolCallId !== "string" || !toolCallId.trim())
        return
      this.ui.message("tool", title ?? "Tool", {
        toolCallId,
        title,
        kind,
        status,
        locations,
        content,
        route: toolRoute(update),
      })
      return
    }
    const content = update.content
    if (content?.type !== "text" || typeof content.text !== "string") return
    if (type === "agent_thought_chunk") {
      if (turn && !turn.silent && !turn.usage && !turn.cancelled) this.ui.message("thought", content.text)
    } else if (type === "agent_message_chunk") {
      if (this.#turn?.usage) this.#turn.summary += content.text
      if (this.#replaying || (turn && !turn.silent && !turn.cancelled)) this.ui.message("agy", content.text)
    } else if (type === "user_message_chunk" && !this.#turn) this.ui.message("user", content.text)
  }

  async fs(method, params) {
    const turn = this.#turn
    const current = () =>
      turn &&
      turn === this.#turn &&
      !turn.ended &&
      !turn.cancelled &&
      !turn.usage &&
      !this.#closed &&
      params?.sessionId === this.id
    const denied = () => Object.assign(Error(msg("fileDenied")), { code: -32000 })
    if (!this.ui.fs || !current()) throw denied()
    const { signal } = turn.dialogs
    const stopped = Promise.withResolvers()
    const cancel = () => stopped.reject(denied())
    signal.addEventListener("abort", cancel, { once: true })
    try {
      const result = await Promise.race([this.ui.fs(method, params, current, signal), stopped.promise])
      if (!current()) throw denied()
      return result
    } finally {
      signal.removeEventListener("abort", cancel)
    }
  }

  async permission(params) {
    const turn = this.#turn
    const active = () =>
      turn &&
      turn === this.#turn &&
      !turn.ended &&
      !turn.cancelled &&
      !turn.usage &&
      !this.#closed &&
      params.sessionId === this.id
    if (!active()) return cancelled
    const answer = turn.permissionQueue.then(async () => {
      if (!active()) return cancelled
      const options = params.options
      if (
        !Array.isArray(options) ||
        options.some((o) => typeof o?.optionId !== "string" || !o.optionId.trim()) ||
        new Set(options.map((o) => o.optionId)).size !== options.length
      )
        return cancelled
      const selected = await this.ui.permission(params.toolCall, options, turn.dialogs.signal)
      const choice =
        options.includes(selected) && ["allow_once", "allow_always"].includes(selected.kind)
          ? selected
          : options.find((o) => o.kind === "reject_once")
      if (!active() || !choice?.optionId) return cancelled
      return { outcome: "selected", optionId: choice.optionId }
    })
    turn.permissionQueue = answer.catch(() => cancelled)
    return turn.permissionQueue
  }

  async #prompt(text, usage, silent = false, blocks = []) {
    if (!this.id || this.#closed) throw new Error(msg("openSession"))
    this.ui.checkProfile?.()
    // A peer may finish before an outstanding permission request settles.
    // Serialize dialogs within this turn only.
    const turn = (this.#turn = {
      usage,
      silent,
      summary: "",
      cancelled: false,
      dialogs: new AbortController(),
      permissionQueue: Promise.resolve(),
    })
    let finish, failure
    const disconnect = () => {
      turn.ended = true
      const cleanup = finish
      finish = undefined
      cleanup?.(new Error(msg("lost")))
      turn.dialogs.abort()
    }
    this.#rpc.signal?.addEventListener("abort", disconnect, { once: true })
    if (!silent) this.ui.message("user", text)
    try {
      this.#rpc.signal?.throwIfAborted()
      if (!usage) finish = this.ui.beginTask?.(turn.dialogs.signal)
      // The same read can contain more frames after either terminal response.
      const endStream = () => {
        turn.ended = true
        // The finally block reports any failure to the host before aborting its tools.
      }
      const result = await this.#rpc.request(
        "session/prompt",
        {
          sessionId: this.id,
          prompt: [textBlock(text), ...blocks],
        },
        endStream,
        endStream,
      )
      if (turn.cancelled && (result?.stopReason === "cancelled" || result?.stopReason === "end_turn")) {
        return false
      }
      if (result?.stopReason !== "end_turn") {
        const reason = ["cancelled", "max_tokens", "max_turn_requests", "refusal"].includes(result?.stopReason)
          ? result.stopReason
          : "unknown"
        throw Object.assign(new Error(msg("early", reason)), { stopReason: reason })
      }
      if (usage) return turn.summary
      // Session occupancy is not per-turn usage. Never add a turn total to
      // individual call reports or approximate missing counts from text.
      const tokens = measured(result.usage) ?? turn.tokens
      this.ui.contextUsage?.(turn.context, turn.lastCall)
      const summary = []
      if (turn.context) summary.push(msg("context", turn.context.used, turn.context.size))
      if (tokens) {
        this.ui.usage?.(tokens)
        summary.push(msg("tokens", tokens.inputTokens, tokens.outputTokens))
      }
      if (summary.length) this.ui.message("summary", summary.join(" · "), { contextWindow: turn.context })
      return true
    } catch (error) {
      failure = error
      throw error
    } finally {
      this.#rpc.signal?.removeEventListener("abort", disconnect)
      clearTimeout(turn.deadline)
      this.#turn = undefined
      try {
        finish?.(failure)
      } finally {
        turn.dialogs.abort()
      }
    }
  }

  async usage() {
    return this.#exclusive(() => this.#prompt("/usage", true))
  }

  progress() {
    if (this.#turn && !this.#turn.usage && !this.#turn.cancelled && !this.#closed) this.#rpc.progress?.(this.id)
  }

  async send(text, blocks = [], { refresh = false } = {}) {
    return this.#exclusive(async () => {
      if (!text.trim()) throw new Error(msg("empty"))
      for (const block of blocks) {
        if (block.type === "image" && !this.#caps.promptCapabilities?.image) throw new Error(msg("images"))
        if (block.type === "resource" && !this.#caps.promptCapabilities?.embeddedContext) throw new Error(msg("files"))
      }
      const model = this.current("model")
      if (!model) throw new Error(msg("noModel"))
      await this.ui.beforeSend?.()
      if (this.#closed || this.current("model")?.value !== model.value) throw new Error(msg("changed"))
      if ((!this.canAppend || refresh) && this.ui.instructions) {
        blocks = [...blocks, textBlock(`OpenCode agent instructions:\n${this.ui.instructions}`)]
      }
      return this.#prompt(text, false, false, blocks)
    })
  }

  cancel() {
    const turn = this.#turn
    if (!turn || turn.usage || turn.cancelled) return false
    turn.cancelled = true
    this.#rpc.notify("session/cancel", { sessionId: this.id })
    turn.dialogs.abort()
    if (!this.#closed) {
      turn.deadline = setTimeout(() => {
        if (this.#turn !== turn || this.#closed) return
        this.close()
        this.ui.lost(new Error(msg("cancelTimeout")))
      }, this.timing.cancelTimeoutMs)
      turn.deadline.unref?.()
    }
    return true
  }

  close() {
    if (this.#closed) return
    this.#closed = true
    this.cancel()
    clearTimeout(this.#turn?.deadline)
    this.#rpc?.close()
  }
}
