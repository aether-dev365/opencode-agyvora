import { msg } from "../../shared/messages.mjs"
import { cliFailure } from "./diagnostics.mjs"
import { queryCli } from "./cli.mjs"
import { singleLine } from "../../shared/labels.mjs"
import { efforts, planners, executors } from "./models.mjs"

import { timings } from "../../config/options.mjs"

// These are local startup overrides, never ACP thought_level choices.
// Only combine complete role IDs found in the same CLI response.
function addPresets(groups) {
  for (const [id, planner] of planners) {
    const row = groups.get(id)
    if (row?.name !== `Orchestrator (${planner.name})` || row.variants.length) continue
    for (const plan of groups.get(planner.id)?.variants ?? []) {
      for (const [label, executor] of executors) {
        for (const work of groups.get(executor.id)?.variants ?? []) {
          const variant = `exp-${plan}-${label}-${work}`
          row.variants.push(variant)
          row.presets ??= {}
          row.presets[variant] = { planner: `${planner.id}-${plan}`, executor: `${executor.id}-${work}` }
        }
      }
    }
  }
}

// CLI variants are flattened, e.g. "gemini-4-neon-high\tGemini Neon (High)".
// Keep non-effort suffixes such as Orchestrator (Neon) intact.
export function parseModels(output) {
  const groups = new Map()
  const bases = new Set()
  for (const line of output.trim().split(/\r?\n/)) {
    const row = line.match(/^([a-zA-Z0-9][\w.-]{0,159})\t([^\x00-\x1f\x7f]{1,150})$/)
    if (!row) throw new Error(msg("catalog"))
    let [, id, name] = row
    const suffix = name.match(/ \((none|low|medium|high|xhigh|max)\)$/i)
    const effort = suffix?.[1].toLowerCase()
    if (effort) {
      if (!id.endsWith("-" + effort)) throw new Error(msg("effort"))
      id = id.slice(0, -effort.length - 1)
      name = name.slice(0, -suffix[0].length)
    }
    const item = groups.get(id) ?? { id, name, variants: [] }
    if (name !== item.name || !name || (bases.has(id) && !effort)) throw new Error(msg("ambiguous"))
    if (!effort) bases.add(id)
    if (effort && !item.variants.includes(effort)) item.variants.push(effort)
    groups.set(id, item)
  }
  for (const item of groups.values()) item.variants.sort((a, b) => efforts.indexOf(a) - efforts.indexOf(b))
  addPresets(groups)
  // Preset eligibility and grouping must use the original CLI names.
  for (const item of groups.values()) {
    item.name = singleLine(item.name, 150)
    if (!item.name) throw new Error(msg("emptyName"))
  }
  return [...groups.values()]
}

// An optional display reading. The official runtime enforces entitlement and quota.
export function parseUsage(output) {
  const { status, command, usage, num_turns } = JSON.parse(output)
  if (status !== "SUCCESS" || command?.name !== "usage" || num_turns !== 0 || usage?.total_tokens !== 0) {
    throw new Error(msg("usageUnavailable"))
  }
  const groups = {}
  for (const group of command.data.groups) {
    const key = group.name === "Gemini Models" ? "gemini" : group.name === "Claude and GPT models" ? "other" : null
    if (!key) continue
    if (groups[key]) throw new Error(msg("duplicateQuota"))
    const row = {}
    for (const { window, remaining_fraction: value } of group.buckets) {
      const name = window === "weekly" ? "weekly" : window === "5h" ? "fiveHour" : null
      if (!name || name in row || !Number.isFinite(value) || value < 0 || value > 1) throw new Error(msg("quotaFormat"))
      row[name] = Math.floor(value * 1000) / 10
    }
    if (row.weekly == null || row.fiveHour == null) throw new Error(msg("quotaWindow"))
    groups[key] = row
  }
  if (!Object.keys(groups).length) throw new Error(msg("quotaEmpty"))
  return groups
}

