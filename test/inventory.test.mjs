import { test } from "node:test"
import assert from "node:assert/strict"
import { setImmediate as tick } from "node:timers/promises"
import { parseModels, parseUsage, inventory } from "../src/agents/agy/inventory.mjs"
import { Session } from "../src/session/session.mjs"
import { createRuntime } from "../src/plugin/runtime.mjs"
import { peer } from "../fixtures/fake-acp.mjs"

const list =
  "gemini-4-neon-high\tGemini Neon (High)\ngemini-4-neon-low\tGemini Neon (Low)\n" +
  "gemini-pro-orchestrator-neon\tOrchestrator (Neon)\nclaude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)\n"
const usage = JSON.stringify({
  status: "SUCCESS",
  num_turns: 0,
  usage: { total_tokens: 0 },
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            { window: "5h", remaining_fraction: 0.5 },
            { window: "weekly", remaining_fraction: 0 },
          ],
        },
      ],
    },
  },
})

test("only authenticated CLI model rows with matching suffixes form native effort variants", () => {
  const models = parseModels(list)
  assert.deepEqual(models[0].variants, ["low", "high"])
  assert.equal(models[0].id, "gemini-4-neon")
  assert.equal(models[1].id, "gemini-pro-orchestrator-neon")
  assert.ok(models[1].variants.includes("exp-low-sonnet-medium"))
  assert.ok(!models[1].variants.includes("neon"))
  assert.equal(models[2].name, "Claude Sonnet 5.5")
  assert.deepEqual(parseModels("new-family-high\tNew (High)"), [{ id: "new-family", name: "New", variants: ["high"] }])
  assert.throws(() => parseModels("Sign in again"))
  assert.throws(() => parseModels(list + "gemini-4-neon-low\tGemini Neon (High)"))
})

test("a base model can follow its variants without accepting duplicate or conflicting names", () => {
  const base = "demo\tDemo",
    variant = "demo-high\tDemo (High)"
  assert.deepEqual(parseModels(`${variant}\n${base}`), parseModels(`${base}\n${variant}`))
  assert.throws(() => parseModels(`${variant}\n${base}\n${base}`))
  assert.throws(() => parseModels(`${variant}\ndemo\tOther`))
})

test("catalog labels stay single-line without changing effort IDs or guessing an Orchestrator preset", () => {
  const [item] = parseModels("demo-low\t示\u200b例\u2028   👩‍💻\ufffd (Low)")
  assert.deepEqual(item, { id: "demo", name: "示例 👩‍💻", variants: ["low"] })
  assert.throws(() => parseModels("demo\t\u200b"))
  assert.throws(() => parseModels("d\u200bemo\tExample"))
  assert.equal(parseModels(list.replace("Orchestrator (Neon)", "Orche\u200bstrator (Neon)"))[1].presets, undefined)
})

test("Orchestrator pairs use the advertised planner and executor efforts regardless of row order", () => {
  const rows = [
    "gemini-pro-orchestrator\tOrchestrator (Carbon)",
    "gemini-helium-low\tGemini Helium (Low)",
    "gemini-4-carbon-medium\tGemini Carbon (Medium)",
    "gemini-4-hydrogen-xhigh\tGemini Hydrogen (XHigh)",
    "claude-opus-5-5-high\tClaude Opus 5.5 (High)",
    "gemini-helium-low\tGemini Helium (Low)",
  ]
  for (const lines of [rows, rows.toReversed()]) {
    const models = parseModels(list + lines.join("\n"))
    const neon = models.find((m) => m.id === "gemini-pro-orchestrator-neon")
    const carbon = models.find((m) => m.id === "gemini-pro-orchestrator")
    assert.deepEqual(carbon.variants, [
      "exp-medium-helium-low",
      "exp-medium-hydrogen-xhigh",
      "exp-medium-neon-low",
      "exp-medium-neon-high",
      "exp-medium-sonnet-medium",
    ])
    assert.equal(neon.variants.length, 10)
    assert.deepEqual(neon.presets["exp-high-helium-low"], {
      planner: "gemini-4-neon-high",
      executor: "gemini-helium-low",
    })
    assert.deepEqual(carbon.presets["exp-medium-sonnet-medium"], {
      planner: "gemini-4-carbon-medium",
      executor: "claude-sonnet-5-5-medium",
    })
    assert.deepEqual(models.find((m) => m.id === "gemini-helium").variants, ["low"])
  }
})

test("Orchestrator retains native efforts and never guesses missing roles or unknown presets", () => {
  const carbon = "gemini-pro-orchestrator\tOrchestrator (Carbon)"
  const planner = "gemini-4-carbon-medium\tGemini Carbon (Medium)"
  const executor = "gemini-helium-low\tGemini Helium (Low)"
  for (const rows of [
    [carbon, planner],
    [carbon, executor],
    [carbon, planner, "gemini-helium\tGemini Helium"],
    ["gemini-pro-orchestrator-new\tOrchestrator (New)", planner, executor],
    ["gemini-pro-orchestrator\tOrchestrator (New)", planner, executor],
  ]) {
    assert.deepEqual(parseModels(rows.join("\n"))[0].variants, [])
  }
  const native = parseModels(
    [carbon, "gemini-pro-orchestrator-high\tOrchestrator (Carbon) (High)", planner, executor].join("\n"),
  )
  assert.deepEqual(native[0].variants, ["high"])
  assert.equal(native[0].presets, undefined)
})

test("quota display accepts zero, rejects malformed or billable results", () => {
  assert.deepEqual(parseUsage(usage), { gemini: { fiveHour: 50, weekly: 0 } })
  assert.ok(parseUsage(usage.replace("0.5", "0.14999")).gemini.fiveHour < 15)
  for (const invalid of [
    usage.replace("0.5", "1.1"),
    usage.replace("5h", "weekly"),
    usage.replace("SUCCESS", "ERROR"),
    usage.replace('"num_turns":0', '"num_turns":1'),
    usage.replace('"total_tokens":0', '"total_tokens":10'),
  ]) {
    assert.throws(() => parseUsage(invalid))
  }
})

test("zero or unavailable footer readings never introduce a quota prompt into the conversation", async (t) => {
  for (const report of [usage, "bad JSON"]) {
    const ctx = connected(),
      cwd = ctx.location.directory,
      model = { providerID: "agy-agent", id: "current" }
    const messages = [],
      sent = []
    ctx.session = {
      get: async () => ({ model, agent: "build", location: ctx.location }),
      context: async () => messages,
    }
    const runtime = createRuntime(ctx, {
      ask: async () => "yes",
      query: async (kind) => (kind === "usage" ? report : list),
      transport: (s) =>
        peer(s, (_, params) => {
          if (params?.prompt) sent.push(params.prompt[0].text)
        }),
    })
    t.after(() => runtime.close())
    const turn = (messageID) => {
      const ref = { messageID, token: messageID }
      messages.push({ type: "user", id: messageID, text: messageID, metadata: { agyAdmission: ref } })
      return runtime.turn({ cwd, model, sessionID: "chat", ...ref, emit() {} })
    }
    await turn("one")
    await turn("two")
    await runtime.quota().catch(() => {})
    await turn("three")
    assert.deepEqual(sent, ["one", "two", "three"])
  }
})

test("a footer reading from a previous connection cannot reach the new one", async (t) => {
  const ctx = connected()
  const started = Promise.withResolvers(),
    complete = Promise.withResolvers()
  let waiting = false
  ctx.integration.connection.active = async () => {
    if (waiting) {
      started.resolve()
      await complete.promise
    }
    return { id: waiting ? "other" : "local", method: "external" }
  }
  const catalog = inventory(ctx, async (kind) => {
    if (kind === "models") return list
    waiting = true
    return usage
  })
  t.after(catalog.close)
  await catalog.start()
  const reading = catalog.quota()
  await started.promise
  complete.resolve()
  await assert.rejects(reading, /connection changed/)
})

test("only a connected provider loads and caches its model list; stale completions cannot cross profiles", async (t) => {
  let id
  const stored = new Map(),
    calls = []
  const ctx = {
    provider: { async reload() {} },
    storage: { get: async (key) => stored.get(key), set: async (key, v) => stored.set(key, v) },
    integration: { connection: { active: async () => id && { id, method: "external" } } },
  }
  const gate = Promise.withResolvers()
  const query = async (kind) => {
    calls.push(kind)
    return kind === "usage" ? usage : id === "A" ? gate.promise : list
  }
  const catalog = inventory(ctx, query)
  t.after(catalog.close)
  await catalog.start()
  assert.deepEqual(calls, [])
  id = "A"
  const delayed = catalog.start()
  await tick()
  assert.deepEqual(calls, ["models"])
  id = "B"
  catalog.reset()
  await catalog.start()
  gate.resolve("gemini-old\tOld Model")
  await delayed
  assert.deepEqual(catalog.sourceConnection, { method: "external", id: "B" })
  assert.equal(catalog.models[0].id, "gemini-4-neon")
  const fresh = inventory(ctx, query)
  t.after(fresh.close)
  await fresh.start()
  assert.equal(fresh.models[0].id, "gemini-4-neon")
  await Promise.all([fresh.quota(), fresh.quota()])
  assert.deepEqual(calls, ["models", "models", "usage"])
  id = undefined
  await assert.rejects(fresh.quota())
})