export function inventory(ctx, query = queryCli) {
  const { modelCacheMs: modelLifetime, usageCacheMs, queryTimeoutMs } = timings(ctx.options)
  let models = [],
    owner = new AbortController(),
    usage,
    discovery,
    sourceConnection,
    published,
    expires = 0
  let cacheWrite = Promise.resolve()
  const connection = async () => {
    const current = await ctx.integration.connection.active("agy-agent")
    return current?.method === "external" ? current.id : undefined
  }
  function reset() {
    owner.abort()
    discovery?.stop.abort()
    owner = new AbortController()
    models = []
    published = undefined
    sourceConnection = undefined
    expires = 0
    discovery = undefined
    usage = undefined
  }
  async function forget() {
    reset()
    const id = await connection()
    await cacheWrite
    if (id) await ctx.storage.remove(`agy-models-v1-${id}`)
  }
  async function discover(force, signal) {
    const source = await ctx.integration.connection.active("agy-agent")
    const id = source?.id
    if (!id || source.method !== "external" || signal.aborted) return
    const status = async (problem) => {
      if (signal.aborted || !ctx.integration.connection.status) return
      await ctx.integration.connection
        .status({ integrationID: "agy-agent", connection: source, status: problem })
        .catch(() => {})
    }
    const key = `agy-models-v1-${id}`
    const cached = force ? undefined : await ctx.storage.get(key)
    if (signal.aborted) return
    const age = Date.now() - cached?.time
    let fresh = !force && age >= 0 && age < modelLifetime
    let raw,
      next,
      stage = "query"
    if (fresh) {
      try {
        next = parseModels(cached.rows)
      } catch {
        fresh = false
      }
    }
    try {
      if (!fresh) {
        raw = await query("models", signal, queryTimeoutMs)
        stage = "format"
        next = parseModels(raw)
      }
    } catch (error) {
      const problem = cliFailure(error, stage)
      if (!signal.aborted && id === (await connection())) {
        // OpenCode V2 exposes only needs_auth; the message carries the cause.
        await status({
          status: "needs_auth",
          message: problem.message,
          url: "https://antigravity.google/docs/ide/extensions/acp/",
        })
      }
      throw problem
    }
    if (id !== (await connection()) || signal.aborted) return
    if (!fresh) await status(undefined)
    if (signal.aborted) return
    // The transform must see the proposed catalog during reload. Only a
    // completed reload allows a later discovery to skip publication.
    if (
      models !== published?.models ||
      sourceConnection?.id !== id ||
      JSON.stringify(next) !== JSON.stringify(models)
    ) {
      models = next
      sourceConnection = source
      try {
        await ctx.provider.reload()
        if (!signal.aborted) published = { models: next, source }
      } finally {
        if (models === next && published?.models !== next) {
          models = published?.models ?? []
          sourceConnection = published?.source
          expires = 0
        }
      }
    }
    if (signal.aborted) return
    expires = (fresh ? cached.time : Date.now()) + modelLifetime
    if (!fresh) {
      cacheWrite = cacheWrite
        .then(async () => {
          if (!signal.aborted) await ctx.storage.set(key, { rows: raw.trim(), time: Date.now() })
        })
        .catch(() => {})
      await cacheWrite
    }
  }
  function start(force = false) {
    if (discovery && (!force || discovery.force)) return discovery.promise
    discovery?.stop.abort()
    const request = { stop: new AbortController(), force }
    request.promise = discover(force, request.stop.signal).finally(() => {
      if (discovery === request) discovery = undefined
    })
    discovery = request
    return request.promise
  }
  function refreshIfExpired() {
    if (Date.now() >= expires) void start().catch(() => {})
  }
  // Older terminals can still request a reading over the balance RPC.
  async function quota() {
    const { signal } = owner
    const id = await connection()
    if (!id || signal.aborted) throw new Error(msg("connect"))
    refreshIfExpired()
    if (usage?.id !== id || Date.now() >= usage.expires) {
      const reading = { id, expires: Date.now() + usageCacheMs }
      reading.result = query("usage", signal, queryTimeoutMs).then(parseUsage)
      usage = reading
      reading.result.catch(() => {
        if (usage === reading) usage = undefined
      })
    }
    const reading = usage
    const value = await reading.result
    if (id !== (await connection()) || signal.aborted || reading !== usage) throw new Error(msg("connection"))
    return value
  }
  return {
    get models() {
      return models
    },
    get sourceConnection() {
      return sourceConnection
    },
    start,
    refreshIfExpired,
    quota,
    reset,
    forget,
    close: reset,
  }
}