test("a failed CLI probe reports a useful connection status without exposing its error", async (t) => {
  let online = false
  const ctx = connected(),
    notices = []
  ctx.integration.connection.status = async (event) => notices.push(event)
  const catalog = inventory(ctx, async () => {
    if (!online) throw Error("private details")
    return list
  })
  t.after(catalog.close)
  await assert.rejects(catalog.start())
  assert.equal(notices[0]?.status?.status, "needs_auth")
  assert.doesNotMatch(notices[0].status.message, /private/)
  online = true
  await catalog.start(true)
  assert.equal(notices.length, 2)
  assert.equal(notices.at(-1).status, undefined)
})

test("CLI diagnosis distinguishes discovery failures from malformed output and clears on recovery", async (t) => {
  const ctx = connected(),
    notices = []
  ctx.integration.connection.status = async ({ status }) => notices.push(status)
  let fault
  const catalog = inventory(ctx, async () => {
    if (!fault) return list
    if (fault === "format") return "PRIVATE invalid listing"
    throw Object.assign(Error("PRIVATE"), { code: fault })
  })
  t.after(catalog.close)
  await catalog.start()
  for (const [code, expected] of [
    ["ENOENT", /not found/],
    ["EACCES", /permissions/],
    ["ETIMEDOUT", /timed out/],
    ["format", /Invalid AGY model catalog/],
  ]) {
    fault = code
    await assert.rejects(catalog.start(true))
    const notice = notices.at(-1)
    assert.equal(notice?.status, "needs_auth")
    assert.match(notice.message, expected)
    assert.doesNotMatch(notice.message, /PRIVATE/)
    assert.equal(catalog.models[0].id, "gemini-4-neon")
  }
  fault = undefined
  await catalog.start(true)
  assert.equal(notices.at(-1), undefined)
})

for (const cliVersion of ["1.6.5", "1.6.7"])
  test(`ACP version must match verified CLI ${cliVersion}`, async () => {
    for (const version of ["1.6.4", "1.6.5", "1.6.6", "1.6.7"]) {
      const session = new Session(process.cwd(), {})
      const task = session.connect({
        cliVersion,
        close() {},
        request: async () => ({
          protocolVersion: 1,
          agentInfo: { name: "Antigravity ACP Server", version },
          authMethods: [{ id: "oauth-personal" }],
          agentCapabilities: {},
        }),
      })
      if (version === cliVersion) await task
      else await assert.rejects(task, /version/)
      session.close()
    }
  })

test("an AGY turn refreshes expired models without requesting usage or polling the footer", async (t) => {
  const stored = new Map(),
    cwd = process.cwd(),
    model = { providerID: "agy-agent", id: "current" }
  const messages = [],
    queries = []
  const ctx = {
    location: { directory: cwd },
    provider: { async reload() {} },
    session: {
      get: async () => ({ model, location: { directory: cwd }, agent: "build" }),
      context: async () => messages,
    },
    storage: { get: async (key) => stored.get(key), set: async (key, v) => stored.set(key, v) },
    integration: { connection: { active: async () => ({ id: "one", method: "external" }) } },
  }
  let rows = "gemini-one\tGemini One\ngemini-two\tGemini Two"
  const runtime = createRuntime(ctx, {
    ask: async () => "yes",
    transport: (s) => peer(s),
    query: async (kind) => {
      queries.push(kind)
      return kind === "usage" ? usage : rows
    },
  })
  t.after(() => runtime.close())
  const send = async (messageID) => {
    const ref = { messageID, token: messageID }
    messages.push({ type: "user", id: messageID, text: messageID, metadata: { agyAdmission: ref } })
    await runtime.turn({ cwd, sessionID: "chat", model, ...ref, emit() {} })
    await tick()
  }
  await runtime.start()
  await send("one")
  assert.deepEqual(queries, ["models"])
  rows = list
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 16 * 60_000 })
  await send("two")
  assert.deepEqual(queries, ["models", "models"])
  assert.equal(runtime.catalog[0].id, "gemini-4-neon")
  assert.deepEqual(runtime.catalog[0].variants, ["low", "high"])
})

function connected() {
  const stored = new Map()
  return {
    location: { directory: process.cwd() },
    provider: { async reload() {} },
    storage: {
      get: async (key) => stored.get(key),
      set: async (key, value) => stored.set(key, value),
      remove: async (key) => stored.delete(key),
    },
    integration: { connection: { active: async () => ({ id: "local", method: "external" }) } },
  }
}

test("a forced model refresh supersedes a pending cached discovery from the footer", async (t) => {
  const ctx = connected()
  const cache = Promise.withResolvers()
  ctx.storage.get = async () => cache.promise
  const seen = []
  ctx.provider.reload = async () => seen.push(catalog.models[0]?.id)
  const catalog = inventory(ctx, async (kind) => (kind === "models" ? list : usage))
  t.after(catalog.close)
  await catalog.quota()
  const forced = catalog.start(true)
  cache.resolve({ time: Date.now(), rows: "gemini-old\tPrevious model" })
  await forced
  await tick()
  assert.deepEqual(seen, ["gemini-4-neon"])
})

test("a forced discovery cannot certify an identical catalog still awaiting publication", async (t) => {
  const ctx = connected(),
    entered = Promise.withResolvers(),
    blocked = Promise.withResolvers()
  let attempts = 0
  ctx.provider.reload = async () => {
    if (++attempts === 1) {
      entered.resolve()
      await blocked.promise
    }
  }
  const catalog = inventory(ctx, async () => list)
  t.after(catalog.close)
  const first = assert.rejects(catalog.start(), /failed/)
  await entered.promise
  const next = catalog.start(true)
  await tick()
  blocked.reject(Error("failed"))
  await Promise.all([first, next])
  assert.equal(attempts, 2)
  assert.equal(catalog.models[0].id, "gemini-4-neon")
})

test("invalid fresh catalog rows are replaced by one live query without a login warning", async (t) => {
  const ctx = connected(),
    notices = []
  ctx.integration.connection.status = async (row) => notices.push(row.status)
  await ctx.storage.set("agy-models-v1-local", { time: Date.now(), rows: "bad format" })
  let queries = 0
  const catalog = inventory(ctx, async () => {
    queries++
    return list
  })
  t.after(catalog.close)
  await catalog.start()
  await catalog.start()
  assert.equal(queries, 1)
  assert.equal(catalog.models[0].id, "gemini-4-neon")
  assert.deepEqual(notices, [undefined])
})

test("explicit forget discards cached quota and model rows even if the login marker does not change", async (t) => {
  const ctx = connected()
  let current = list,
    balance = usage
  const query = async (kind) => (kind === "models" ? current : balance)
  const runtime = createRuntime(ctx, { query })
  t.after(() => runtime.close())
  await runtime.start()
  assert.equal((await runtime.quota()).gemini.fiveHour, 50)
  await runtime.manage({ action: "forget" })
  current = "gemini-new\tNew model"
  balance = usage.replace("0.5", "0.1")
  const fresh = createRuntime(ctx, { query })
  t.after(() => fresh.close())
  await fresh.start()
  assert.equal(fresh.catalog[0].id, "gemini-new")
  assert.equal((await runtime.quota()).gemini.fiveHour, 10)
  await tick()
  assert.equal(runtime.catalog[0].id, "gemini-new")
})

test("a transient publication failure retries the same catalog on the next footer read", async (t) => {
  const ctx = connected()
  let attempts = 0
  ctx.provider.reload = async () => {
    if (++attempts === 1) throw Error("temporarily unavailable")
  }
  const catalog = inventory(ctx, async (kind) => (kind === "models" ? list : usage))
  t.after(catalog.close)
  await assert.rejects(catalog.start(), /temporarily unavailable/)
  await catalog.quota()
  await tick()
  assert.equal(attempts, 2)
  assert.equal(catalog.models[0].id, "gemini-4-neon")
})

test("forget ignores any legacy mode store while refreshing model and quota data", async (t) => {
  const ctx = connected()
  let current = list,
    balance = usage
  const query = async (kind) => (kind === "models" ? current : balance)
  const runtime = createRuntime(ctx, { query, modes: { set: assert.fail } })
  t.after(() => runtime.close())
  await runtime.start()
  assert.equal((await runtime.quota()).gemini.fiveHour, 50)
  await runtime.manage({ action: "forget" })
  current = "gemini-new\tNew model"
  balance = usage.replace("0.5", "0.1")
  await runtime.start()
  assert.equal(runtime.catalog[0].id, "gemini-new")
  assert.equal((await runtime.quota()).gemini.fiveHour, 10)
})
