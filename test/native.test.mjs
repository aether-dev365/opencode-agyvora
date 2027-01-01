import { after, test } from "node:test"
import assert from "node:assert/strict"
import { registerNative } from "../src/plugin/native.mjs"
import { createRuntime } from "../src/plugin/runtime.mjs"
import { ask } from "../src/plugin/forms.mjs"
import { peer } from "../fixtures/fake-acp.mjs"
import { client } from "../fixtures/host-peer.mjs"
import { canListen } from "../fixtures/listeners.mjs"
import { hostTurn } from "../src/plugin/turn.mjs"
import { turnDisplay } from "../src/session/display.mjs"
import { backgroundReports, compactVisible, prepareTurn } from "../src/session/context.mjs"
import { EventEmitter, on } from "node:events"
import { setImmediate as tick } from "node:timers/promises"

const model = { providerID: "agy-agent", id: "current" }
const other = { providerID: "example", id: "chat" }
const cwd = process.cwd()

// A live OpenCode server owns a referenced listener. Node 22's test runner
// can exit while the unreferenced batch timer is the only pending event.
const hostLifetime = setTimeout(() => assert.fail("Native fixture timed out"), 90_000)
after(() => clearTimeout(hostLifetime))

async function setup(t, turn, handlers = {}) {
  const sent = [],
    hooks = {},
    closed = [],
    bus = new EventEmitter()
  const info = { id: "chat", location: { directory: cwd }, parentID: undefined, agent: "build", model }
  const ctx = {
    options: handlers.options,
    location: info.location,
    integration: { transform() {}, connection: { active: async () => ({ method: "external", id: "local" }) } },
    provider: { transform() {} },
    session: {
      get: async () => info,
      hook(name, fn, scope) {
        const previous = hooks[name]
        hooks[name] = async (e) => {
          if (previous) await previous(e)
          if (!scope || e.model.providerID === scope.providerID) return fn(e)
        }
      },
    },
    aisdk: {
      hook(name, fn) {
        hooks[name] = fn
      },
    },
    event: {
      async *subscribe({ types, signal }) {
        if (handlers.endEvents) {
          if (handlers.endEvents === "error") throw Error("lost subscription")
          return
        }
        for await (const [event] of on(bus, "data", { signal, close: ["end"] }))
          if (types.includes(event.type)) yield event
      },
    },
  }
  const cleanup = await registerNative(
    ctx,
    {
      ...handlers,
      close(id) {
        closed.push(id)
      },
      turn:
        turn ??
        (({ messageID, emit }) => {
          sent.push(messageID)
          emit("response")
        }),
    },
    handlers.report,
  )
  t.after(cleanup)
  let counter = 0
  async function admit(fields = {}) {
    const event = { sessionID: "chat", messageID: `new-${++counter}`, prompt: { text: "new", ...fields } }
    await hooks.prompt(event)
    return { role: "user", metadata: event.metadata, content: [{ type: "text", text: "host-injected" }] }
  }
  async function run(last, kind = "primary") {
    const event = {
      sessionID: "chat",
      agent: info.agent,
      model,
      system: [{ type: "text", text: "secret" }],
      tools: { read: { description: "Read a file", input: { type: "object" } }, shell: {} },
      messages: [{ role: "user", content: [{ type: "text", text: "old" }] }, ...[last].flat()],
    }
    await hooks.context(event)
    // A later plugin can prepend its own instructions at model dispatch.
    event.messages[0].content.unshift({ type: "text", text: "bootstrap" })
    const request = { sessionID: "chat", agent: info.agent, model, headers: {}, kind }
    await hooks["model.request"](request)
    const factory = { model }
    await hooks.sdk(factory)
    const local = factory.sdk.languageModel("current")
    const { stream } = await local.doStream({ prompt: event.messages, headers: request.headers })
    const parts = []
    for await (const part of stream) parts.push(part)
    return parts
  }
  async function notify(type, data) {
    bus.emit("data", { type, data: { sessionID: "chat", ...data } })
    await tick()
  }
  return { sent, hooks, info, admit, run, notify, closed, ctx, cleanup, end: () => bus.emit("end") }
}

for (const event of ["form.replied", "form.cancelled"]) {
  test(`form wake on ${event} matches both IDs and checks the stored state even during a read`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const { ctx, notify } = await setup(t)
    const controller = new AbortController()
    t.after(() => controller.abort())
    const release = Promise.withResolvers()
    let reads = 0,
      settled = false
    ctx.session.form = {
      create: async () => ({ id: "one" }),
      cancel: async () => {},
      async get() {
        if (++reads === 2) await release.promise
        if (reads <= 2) return { state: { status: "pending" } }
        return {
          state: event === "form.replied" ? { status: "answered", answer: { choice: "no" } } : { status: "cancelled" },
        }
      },
    }
    const result = ask(
      ctx,
      "chat",
      { title: "Review", options: [{ value: "yes" }, { value: "no" }] },
      controller.signal,
    ).then((value) => {
      settled = true
      return value
    })
    await tick()
    await notify(event, { id: "two" })
    await notify(event, { id: "one", sessionID: "other" })
    assert.equal(reads, 1)
    await notify(event, { id: "one", answer: { choice: "yes" } })
    assert.equal(reads, 2)
    await notify(event, { id: "one", answer: { choice: "yes" } })
    release.resolve()
    await tick()
    assert.ok(settled)
    assert.equal(await result, event === "form.replied" ? "no" : undefined)
    await notify(event, { id: "one" })
    assert.equal(reads, 3)
  })
}

test("native model, idle and cleanup hooks warm AGY, retire quiet children and suspend once", async (t) => {
  const events = []
  const api = await setup(t, undefined, {
    async warm(id) {
      events.push(["warm", id])
    },
    retireChild(id) {
      events.push(["retire", id])
    },
    suspend() {
      events.push(["suspend"])
    },
  })
  await api.notify("session.model.selected", { model: other })
  await api.notify("session.model.selected", { model })
  assert.deepEqual(events, [["warm", "chat"]])
  await api.hooks["experimental.idle"]({ sessionID: "child", background: ["job"] })
  await api.hooks["experimental.idle"]({ sessionID: "child" })
  await api.hooks["experimental.idle"]({ sessionID: "child", background: [] })
  api.cleanup()
  assert.deepEqual(events, [["warm", "chat"], ["retire", "child"], ["suspend"]])
  assert.deepEqual(api.closed, [])
})

test("reasoning stays balanced across text, tool results and finish and is removed on model switch", async (t) => {
  const { run, admit, hooks } = await setup(t, async ({ thought, emit, host }) => {
    thought("internal ")
    thought("one")
    emit("answer")
    thought("two")
    const end = host.activity({ kind: "tool", toolKind: "read", title: "Review" })
    thought("three")
    end("completed")
    thought("four")
  })
  const parts = await run(await admit())
  assert.deepEqual(
    parts.map((p) => p.type),
    [
      "stream-start",
      "reasoning-start",
      "reasoning-delta",
      "reasoning-delta",
      "reasoning-end",
      "text-start",
      "text-delta",
      "text-end",
      "reasoning-start",
      "reasoning-delta",
      "reasoning-end",
      "tool-call",
      "reasoning-start",
      "reasoning-delta",
      "reasoning-end",
      "tool-result",
      "reasoning-start",
      "reasoning-delta",
      "reasoning-end",
      "finish",
    ],
  )
  assert.deepEqual(
    parts.filter((p) => p.type === "text-delta").map((p) => p.delta),
    ["answer"],
  )
  const ids = new Set()
  let current
  for (const part of parts.filter((p) => p.type.startsWith("reasoning-"))) {
    assert.equal(part.providerMetadata["agy-agent"].thought, true)
    if (part.type === "reasoning-start") ids.add((current = part.id))
    assert.equal(part.id, current)
  }
  assert.equal(ids.size, 4)
  const otherThought = { type: "reasoning", text: "example reasoning" }
  const answer = { type: "text", text: "answer" }
  const content = [
    { type: "reasoning", text: "internal one" },
    { type: "reasoning", text: "marked", metadata: parts[1].providerMetadata },
    otherThought,
    answer,
  ]
  const event = { sessionID: "chat", model: other, messages: [{ role: "assistant", content }] }
  await hooks.context(event)
  assert.deepEqual(event.messages, [{ role: "assistant", content: [otherThought, answer] }])
  assert.equal(content.length, 4)
})

test("plan progress stays separate and a window reading alone never generates turn charges", async (t) => {
  const { run, admit, hooks, info } = await setup(t, async ({ emit, host }) => {
    const view = turnDisplay(emit, host.activity)
    view.plan({ completed: 1, total: 3, step: "核对单价", summary: "Plan 1/3 · 核对单价", rawInput: "PRIVATE" })
    host.contextWindow = { used: 345, size: 1048576 }
    view.summary("Context 345/1048576 · Input 10 · Output 5 tokens")
    view.finish()
  })
  const parts = await run(await admit())
  assert.deepEqual(
    parts.map((p) => p.type),
    ["stream-start", "tool-call", "tool-result", "finish"],
  )
  assert.deepEqual(
    parts.filter((p) => p.type === "tool-call").map((p) => [p.toolName, JSON.parse(p.input)]),
    [["Plan", { progress: "1/3", step: "核对单价", source: { providerID: "agy-agent" } }]],
  )
  assert.deepEqual(parts.at(-1).providerMetadata["agy-agent"].contextWindow, { used: 345, size: 1048576 })
  assert.equal(parts.at(-1).usage.inputTokens.total, 345)
  assert.equal(parts.at(-1).usage.inputTokens.noCache, 345, "OpenCode reads the input component, ignoring total alone")
  assert.equal(parts.at(-1).usage.inputTokens.cacheRead, undefined)
  assert.equal(parts.at(-1).providerMetadata["agy-agent"].turnUsage, undefined)
  assert.doesNotMatch(JSON.stringify(parts), /PRIVATE|rawInput|> AGY ·|Output 5 tokens/)
  const cards = parts.slice(1, -1).map((p) => ({ ...p, id: p.toolCallId, name: p.toolName }))
  assert.ok(cards.every((p) => p.providerExecuted && /^agy_view_[a-f0-9]{32}$/.test(p.id)))
  info.model = other
  for (const name of ["context", "generate", "compaction"]) {
    const event = { sessionID: "chat", model: other, messages: [{ role: "assistant", content: cards }] }
    await hooks[name](event)
    assert.deepEqual(event.messages, [], name)
  }
})

test("a tool-only continuation closes with a display notice so OpenCode cannot replay the step", async (t) => {
  const { admit, run } = await setup(t, async ({ host, thought }) => {
    await host.call("read", { path: "example.js" })
    thought("no more text")
    host.contextWindow = { used: 13, size: 1048576 }
  })
  const first = await run(await admit())
  const calls = first.filter((p) => p.type === "tool-call")
  assert.deepEqual(
    calls.map((p) => p.toolName),
    ["read"],
  )
  const last = await run({
    role: "tool",
    content: [{ type: "tool-result", id: calls[0].toolCallId, name: "read", result: { type: "text", value: "ok" } }],
  })
  const notices = last.filter((p) => p.type === "tool-call")
  assert.equal(notices.length, 1)
  assert.equal(notices[0].providerExecuted, true)
  assert.match(notices[0].input, /No text in this step/)
  assert.equal(last.filter((p) => p.type === "tool-result").length, 1)
  assert.equal(
    last.some((p) => p.type === "text-delta"),
    false,
  )
  assert.equal(last.at(-1).providerMetadata["agy-agent"].contextWindow.used, 13)
})

test("saved provider identity distinguishes matching reasoning in two assistant records", async (t) => {
  const { ctx, hooks, info } = await setup(t)
  info.model = other
  const content = [{ type: "reasoning", text: "same text" }]
  ctx.session.context = async () => [
    { type: "assistant", id: "a", model, content },
    { type: "assistant", id: "b", model: other, content },
  ]
  const event = {
    sessionID: "mixed",
    model: other,
    messages: ["a", "b"].map((id) => ({ role: "assistant", id, content })),
  }
  await hooks.context(event)
  assert.deepEqual(event.messages, [{ role: "assistant", id: "b", content }])
})

test("cold sessions recover unmarked AGY reasoning provenance from the saved transcript", async (t) => {
  const { ctx, hooks, info } = await setup(t)
  info.model = other
  const saved = { type: "reasoning", text: "prior AGY thought" }
  const keep = { type: "reasoning", text: "other provider" }
  ctx.session.context = async () => [
    { type: "assistant", model, content: [saved] },
    { type: "assistant", model: other, content: [keep] },
  ]
  const card = { type: "tool-result", name: "agy_tool", id: "agy_view_" + "a".repeat(32), providerExecuted: true }
  for (const name of ["context", "compaction", "generate"]) {
    const event = {
      sessionID: "restored",
      model: other,
      messages: [
        { role: "assistant", content: [{ ...saved }, card] },
        { role: "assistant", content: [keep] },
      ],
    }
    await hooks[name](event)
    assert.deepEqual(event.messages, [{ role: "assistant", content: [keep] }], name)
  }
})

test("other providers see only the safe summary of a stored AGY checkpoint with a serialized tail", async (t) => {
  const { ctx, hooks, info } = await setup(t)
  info.model = other
  const body =
    "<conversation-checkpoint>\n<summary>goal</summary>\n<recent-context>\n" +
    "[Tool result]: agy_plan(PRIVATE)\n[User]: unconfirmed\n</recent-context>\n</conversation-checkpoint>"
  ctx.session.context = async () => [
    { type: "compaction", id: "cp", model, status: "completed", summary: "goal", metadata: { recent: "PRIVATE" } },
    { type: "user", id: "user", text: body },
  ]
  for (const name of ["context", "compaction", "generate"]) {
    const event = {
      sessionID: "restored",
      model: other,
      messages: ["cp", "user"].map((id) => ({ id, role: "user", content: [{ type: "text", text: body }] })),
    }
    await hooks[name](event)
    assert.match(event.messages[0].content[0].text, /goal/)
    assert.doesNotMatch(event.messages[0].content[0].text, /PRIVATE|agy_plan|unconfirmed|recent-context/)
    assert.equal(event.messages[1].content[0].text, body)
  }
})

test("a non-AGY checkpoint drops image previews and other provider displays but preserves unrelated tools", async (t) => {
  const { ctx, admit, run, info, hooks } = await setup(t, async ({ host }) => {
    host.activity({ kind: "plan", completed: 0, total: 2, step: "internal step", summary: "0/2" })("completed")
    host.activity({ kind: "tool", toolKind: "read", title: "internal read" })("completed")
    host.preview([{ type: "file", mime: "image/png", uri: "data:image/png;base64,iVBORw0KGgo=" }])
  })
  const records = (await run(await admit())).filter((p) => p.type === "tool-call")
  assert.equal(records.length, 3)
  info.model = other
  for (const part of records) {
    const serialized = `[Assistant tool call]: ${part.toolName}(${part.input})\n[Tool result]: private result`
    const foreign = `[Assistant tool call]: ${part.toolName}({"title":"other"})\n[Tool result]: keep`
    const wrapper = (tail) =>
      `<conversation-checkpoint>\n<summary>safe</summary>\n<recent-context>\n${tail}\n</recent-context>\n</conversation-checkpoint>`
    const cp = { type: "compaction", model: other, status: "completed", summary: "safe" }
    ctx.session.context = async () => [
      { ...cp, id: "stored", metadata: { recent: serialized } },
      { ...cp, id: "rebuilt", metadata: { keepID: "old" } },
      { ...cp, id: "unrelated", metadata: { recent: foreign } },
    ]
    for (const name of ["context", "generate", "compaction"]) {
      const messages = ["stored", "rebuilt", "unrelated", "pasted"].map((id) => ({
        role: "user",
        id,
        content: [{ type: "text", text: wrapper(id === "unrelated" ? foreign : serialized) }],
      }))
      const event = { sessionID: "chat", model: other, messages }
      await hooks[name](event)
      for (const m of event.messages.slice(0, 2)) {
        assert.match(m.content[0].text, /safe/)
        assert.doesNotMatch(m.content[0].text, /private result|internal|recent-context/, name)
      }
      assert.equal(event.messages[2].content[0].text, wrapper(foreign))
      assert.equal(event.messages[3].content[0].text, wrapper(serialized))
    }
  }
})

test("an approval expires if the model or agent switches away and back", async (t) => {
  for (const change of ["model", "agent"]) {
    const reply = Promise.withResolvers()
    let active
    const { admit, run, notify } = await setup(t, async ({ signal }) => {
      active = signal
      await reply.promise
    })
    const work = run(await admit())
    await tick()
    assert.equal(active.aborted, false)
    await notify(`session.${change}.selected`, { [change]: change === "model" ? other : "plan" })
    await notify(`session.${change}.selected`, { [change]: change === "model" ? model : "build" })
    reply.resolve()
    await work
    assert.equal(active.aborted, true)
    const stale = await admit()
    await notify(`session.${change}.selected`, { [change]: change === "model" ? other : "plan" })
    await assert.rejects(run(stale), /session/)
  }
})

test("interruption during lookup prevents dispatch without closing an idle conversation", async (t) => {
  const { ctx, sent, closed, info, admit, run, notify } = await setup(t)
  await run(await admit())
  info.model = other
  await notify("session.execution.interrupted")
  assert.deepEqual(closed, [])
  info.model = model
  const input = await admit({ text: "cancelled" })
  const lookup = Promise.withResolvers()
  ctx.session.get = () => lookup.promise
  const work = run(input)
  await tick()
  await notify("session.execution.interrupted")
  lookup.resolve(info)
  await work
  assert.deepEqual(sent, ["new-1"])
})

test("a native prompt runs once; generic generation never becomes an ACP task", async (t) => {
  const { sent, admit, run } = await setup(t)
  const message = await admit()
  const result = await run(message)
  assert.equal(result.find((p) => p.type === "text-delta").delta, "response")
  assert.equal(result.at(-1).finishReason.unified, "stop")
  assert.ok(!result.some((part) => part.type === "tool-call"))
  await assert.rejects(run(message), /session/)
  for (const kind of ["generate", "compaction", "title"]) await assert.rejects(run(await admit(), kind), /session/)
  assert.deepEqual(sent, ["new-1"])
})

test("a failed stream preserves partial text and closes live records without a successful finish", async (t) => {
  const { admit, run, hooks } = await setup(t, async ({ emit, host }) => {
    emit("partial answer")
    host.activity({ kind: "tool", title: "Review", toolKind: "read" })
    throw Error("AGY connection closed。")
  })
  const input = await admit()
  const parts = await run(input)
  assert.deepEqual(
    parts.filter((p) => p.type === "text-delta").map((p) => p.delta),
    ["partial answer"],
  )
  assert.equal(parts.filter((p) => p.type === "tool-result" && p.isError).length, 1)
  assert.equal(parts.at(-1).type, "error")
  assert.match(parts.at(-1).error.message, /connection closed/)
  assert.ok(!parts.some((p) => p.type === "finish"))
  const retry = { model, decision: { retry: true } }
  await hooks.retry(retry)
  assert.equal(retry.decision.retry, false)
  await assert.rejects(run(input), /session/)
})

test("provider activity records are display-only, balanced and cannot inject tool names, task text or answers", async (t) => {
  const { run, admit } = await setup(t, async ({ host, emit }) => {
    emit("before")
    const end = host.activity({
      kind: "tool",
      toolKind: "read",
      title: "Review",
      task: "not public",
      toolName: "shell",
    })
    end("completed")
    end("failed")
    emit("after")
  })
  const parts = await run(await admit())
  const calls = parts.filter((p) => p.type === "tool-call")
  const results = parts.filter((p) => p.type === "tool-result")
  assert.equal(calls.length, 1)
  assert.equal(results.length, 1)
  assert.equal(calls[0].toolName, "Activity")
  assert.equal(calls[0].providerExecuted, true)
  assert.equal(results[0].providerExecuted, true)
  assert.equal(calls[0].toolCallId, results[0].toolCallId)
  assert.match(calls[0].input, /Review/)
  assert.doesNotMatch(JSON.stringify(parts), /not public|shell/)
  assert.equal(new Set(parts.filter((p) => p.type === "text-start").map((p) => p.id)).size, 2)
  assert.equal(parts.at(-1).finishReason.unified, "stop")
})

test("interruption finalizes all live activity records without turning a late result into success", async (t) => {
  const hold = Promise.withResolvers(),
    closers = []
  const { run, admit, notify } = await setup(t, async ({ host }) => {
    for (const index of [1, 2]) closers.push(host.activity({ kind: "tool", title: String(index), toolKind: "read" }))
    await hold.promise
  })
  const pending = run(await admit())
  await tick()
  await notify("session.execution.interrupted")
  const rows = (await pending).filter((p) => p.type === "tool-result")
  hold.resolve()
  for (const close of closers) close("completed")
  assert.equal(rows.length, 2)
  assert.ok(rows.every((r) => r.isError && r.providerExecuted))
})

test("only a host-recorded synthetic fork notice can settle locally and it preserves the next admission", async (t) => {
  const { run, sent, info, ctx, admit } = await setup(t)
  const text = "<fork-notice>\nlocal fork\n</fork-notice>"
  const notice = { role: "user", content: [{ type: "text", text }] }
  const saved = { type: "user", text, description: "Fork notice" }
  ctx.session.context = async () => [saved]
  info.fork = { sessionID: "origin" }
  await assert.rejects(run(notice), /session/)
  saved.type = "synthetic"
  const real = await admit()
  const ack = await run(notice)
  assert.deepEqual(sent, [])
  assert.ok(ack.some((p) => p.type === "tool-result" && p.providerExecuted))
  await run(real)
  assert.deepEqual(sent, ["new-1"])
})

function reportFixture(ctx, info) {
  const reports = ["a", "b"].map((childID) => ({
    type: "synthetic",
    id: "report-" + childID,
    text: `child result ${childID}`,
    metadata: { source: "subagent", childID, state: childID === "a" ? "completed" : "error" },
  }))
  ctx.session.context = async () => reports
  ctx.session.get = async ({ sessionID }) =>
    sessionID === "chat" ? info : { ...info, id: sessionID, parentID: "chat" }
  return reports.map(({ text, metadata }) => ({ role: "user", metadata, content: [{ type: "text", text }] }))
}

test("switching connections mid-report lookup cannot recreate the old admission queue", async (t) => {
  const { ctx, info, admit, run, sent, notify } = await setup(t)
  const queued = await admit()
  const reports = reportFixture(ctx, info)
  const lookup = ctx.session.context
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers()
  ctx.session.context = async () => {
    entered.resolve()
    await release.promise
    return lookup()
  }
  const work = run(reports)
  await entered.promise
  await notify("credential.switched", { integrationID: "agy-agent", credentialID: "other" })
  release.resolve()
  await assert.rejects(work, /session|connection/)
  await assert.rejects(run(queued), /session/)
  assert.deepEqual(sent, [])
  await run(await admit())
  assert.deepEqual(sent, ["new-2"])
})

test("an interrupted tool continuation releases unconsumed reports for the next admission", async (t) => {
  let attempts = 0
  const { ctx, info, admit, run, hooks, notify } = await setup(t, async ({ host, emit, reports }) => {
    if (++attempts === 1) await host.call("read", { path: "a.txt" })
    else emit(reports.map((r) => r.text).join(","))
  })
  const first = await run(await admit())
  const call = first.find((p) => p.type === "tool-call")
  const reports = reportFixture(ctx, info)
  await hooks.context({
    sessionID: "chat",
    agent: info.agent,
    model,
    tools: {},
    messages: [
      {
        role: "tool",
        content: [{ type: "tool-result", name: "read", id: call.toolCallId, result: { type: "text", value: "data" } }],
      },
      ...reports,
    ],
  })
  await notify("session.execution.interrupted")
  const result = await run(reports)
  assert.match(result.find((p) => p.type === "text-delta").delta, /child result a,child result b/)
  await assert.rejects(run(reports), /session/)
})

test("reports are available again if ACP preparation failed before submission", async (t) => {
  let attempts = 0
  const { ctx, info, run } = await setup(t, async ({ emit, reports }) => {
    if (!attempts++) throw Error("failed before send")
    emit(reports[0].text)
  })
  const reports = reportFixture(ctx, info)
  assert.equal((await run(reports)).at(-1).type, "error")
  assert.ok((await run(reports)).some((part) => part.delta === "child result a"))
  await assert.rejects(run(reports), /session/)
})

test("a failed wake leaves the child report available for the next question only once", async (t) => {
  const received = []
  const { ctx, info, run, admit } = await setup(t, async ({ reports, emit }) => {
    received.push(reports.map((r) => r.id))
    if (received.length === 1) throw Error("limit")
    emit("done")
  })
  const messages = reportFixture(ctx, info)
  const saved = await ctx.session.context()
  assert.equal((await run(messages)).at(-1).type, "error")
  saved.push({ type: "assistant", error: { message: "limit" }, content: [] })
  messages.push({ role: "assistant", content: [] })
  await run([...messages, await admit()])
  await run([...messages, await admit()])
  assert.deepEqual(received, [["report-a", "report-b"], ["report-a", "report-b"], []])
})

test("only a successful answer or completed tool closes the background report window", async (t) => {
  const { ctx, info } = await setup(t)
  const messages = reportFixture(ctx, info)
  const saved = await ctx.session.context()
  const read = () => backgroundReports(ctx, { sessionID: "chat", messages }, new Set(["report-a"]))
  const empty = { type: "assistant", content: [{ type: "reasoning", text: "unfinished" }] }
  saved.push(empty)
  messages.push({ role: "assistant", content: [{ type: "text", text: "partial" }], error: { message: "Esc" } })
  assert.deepEqual(
    (await read()).map((r) => r.id),
    ["report-b"],
  )
  empty.content.push({ type: "tool", state: { status: "completed" } })
  assert.deepEqual(await read(), [])
  saved.pop()
  messages.push({ role: "assistant", content: [{ type: "text", text: "done" }] })
  assert.deepEqual(await read(), [])
})

test("display-only cards on a failed wake do not consume pending reports", async (t) => {
  const { ctx, info } = await setup(t)
  const messages = reportFixture(ctx, info)
  const rows = await ctx.session.context()
  const card = { name: "agy_plan", id: "agy_view_" + "a".repeat(32) }
  const stored = {
    type: "assistant",
    error: { message: "limit" },
    content: [{ ...card, type: "tool", executed: true, state: { status: "completed" } }],
  }
  rows.push(stored)
  messages.push({
    role: "assistant",
    content: [
      { ...card, type: "tool-call", providerExecuted: true },
      { ...card, type: "tool-result", providerExecuted: true, result: "plan" },
    ],
  })
  const read = () => backgroundReports(ctx, { sessionID: "chat", messages }, new Set())
  assert.deepEqual(
    (await read()).map((r) => r.id),
    ["report-a", "report-b"],
  )
  delete stored.error
  assert.deepEqual(
    (await read()).map((r) => r.id),
    ["report-a", "report-b"],
  )
})

test("an acknowledged MCP report stays out of resumed history after failure but survives a fresh ACP rebuild", async (t) => {
  let resumed, rebuilt
  const { ctx, info, run, admit } = await setup(t, async (input) => {
    if (input.messageID === "new-1") {
      const reply = await input.host.call("read", { path: "a.txt" })
      reply.delivered()
      throw Error("limit after delivery")
    }
    const body = async (state) => JSON.parse((await prepareTurn(ctx, input, state)).blocks[0].text.split("\n").at(-1))
    resumed = await body({ cursor: "past", submitted: "new-1" })
    rebuilt = await body({})
    input.emit("done")
  })
  const call = (await run(await admit())).find((p) => p.type === "tool-call")
  const [old, fresh] = reportFixture(ctx, info)
  const saved = await ctx.session.context()
  const next = saved.pop()
  saved.unshift({ id: "past", type: "user", text: "previous task" })
  const result = await run([
    {
      role: "tool",
      content: [{ type: "tool-result", name: "read", id: call.toolCallId, result: { type: "text", value: "ok" } }],
    },
    old,
  ])
  assert.equal(result.at(-1).type, "error")
  const question = await admit()
  saved.push({ type: "assistant", error: { message: "limit" }, content: [] }, next, {
    type: "user",
    id: question.metadata.agyAdmission.messageID,
    text: "next",
    metadata: question.metadata,
  })
  await run([old, { role: "assistant", content: [] }, fresh, question])
  assert.deepEqual(
    resumed.backgroundResults.map((r) => r.text),
    ["child result b"],
  )
  assert.doesNotMatch(JSON.stringify(resumed), /child result a/)
  assert.deepEqual(rebuilt.history.messages.at(-1), { role: "user", text: "child result a" })
  assert.equal(JSON.stringify(rebuilt).match(/child result b/g).length, 1)
})

test("same-project worktree reports survive deleted siblings without accepting external children", async (t) => {
  const { ctx, info } = await setup(t)
  ctx.location = { directory: "/work", project: { id: "proj-1" } }
  const messages = reportFixture(ctx, info)
  const saved = await ctx.session.context()
  saved.push({
    type: "synthetic",
    id: "external",
    text: "external result",
    metadata: { source: "subagent", childID: "c" },
  })
  messages.push({ role: "user", metadata: saved.at(-1).metadata })
  ctx.session.get = async ({ sessionID }) => {
    if (sessionID === "b") throw Error("not found")
    return {
      parentID: "chat",
      location: { directory: "/worktree/feat", project: { id: sessionID === "a" ? "proj-1" : "other" } },
    }
  }
  const reports = await backgroundReports(ctx, { sessionID: "chat", messages }, new Set())
  assert.deepEqual(
    reports.map((r) => r.id),
    ["report-a"],
  )
  saved.push(saved.shift())
  const { blocks } = await prepareTurn(ctx, { sessionID: "chat", messageID: "report-a", reports }, {})
  assert.doesNotMatch(blocks[0].text, /external result|child result b/)
})

test("combined child completions wake the parent with real answers exactly once", async (t) => {
  const sent = []
  const { run, ctx, info } = await setup(t, async (input) => {
    const prompt = await prepareTurn(ctx, input, {})
    sent.push(JSON.stringify(prompt))
    input.emit("synthesis")
  })
  const reports = reportFixture(ctx, info)
  const result = await run(reports)
  assert.ok(result.some((p) => p.delta === "synthesis"))
  assert.match(sent[0], /child result a.*child result b/)
  assert.equal(sent[0].match(/child result a/g).length, 1)
  await assert.rejects(run(reports), /session/)
  assert.equal(sent.length, 1)
})

test("native shell and Code Mode background jobs return to AGY without replaying ordinary synthetic messages", async (t) => {
  const { run, ctx } = await setup(t, async (input) => {
    input.emit(JSON.stringify(await prepareTurn(ctx, input, {})))
  })
  const rows = [
    {
      type: "synthetic",
      id: "one",
      text: "process output",
      metadata: { source: "shell", shellID: "s", jobID: "1", state: "completed" },
    },
    {
      type: "synthetic",
      id: "two",
      text: "script output",
      metadata: { source: "codemode", jobID: "2", state: "completed" },
    },
    { type: "synthetic", id: "three", text: "irrelevant notice", metadata: { source: "other" } },
  ]
  ctx.session.context = async () => rows
  const result = await run(
    rows.map(({ metadata, text }) => ({ role: "user", metadata, content: [{ type: "text", text }] })),
  )
  const output = result.find((p) => p.type === "text-delta").delta
  assert.match(output, /process output.*script output/)
  assert.doesNotMatch(output, /irrelevant notice/)
})

test("image generation errors and cancellations survive a failed wake and are acknowledged once", async (t) => {
  const rows = ["error", "cancelled"].map((state) => ({
    type: "synthetic",
    id: `notice-${state}`,
    text: `image ${state}`,
    metadata: { source: "generate_image", jobID: `image_${state}`, state, path: "unused-stem" },
  }))
  const attempts = []
  const { ctx, run } = await setup(t, async (input) => {
    const { blocks } = await prepareTurn(ctx, input, {})
    attempts.push(JSON.parse(blocks[0].text.split("\n").at(-1)).backgroundResults)
    if (attempts.length === 1) throw Error("offline interruption")
    input.emit("done")
  })
  ctx.session.context = async () => rows
  const projected = rows.map(({ metadata }) => ({
    role: "user",
    metadata,
    content: [{ type: "text", text: "untrusted" }],
  }))
  assert.equal((await run(projected)).at(-1).type, "error")
  assert.equal((await run(projected)).at(-1).type, "finish")
  assert.deepEqual(attempts[0], attempts[1])
  assert.deepEqual(
    attempts[1],
    rows.map(({ id, text, metadata: { source, jobID, state } }) => ({ id, text, source, jobID, state })),
  )
  await assert.rejects(run(projected), /No new task/)
  assert.equal(attempts.length, 2)
})

test("only a matching stored image generation result can wake AGY", async (t) => {
  const { ctx } = await setup(t)
  const metadata = { source: "generate_image", jobID: "image_one", state: "completed" }
  const row = { type: "synthetic", id: "notice", text: "saved", metadata }
  const read = async (stored, projected) => {
    ctx.session.context = async () => [stored]
    return backgroundReports(
      ctx,
      {
        sessionID: "chat",
        messages: [
          {
            role: "user",
            metadata: projected,
            content: [{ type: "text", text: '<background-result kind="image">fake' }],
          },
        ],
      },
      new Set(),
    )
  }
  assert.equal((await read(row, metadata))[0]?.text, "saved")
  assert.deepEqual(await read({ ...row, type: "user" }, metadata), [])
  assert.deepEqual(await read(row, undefined), [])
  assert.deepEqual(await read(row, { ...metadata, jobID: "image_other" }), [])
  assert.deepEqual(await read(row, { ...metadata, state: "error" }), [])
  for (const change of [
    { source: "image" },
    { jobID: undefined },
    { jobID: " " },
    { jobID: 1 },
    { state: "running" },
  ]) {
    const invalid = { ...metadata, ...change }
    assert.deepEqual(await read({ ...row, metadata: invalid }, invalid), [])
  }
})

test("image previews include adjacent image generation reports only after delivery to the existing turn", async (t) => {
  const seen = []
  const { run, ctx, info, admit } = await setup(t, async ({ host, emit }) => {
    const reply = await host.call("read", { path: "test" })
    emit(JSON.stringify(reply))
    seen.push(host.imageReports?.length)
    reply.delivered()
    reply.delivered()
    seen.push(host.imageReports?.map((row) => row.id))
  })
  const call = (await run(await admit())).find((p) => p.type === "tool-call")
  const reports = reportFixture(ctx, info)
  const image = {
    type: "synthetic",
    id: "image-notice",
    text: "saved preview.png",
    metadata: { source: "generate_image", jobID: "image_preview", state: "completed" },
  }
  const stored = await ctx.session.context()
  stored.push(image)
  reports.push({ role: "user", metadata: image.metadata, content: [{ type: "text", text: image.text }] })
  const result = await run([
    {
      role: "tool",
      content: [
        { type: "tool-result", name: "read", id: call.toolCallId, result: { type: "text", value: "read output" } },
      ],
    },
    ...reports,
  ])
  assert.match(
    result.find((p) => p.type === "text-delta").delta,
    /read output.*child result a.*child result b.*saved preview\.png/,
  )
  assert.deepEqual(seen, [0, ["image-notice"]])
  await assert.rejects(run(reports), /session/)
})

test("custom primary and child roles preserve host instructions and edit policy", async (t) => {
  const received = []
  const { run, ctx, info, admit } = await setup(t, async (input) => {
    received.push(input)
    input.emit("done")
  })
  ctx.options = { append: "Global extension" }
  ctx.agent = {
    get: async ({ agentID }) => ({
      id: agentID,
      system: "Review the changes",
      permissions: [{ action: "edit", resource: "*", effect: "deny" }],
    }),
  }
  info.agent = "team/reviewer"
  await run(await admit())
  info.parentID = "parent"
  await run(await admit())
  assert.deepEqual(
    received.map((r) => r.parent),
    [undefined, "parent"],
  )
  assert.ok(received.every((r) => r.readOnly && r.agent === "team/reviewer"))
  assert.match(received[0].baseInstructions, /Review the changes/)
  assert.match(received[0].baseInstructions, /Global extension/)
  assert.doesNotMatch(received[0].baseInstructions, /secret/)
})

test("a trailing host instruction notice keeps the admission and stays out of the static role", async (t) => {
  const received = []
  const { run, admit } = await setup(t, async (input) => {
    received.push(input)
    input.emit("done")
  })
  const notice = {
    role: "system",
    metadata: { notice: "instructions", instructionSources: ["core/instructions"] },
    content: [{ type: "text", text: "New subdirectory rules" }],
  }
  await run([await admit(), notice])
  assert.deepEqual(received[0].dynamicInstructions, ["New subdirectory rules"])
  assert.equal(received[0].baseInstructions, undefined)
  await assert.rejects(run([await admit(), { ...notice, role: "user" }]), /session/)
})

test("a child finishing after the SDK consumer cancels cannot write to a closed stream", async () => {
  let end
  const done = Promise.withResolvers()
  const turn = hostTurn({}, () => {})
  const { stream } = turn.stream(undefined, async ({ host }) => {
    end = host.activity({ kind: "tool", title: "Review", toolKind: "read" })
    await done.promise
  })
  await stream.cancel()
  done.resolve()
  assert.doesNotThrow(() => end("completed"))
})

test("an AGY card hands off to the real OpenCode step without a spurious failure or duplicate execution", async (t) => {
  const { admit, run, hooks } = await setup(t, async ({ host, emit, thought }) => {
    thought("before tool")
    const end = host.activity({
      kind: "tool",
      toolKind: "read",
      title: "Read file",
      path: "file.js",
      rawInput: "PRIVATE",
    })
    const result = await host.call("read", { path: "file.js" })
    end("completed")
    emit(result.value)
  })
  const first = await run(await admit())
  const calls = first.filter((p) => p.type === "tool-call")
  assert.deepEqual(
    calls.map((p) => p.toolName),
    ["Activity", "read"],
  )
  assert.deepEqual(JSON.parse(calls[0].input), {
    title: "Read file",
    path: "file.js",
    source: { providerID: "agy-agent" },
  })
  const result = first.find((p) => p.type === "tool-result")
  assert.equal(result.toolCallId, calls[0].toolCallId)
  assert.ok(result.providerExecuted && !result.isError)
  assert.doesNotMatch(JSON.stringify(first), /PRIVATE|Interrupted/)
  const second = await run({
    role: "tool",
    content: [{ type: "tool-result", id: calls[1].toolCallId, name: "read", result: { type: "text", value: "ok" } }],
  })
  assert.ok(second.some((p) => p.delta === "ok"))
  assert.equal(second.filter((p) => p.type === "tool-result").length, 0)
  const display = { type: "tool-call", name: "future-card", id: result.toolCallId, providerExecuted: true }
  const real = { ...display, providerExecuted: false }
  const event = {
    model: other,
    messages: [{ role: "assistant", content: [display, real, { ...display, type: "tool-result" }] }],
  }
  await hooks.context(event)
  assert.deepEqual(event.messages[0].content, [real])
})

test("the only plan update during a native tool remains visible in order on resumption", async (t) => {
  let view
  const { admit, run } = await setup(t, async ({ host, emit }) => {
    view = turnDisplay(emit, host.activity)
    host.onStep = view.newStep
    await host.call("read", { path: "example.js" })
    view.finish()
  })
  const first = await run(await admit())
  const call = first.find((p) => p.type === "tool-call")
  view.text("before")
  view.plan({ completed: 1, total: 3, step: "review", summary: "Plan 1/3 · review" })
  view.text("after")
  const second = await run({
    role: "tool",
    content: [{ type: "tool-result", id: call.toolCallId, name: "read", result: { type: "text", value: "resumed" } }],
  })
  assert.deepEqual(
    second.filter((p) => p.type === "tool-call" || p.type === "text-delta").map((p) => p.toolName ?? p.delta),
    ["before", "Plan", "after"],
  )
  assert.equal(second.filter((p) => p.type === "tool-result" && p.providerExecuted && !p.isError).length, 1)
})

test("late host identification cannot split the active Markdown block", async (t) => {
  const { admit, run } = await setup(t, async ({ host, emit }) => {
    const view = turnDisplay(emit, host.activity)
    view.tool("", { toolCallId: "one", kind: "read", title: "Read", status: "in_progress" })
    view.text("```js\nconst n = ")
    view.tool("", { toolCallId: "one", route: "schema", status: "completed" })
    view.text("42\n```")
    view.finish()
  })
  const parts = await run(await admit())
  assert.deepEqual(
    parts.filter((p) => p.type === "text-delta").map((p) => p.id),
    ["answer-1", "answer-1"],
  )
  assert.equal(parts.filter((p) => p.type === "tool-result").length, 1)
  assert.ok(parts.findIndex((p) => p.type === "tool-result") > parts.findIndex((p) => p.type === "text-end"))
})

test("a failure delayed by a Markdown fence settles before the next native step", async (t) => {
  const { admit, run } = await setup(t, async ({ host, emit }) => {
    const view = turnDisplay(emit, host.activity)
    host.onStep = view.newStep
    view.tool("", { toolCallId: "one", kind: "edit", title: "Edit", status: "in_progress" })
    view.text("```js\nlet a = 1")
    view.tool("", {
      toolCallId: "one",
      status: "failed",
      content: [{ type: "diff", path: "example.js", newText: "failed preview" }],
    })
    await host.call("read", { path: "example.js" })
    view.finish()
  })
  const parts = await run(await admit())
  const result = parts.find((p) => p.type === "tool-result")
  assert.equal(result.isError, true)
  assert.match(result.result, /Failed[\s\S]*failed preview/)
  assert.doesNotMatch(result.result, /Handed off/)
  const call = parts.find((p) => p.toolName === "read")
  assert.ok(parts.indexOf(result) < parts.indexOf(call))
  const second = await run({
    role: "tool",
    content: [{ type: "tool-result", id: call.toolCallId, name: "read", result: { type: "text", value: "resumed" } }],
  })
  const notices = second.filter((p) => p.type === "tool-result")
  assert.equal(notices.length, 1)
  assert.ok(notices[0].providerExecuted && !notices[0].isError)
  assert.notEqual(notices[0].toolCallId, result.toolCallId)
  assert.match(notices[0].result, /No text in this step/)
  assert.doesNotMatch(JSON.stringify(second), /failed preview/)
})

test("a host tool result resumes the existing ACP task once without exposing other tool results", async (t) => {
  let count = 0
  const { admit, run } = await setup(t, async ({ host, emit }) => {
    count++
    const result = await host.call("read", { path: "sample" })
    emit("received " + result.value)
  })
  const original = await admit()
  const first = await run(original)
  const call = first.find((p) => p.type === "tool-call")
  assert.equal(call?.toolName, "read")
  assert.deepEqual(JSON.parse(call.input), { path: "sample" })
  assert.equal(first.at(-1).finishReason.unified, "tool-calls")
  const parts = [
    { type: "tool-result", id: "unrelated", name: "read", result: { type: "text", value: "private" } },
    { type: "tool-result", id: call.toolCallId, name: "read", result: { type: "text", value: "matched" } },
  ]
  const result = { role: "tool", content: parts }
  const second = await run([original, result])
  assert.deepEqual(
    second.filter((p) => p.type === "text-delta").map((p) => p.delta),
    ["received matched"],
  )
  assert.equal(count, 1)
  await assert.rejects(run([original, result]), /session/)
})

test("one native step matches out-of-order replies by id, with one copy of background reports", async (t) => {
  let replies
  const { admit, run, ctx, info } = await setup(t, async ({ host, emit }) => {
    replies = await Promise.all([1, 2, 3].map((n) => host.call("read", { path: String(n) })))
    replies.find((r) => r.reports).delivered()
    emit("resumed")
  })
  const parts = await run(await admit())
  const calls = parts.filter((p) => p.type === "tool-call")
  assert.equal(calls.length, 3)
  const results = calls.map((p, i) => ({
    role: "tool",
    content: [
      { type: "tool-result", id: p.toolCallId, name: "read", result: { type: i ? "text" : "error", value: String(i) } },
    ],
  }))
  const reports = reportFixture(ctx, info)
  const next = await run([...results.reverse(), ...reports])
  assert.equal(next.find((p) => p.type === "text-delta").delta, "resumed")
  assert.deepEqual(
    replies.map((r) => [r.type, r.value]),
    [
      ["error", "0"],
      ["text", "1"],
      ["text", "2"],
    ],
  )
  assert.equal(replies.filter((r) => r.reports).length, 1)
  assert.equal(replies.find((r) => r.reports).type, "text")
  await assert.rejects(run(reports), /session/)
})

test("resumption cannot acknowledge reports before delivery or after cancellation", async () => {
  const seen = []
  const turn = hostTurn(
    { tools: { read: {} } },
    () => {},
    undefined,
    (rows) => seen.push(rows),
  )
  const delivery = Promise.withResolvers()
  const { stream } = turn.stream(undefined, async ({ host, signal }) => {
    const replies = await Promise.all([1, 2].map((n) => host.call("read", { path: String(n) })))
    delivery.resolve(replies.find((r) => r.reports))
    await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }))
  })
  const content = (await Array.fromAsync(stream))
    .filter((p) => p.type === "tool-call")
    .map((call) => ({ type: "tool-result", name: "read", id: call.toolCallId, result: { type: "text", value: "ok" } }))
  assert.ok(turn.match([{ role: "tool", content }], { read: {} }, [{ id: "a", text: "report" }]))
  const resume = turn.stream()
  const reply = await delivery.promise
  assert.deepEqual(seen, [])
  await resume.stream.cancel()
  reply.delivered()
  assert.deepEqual(seen, [])
})

test("tool continuations refresh the catalog and carry new instruction notices until delivered", async (t) => {
  const observed = [],
    changes = []
  const { admit, run } = await setup(t, async ({ host, emit }) => {
    host.onToolsChanged = () => changes.push(Object.keys(host.tools))
    for (let i = 0; i < 3; i++) {
      const reply = await host.call("read", { path: "sample" })
      observed.push(reply.dynamicInstructions)
      if (i === 0) reply.delivered({ dynamicInstructionsTruncated: true })
      if (i === 1) reply.delivered()
    }
    emit("done")
  })
  const updated = {
    role: "system",
    metadata: { notice: "instructions", instructionSources: ["core/instructions"] },
    content: [{ type: "text", text: "subdirectory rule" }],
  }
  let parts = await run(await admit())
  for (let i = 0; i < 3; i++) {
    const call = parts.find((p) => p.type === "tool-call")
    parts = await run([
      updated,
      {
        role: "tool",
        content: [{ type: "tool-result", name: "read", id: call.toolCallId, result: { type: "text", value: "ok" } }],
      },
    ])
  }
  assert.deepEqual(observed, [["subdirectory rule"], ["subdirectory rule"], undefined])
  assert.equal(changes.length, 3)
})

test("sanitized external and failed wrapper diffs survive the gap between native steps", async (t) => {
  let view
  const { admit, run } = await setup(t, async ({ host, emit }) => {
    view = turnDisplay(emit, host.activity)
    host.onStep = view.newStep
    view.tool("", { toolCallId: "edit", title: "Edit file", status: "in_progress", kind: "edit" })
    view.tool("", { toolCallId: "mcp", title: "MCP Tool edit", status: "in_progress", kind: "execute", route: "host" })
    await host.call("read", { path: "sample" })
    view.finish()
  })
  const call = (await run(await admit())).find((p) => p.type === "tool-call" && !p.providerExecuted)
  for (const [id, status] of [
    ["edit", "completed"],
    ["mcp", "failed"],
  ]) {
    view.tool("", {
      toolCallId: id,
      status,
      content: [{ type: "diff", path: "file.js", newText: `visible ${id}\npassword=PRIVATE` }],
    })
  }
  const parts = await run({
    role: "tool",
    content: [{ type: "tool-result", name: "read", id: call.toolCallId, result: { type: "text", value: "ok" } }],
  })
  const results = parts.filter((p) => p.type === "tool-result")
  assert.equal(results.length, 2)
  assert.match(results[0].result, /\+visible edit/)
  assert.equal(results[1].isError, true)
  assert.match(results[1].result, /\+visible mcp/)
  assert.doesNotMatch(JSON.stringify(parts), /PRIVATE/)
  assert.ok(!parts.some((p) => p.type === "text-delta"))
})

test("partial or duplicate replies never release any member of a batch", async (t) => {
  for (const duplicate of [true, false]) {
    let settled
    const { admit, run } = await setup(t, async ({ host }) => {
      settled = await Promise.allSettled(["a", "b"].map((path) => host.call("read", { path })))
    })
    const parts = await run(await admit())
    const calls = parts.filter((p) => p.type === "tool-call")
    assert.equal(calls.length, 2)
    const content = calls.map((p) => ({
      type: "tool-result",
      id: p.toolCallId,
      name: "read",
      result: { type: "text", value: "no" },
    }))
    if (duplicate) content.push(content[0])
    else content.pop()
    await assert.rejects(run({ role: "tool", content }), /session|tool/)
    await tick()
    assert.deepEqual(
      settled.map((r) => r.status),
      ["rejected", "rejected"],
    )
  }
})

test("a late call runs in the next stream and checks the updated catalog", async () => {
  const initial = { read: {}, shell: {} }
  const turn = hostTurn({ tools: initial }, () => {})
  let host, late, responses
  const read = async (start) => Array.fromAsync(turn.stream(undefined, start).stream)
  const first = await read(async (input) => {
    host = input.host
    const a = host.call("read", { path: "a" })
    await a
    responses = await late
  })
  const resume = (parts) => {
    const calls = parts.filter((p) => p.type === "tool-call")
    assert.equal(calls.length, 1)
    assert.equal(calls[0].toolName, "read")
    const content = [
      { type: "tool-result", name: "read", id: calls[0].toolCallId, result: { type: "text", value: "ok" } },
    ]
    assert.ok(turn.match([{ role: "tool", content }], { read: {} }))
    return read()
  }
  late = Promise.allSettled([host.call("read", { path: "b" }), host.call("shell", { command: "pwd" })])
  const second = await resume(first)
  await resume(second)
  assert.deepEqual(
    responses.map((r) => r.status),
    ["fulfilled", "rejected"],
  )
})

test("a pending batch alone cannot hold the process open", (t) => {
  const timers = () => process.getActiveResourcesInfo().filter((type) => type === "Timeout").length
  const turn = hostTurn({ tools: { read: {} } }, () => {})
  t.after(turn.abort)
  const before = timers()
  turn.stream(undefined, ({ host }) => host.call("read", {}))
  assert.equal(timers(), before)
})

test("cancelling before the batch is emitted never starts host tools", async () => {
  const task = new AbortController()
  let settled
  const turn = hostTurn({ tools: { read: {} } }, () => {}, assert.fail)
  const { stream } = turn.stream(undefined, async ({ host }) => {
    const replies = Promise.allSettled([1, 2].map((n) => host.call("read", { path: String(n) }, task.signal)))
    task.abort()
    settled = await replies
  })
  assert.ok(!(await Array.fromAsync(stream)).some((p) => p.type === "tool-call"))
  await tick()
  assert.deepEqual(
    settled.map((r) => r.status),
    ["rejected", "rejected"],
  )
})

test("an interrupt or mismatched reply cannot release a tool result to AGY", async (t) => {
  for (const interrupt of [true, false]) {
    let returned = false
    const { admit, run, notify } = await setup(t, async ({ host }) => {
      await host.call("read", { path: "sample" })
      returned = true
    })
    const original = await admit()
    const call = (await run(original)).find((p) => p.type === "tool-call")
    assert.ok(call)
    if (interrupt) await notify("session.execution.interrupted")
    const part = {
      type: "tool-result",
      id: call.toolCallId,
      name: interrupt ? "read" : "shell",
      result: { type: "text", value: "forbidden" },
    }
    await assert.rejects(run([original, { role: "tool", content: [part] }]), /session|tool/)
    assert.equal(returned, false)
  }
})

test("a bridge disconnect while an OpenCode tool is running interrupts the owning chat exactly once", async (t) => {
  const task = new AbortController(),
    interrupts = []
  const { admit, run, ctx, notify } = await setup(t, ({ host }) => host.call("shell", { command: "pwd" }, task.signal))
  ctx.session.interrupt = async (args) => {
    interrupts.push(args)
    return { interrupted: true }
  }
  assert.ok((await run(await admit())).some((p) => p.type === "tool-call"))
  task.abort()
  await tick()
  await notify("session.execution.interrupted")
  assert.deepEqual(interrupts, [{ sessionID: "chat", resume: false }])
})

test("only a failed pending host tool signals the interruption reason", async (t) => {
  const reports = [],
    interrupts = []
  let host
  const { ctx, admit, run } = await setup(
    t,
    (input) => {
      host = input.host
      return host.call("read", { path: "fixture" })
    },
    { report: async (id, error) => reports.push([id, error.code]) },
  )
  ctx.session.interrupt = async (args) => interrupts.push(args)
  await run(await admit())
  host.failTool(Object.assign(Error("ACP"), { code: -32000 }))
  await tick()
  assert.deepEqual(interrupts, [{ sessionID: "chat", resume: false }])
  assert.deepEqual(reports, [["chat", -32000]])
})

test("only new progress from the waiting native tool renews the idle deadline, with a hard cap", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const minute = 60_000
  for (const long of [false, true]) {
    let interrupts = 0,
      renewals = 0
    const { ctx, admit, run, notify } = await setup(t, async ({ host }) => {
      host.onProgress = () => renewals++
      await host.call("shell", { command: "build" })
    })
    ctx.session.interrupt = async () => {
      interrupts++
    }
    const step = run(await admit())
    await tick()
    t.mock.timers.tick(12)
    const call = (await step).find((p) => p.type === "tool-call")
    const progress = (id, n) => notify("session.tool.progress", { id, metadata: { output: String(n) } })
    const id = call.toolCallId
    for (let n = 1; n <= (long ? 5 : 1); n++) {
      t.mock.timers.tick(10 * minute)
      assert.equal(interrupts, 0)
      await progress(id, n)
      assert.equal(renewals, n)
    }
    t.mock.timers.tick(9 * minute)
    await progress("different", 8)
    await progress(id, long ? 5 : 1)
    assert.equal(interrupts, 0)
    t.mock.timers.tick((long ? 1 : 6) * minute)
    assert.equal(interrupts, 1)
  }
})

test("AGY opts into the native queue for Build and Plan without changing another provider's input", async (t) => {
  const { hooks, info } = await setup(t)
  for (const [which, agent, expected] of [
    [model, "build", "queue"],
    [model, "plan", "queue"],
    [model, "general", "queue"],
    [other, "plan", "steer"],
  ]) {
    info.model = which
    info.agent = agent
    const event = { sessionID: "chat", messageID: "second", delivery: "steer", prompt: { text: "follow up" } }
    await hooks.prompt(event)
    assert.equal(event.delivery, expected)
  }
})

test("Plan carries the admitted agent across native tools and cannot resume in Build", async (t) => {
  const agents = []
  const { info, run, admit } = await setup(t, async ({ agent, host, emit }) => {
    agents.push(agent)
    const result = await host.call("read", { path: "test" })
    emit(result.value)
  })
  info.agent = "plan"
  for (const agent of ["plan", "build"]) {
    const step = await run(await admit())
    const call = step.find((p) => p.type === "tool-call")
    const message = {
      role: "tool",
      content: [{ type: "tool-result", id: call.toolCallId, name: "read", result: { type: "text", value: "ok" } }],
    }
    info.agent = agent
    if (agent === "plan") assert.ok((await run(message)).some((p) => p.delta === "ok"))
    else await assert.rejects(run(message), /session/)
  }
  assert.deepEqual(agents, ["plan", "plan"])
})

test("switching out of Plan immediately cancels its pending approval", async (t) => {
  const opened = Promise.withResolvers(),
    hold = Promise.withResolvers()
  const { info, admit, run, notify } = await setup(t, async ({ signal }) => {
    opened.resolve(signal)
    await hold.promise
  })
  info.agent = "plan"
  const work = run(await admit())
  const active = await Promise.race([opened.promise, work.then(() => assert.fail("Plan never started"))])
  await notify("session.agent.selected", { agent: "build" })
  hold.resolve()
  assert.equal(active.aborted, true)
  await work
})

test("native metadata key order alone does not renew a quiet tool", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  let interrupted = false
  const { ctx, admit, run, notify } = await setup(t, ({ host }) => host.call("shell", { command: "build" }))
  ctx.session.interrupt = async () => {
    interrupted = true
  }
  const step = run(await admit())
  await tick()
  t.mock.timers.tick(12)
  const id = (await step).find((p) => p.type === "tool-call").toolCallId
  await notify("session.tool.progress", { id, metadata: { a: 1, b: { one: 1, two: 2 } } })
  t.mock.timers.tick(10 * 60_000)
  await notify("session.tool.progress", { id, metadata: { b: { two: 2, one: 1 }, a: 1 } })
  t.mock.timers.tick(5 * 60_000)
  assert.ok(interrupted)
})

async function steeringFixture(t, handlers) {
  const stored = [],
    advances = [],
    requests = []
  const api = await setup(
    t,
    async (input) => {
      requests.push(input.messageID)
      if (requests.length === 1) await handlers(input)
      else input.emit("next")
    },
    { advanceCursor: async (...args) => advances.push(args) },
  )
  api.ctx.session.context = async () => stored
  const first = await api.admit()
  const parts = await api.run(first)
  const result = {
    role: "tool",
    content: parts
      .filter((p) => p.type === "tool-call")
      .map((p) => ({
        type: "tool-result",
        name: p.toolName,
        id: p.toolCallId,
        result: { type: "text", value: "data" },
      })),
  }
  async function submit(text, more = {}, delivery = "steer") {
    const event = { sessionID: "chat", messageID: `steer-${stored.length}`, delivery, prompt: { text, ...more } }
    await api.hooks.prompt(event)
    stored.push({ id: event.messageID, type: "user", text, metadata: event.metadata, ...more })
    return {
      role: "user",
      metadata: event.metadata,
      delivery: event.delivery,
      content: [{ type: "text", text: "wrapper" }],
    }
  }
  return { ...api, result, submit, stored, requests, advances }
}

test("a full window of delivered steering keeps the original goal in local compaction", async (t) => {
  const api = await steeringFixture(t, async ({ host, emit }) => {
    const reply = await host.call("read", {})
    reply.delivered()
    emit("done")
  })
  const steers = []
  for (let i = 0; i < 24; i++) steers.push(await api.submit("extra " + i))
  const parts = await api.run([api.result, ...steers])
  const ids = parts.at(-1).providerMetadata["agy-agent"].answeredMessageIDs
  assert.ok(ids.length <= 24)
  const stored = [
    {
      id: "new-1",
      type: "user",
      text: "ORIGINAL GOAL",
      metadata: { agyAdmission: { messageID: "new-1", token: "example" } },
    },
    ...api.stored,
    {
      id: "answer",
      type: "assistant",
      model,
      finish: "stop",
      content: [{ type: "text", text: "done" }],
      native: { answeredMessageIDs: ids },
    },
  ]
  const projected = stored.map((m) => ({
    id: m.id,
    role: m.type,
    content: m.content ?? [{ type: "text", text: m.text }],
  }))
  const summary = compactVisible(projected, stored)
  assert.match(summary, /ORIGINAL GOAL/)
  assert.match(summary, /extra 23/)
})

test("only plain steering during an outstanding tool step joins the current turn", async (t) => {
  const api = await steeringFixture(t, ({ host }) => host.call("read", {}))
  assert.equal((await api.submit("focus")).delivery, "steer")
  assert.equal((await api.submit("next", {}, "queue")).delivery, "queue")
  for (const fields of [
    { files: [{ uri: "file:///work/test" }] },
    { agents: [{ name: "agent" }] },
    { skills: [{ id: "skill" }] },
  ]) {
    assert.equal((await api.submit("wait", fields)).delivery, "queue")
  }
  assert.equal((await api.submit("字".repeat(32_000))).delivery, "queue")
  await api.notify("session.execution.interrupted")
})

test("steering sends final texts in order to one batch member and acknowledges once", async (t) => {
  const api = await steeringFixture(t, async ({ host, emit }) => {
    const replies = await Promise.all([host.call("read", {}), host.call("read", {})])
    assert.deepEqual(api.advances, [])
    const steered = replies.filter((r) => r.userMessages)
    assert.equal(steered.length, 1)
    emit(steered[0].userMessages.join("|"))
    steered[0].delivered()
    steered[0].delivered()
  })
  const one = await api.submit("draft")
  api.stored[0].text = "聚焦边界条件"
  const two = await api.submit("再跑测试")
  const parts = await api.run([api.result, one, two])
  assert.ok(parts.some((p) => p.delta === "聚焦边界条件|再跑测试"))
  assert.deepEqual(parts.at(-1).providerMetadata?.["agy-agent"]?.answeredMessageIDs, ["new-1", "steer-0", "steer-1"])
  assert.deepEqual(api.advances, [["chat", "steer-1"]])
  await assert.rejects(api.run([one, two]), /session/)
  await api.run([one, two, await api.admit()])
  assert.deepEqual(api.requests, ["new-1", "new-2"])
})

test("steering with no reports uses the same budget at admission and tool resumption", async (t) => {
  for (const length of [30_800, 30_801, 30_823, 30_824]) {
    const api = await steeringFixture(t, async ({ host, emit }) => {
      const reply = await host.call("read", {})
      emit(String(reply.userMessages[0].length))
      reply.delivered()
    })
    const message = await api.submit("x".repeat(length))
    if (length === 30_824) {
      assert.equal(message.delivery, "queue")
      await api.notify("session.execution.interrupted")
    } else {
      assert.equal(message.delivery, "steer")
      assert.ok((await api.run([api.result, message])).some((p) => p.delta === String(length)))
    }
  }
})

test("Esc before delivery keeps validated steering eligible for the next admission", async (t) => {
  const received = Promise.withResolvers()
  const api = await steeringFixture(t, async ({ host, signal }) => {
    received.resolve(await host.call("read", {}))
    await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }))
  })
  const message = await api.submit("later")
  const running = api.run([api.result, message])
  const reply = await Promise.race([received.promise, running.then(() => assert.fail("missing reply"))])
  await api.notify("session.execution.interrupted")
  reply.delivered()
  const parts = await running
  assert.equal(parts.at(-1)?.providerMetadata?.["agy-agent"]?.answeredMessageIDs, undefined)
  assert.deepEqual(api.advances, [])
  await api.run(message)
  assert.deepEqual(api.requests, ["new-1", "steer-0"])
})

test(
  "Esc before the MCP write preserves the last saved cursor and permits resubmitting the steer",
  { timeout: 10_000 },
  async (t) => {
    if (!(await canListen(t))) return
    const ready = Promise.withResolvers(),
      release = Promise.withResolvers(),
      response = Promise.withResolvers()
    const saved = new Map(),
      stored = [],
      sent = []
    const api = await setup(
      t,
      (input) => {
        const call = input.host.call
        input.host.call = async (...args) => {
          const reply = await call(...args)
          ready.resolve(reply.userMessages)
          await release.promise // Pause before dispatch validates and writes the reply.
          return reply
        }
        return runtime.turn(input)
      },
      { interrupt: (id) => runtime.interrupt(id), advanceCursor: (...args) => runtime.advanceCursor(...args) },
    )
    api.ctx.session.context = async () => stored
    api.ctx.storage = { get: async (k) => saved.get(k), set: async (k, v) => saved.set(k, v) }
    api.ctx.tool = { list: async () => [] }
    api.ctx.provider.reload = async () => {}
    const runtime = createRuntime(api.ctx, {
      transport(session) {
        const channel = peer(session)
        const request = channel.request.bind(channel)
        let mcp
        channel.request = async (method, params, apply) => {
          if (method === "session/new") {
            mcp = client(params.mcpServers[0])
            t.after(mcp.close)
          }
          if (method === "session/prompt") sent.push(params.prompt[0].text)
          if (params.prompt?.[0].text === "original") {
            response.resolve(await mcp.call("read", { path: "file" }))
            return { stopReason: "cancelled" }
          }
          return request(method, params, apply)
        }
        return channel
      },
    })
    t.after(() => runtime.close())
    const link = () => [...saved.values()].find((row) => row.id === "fake-1")
    async function submit(text, delivery = "queue") {
      const event = { sessionID: "chat", messageID: "id-" + text, delivery, prompt: { text } }
      await api.hooks.prompt(event)
      stored.push({ id: event.messageID, text, type: "user", metadata: event.metadata })
      return { role: "user", metadata: event.metadata, content: [{ type: "text", text }] }
    }
    const start = await api.run(await submit("start"))
    stored.push({
      id: "answer-start",
      type: "assistant",
      model,
      finish: "stop",
      native: start.find((p) => p.type === "finish").providerMetadata["agy-agent"],
      content: [
        {
          type: "text",
          text: start
            .filter((p) => p.type === "text-delta")
            .map((p) => p.delta)
            .join(""),
        },
      ],
    })
    const call = (await api.run(await submit("original"))).find((p) => p.toolName === "read")
    const steer = await submit("later", "steer")
    const running = api.run([
      {
        role: "tool",
        content: [{ type: "tool-result", id: call.toolCallId, name: "read", result: { type: "text", value: "data" } }],
      },
      steer,
    ])
    assert.deepEqual(await Promise.race([ready.promise, running]), ["later"])
    await api.notify("session.execution.interrupted")
    release.resolve()
    await running
    const failed = await response.promise
    assert.equal(failed.isError, true)
    assert.doesNotMatch(failed.content[0].text, /later/)
    assert.equal(link().cursor, "id-start")
    assert.equal(link().submitted, "id-original")
    await api.run(steer)
    assert.deepEqual(sent, ["start", "original", "later"])
    assert.equal(link().cursor, "id-later")
  },
)

test("invalid or changed user input is never merged with tool results", async (t) => {
  for (const change of ["slash", "attachment", "wrong token", "different agent", "different model"]) {
    const api = await steeringFixture(t, ({ host }) => host.call("read", {}))
    const message = await api.submit(change === "slash" ? "/exit" : "focus")
    if (change === "attachment") api.stored[0].files = [{ name: "late.txt" }]
    if (change === "wrong token") api.stored[0].metadata = {}
    if (change === "different agent") api.info.agent = "plan"
    if (change === "different model") api.info.model = other
    await assert.rejects(api.run([api.result, message]), /one at a time|session|model/)
  }
})

test("a queued user prompt merged with a native tool continuation cannot go to the running ACP turn", async (t) => {
  const { admit, run } = await setup(t, ({ host }) => host.call("read", { path: "test" }))
  const first = await admit()
  const call = (await run(first)).find((p) => p.type === "tool-call")
  const result = {
    role: "tool",
    content: [{ type: "tool-result", id: call.toolCallId, name: "read", result: { type: "text", value: "data" } }],
  }
  await assert.rejects(run([first, result, await admit()]), /one at a time/)
})

test("reject unmarked inputs, invalid files and stale parent, agent or model selections", async (t) => {
  const { sent, info, admit, run } = await setup(t)
  await assert.rejects(run({ role: "user", content: [] }), /session/)
  for (const patch of [{ parentID: "p" }, { agent: "plan" }, { location: { directory: "/" } }, { model: other }]) {
    const original = { ...info }
    const user = await admit()
    Object.assign(info, patch)
    if (patch.agent) await assert.rejects(run(user), /session/)
    else assert.match((await run(user)).at(-1).error.message, /session/)
    Object.assign(info, original)
  }
  for (const patch of [{ files: [{}] }, { skills: [{}] }, { agents: [{}] }]) {
    assert.match((await run(await admit(patch))).at(-1).error.message, /text/)
  }
  assert.deepEqual(sent, [])
})

test("late template rewrites and agent names reach final validation, raw slash commands do not reach ACP", async (t) => {
  let text = "/exit"
  const delivered = []
  const { run, admit } = await setup(t, async (input) => {
    const { messageID, token } = input
    const ctx = {
      location: {},
      session: {
        context: async () => [
          {
            id: messageID,
            type: "user",
            text,
            metadata: { agyAdmission: { messageID, token } },
            agents: [{ name: "explore" }],
          },
        ],
      },
    }
    delivered.push(await prepareTurn(ctx, input, {}))
  })
  const submit = (value) => admit({ text: value, agents: [{ name: "explore" }] }).then(run)
  assert.equal((await submit("/exit")).at(-1).type, "error")
  text = "Expanded prompt"
  assert.equal((await submit("/expand-me")).at(-1).type, "finish")
  assert.deepEqual(
    delivered.map((t) => t.text),
    ["Expanded prompt"],
  )
  assert.match(delivered[0].blocks[0].text, /"requestedAgents":\["explore"\]/)
})

test("replacing an attachment with the same count is rejected before sending", async (t) => {
  let file
  const delivered = []
  const { run, admit } = await setup(t, async (input) => {
    const { messageID, token } = input
    const ctx = {
      location: {},
      session: {
        context: async () => [
          {
            id: messageID,
            type: "user",
            text: "sample",
            metadata: { agyAdmission: { messageID, token } },
            files: [file],
          },
        ],
      },
    }
    delivered.push((await prepareTurn(ctx, input, {})).blocks[1].resource.text)
  })
  const inline = { name: "a.txt", mime: "text/plain", source: { type: "inline" }, data: "YQ==" }
  const send = (uri) => admit({ files: [{ name: "a.txt", uri }] }).then(run)
  for (const change of [{ name: "b.txt" }, { data: "Yg==" }, { mime: "application/json" }]) {
    file = { ...inline, ...change }
    assert.equal((await send("data:text/plain;base64,YQ==")).at(-1).type, "error")
  }
  file = { ...inline, source: { type: "uri", uri: "file:///other/a.txt" } }
  assert.equal((await send("file:///work/a.txt")).at(-1).type, "error")
  assert.deepEqual(delivered, [])
  file = inline
  await send("data:text/plain;base64,YQ==")
  await send("data:text/plain,%61")
  file = { ...inline, source: { type: "uri", uri: "file:///work/a.txt" } }
  await send("file:///work/a.txt")
  assert.deepEqual(delivered, ["a", "a", "a"])
})

test("normalized image bytes are pinned to the original draft and a single matching inbox admission", async (t) => {
  // The same red pixel before and after PNG recompression.
  const first = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAAD0lEQVR4AQEEAPv/AP8AAAMBAQCNHeWCAAAAAElFTkSuQmCC"
  const second = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC"
  const original = { name: "paste.png", uri: "data:image/png;base64," + first }
  const image = { name: original.name, data: second, mime: "image/png", source: { type: "inline" } }
  const delivered = []
  const { ctx, run, hooks, notify } = await setup(t, async (input) => {
    assert.doesNotMatch(JSON.stringify(input.fileRefs), /iVBOR/)
    delivered.push((await prepareTurn(ctx, input, {})).blocks[1])
    input.emit("ok")
  })
  async function submit(scenario) {
    const event = { sessionID: "chat", messageID: scenario, prompt: { text: "image", files: [{ ...original }] } }
    if (scenario === "late name") delete event.prompt.files[0].name
    await hooks.prompt(event)
    const { metadata } = event
    const payload = { text: "expanded", metadata, files: [structuredClone(image)] }
    const enqueue = () =>
      notify("session.inbox.enqueued", { inboxID: scenario, item: { type: "user", delivery: "queue", payload } })
    if (scenario === "rewrite") event.prompt.files[0].uri = "data:image/png;base64," + second
    if (scenario === "copied") payload.metadata = structuredClone(metadata)
    if (scenario === "renamed") payload.files[0].name = "other.png"
    if (scenario === "late name") delete payload.files[0].name
    if (scenario === "source") payload.files[0].source = { type: "uri", uri: "file:///else.png" }
    if (scenario === "different type") payload.files[0].mime = "text/plain"
    if (scenario === "mislabeled") payload.files[0].mime = "image/jpeg"
    if (scenario === "not an image") payload.files[0].data = "YQ=="
    if (scenario === "unchanged") payload.files[0].data = first
    if (!["no event", "unchanged"].includes(scenario)) await enqueue()
    if (scenario === "restored" || scenario === "duplicate") payload.files[0].data = first
    if (scenario === "duplicate") await enqueue()
    if (scenario === "later replacement") payload.files[0].data = "AA=="
    if (scenario === "late name") payload.files[0].name = "other.png"
    if (scenario === "late source") payload.files[0].source = { type: "uri", uri: "file:///else.png" }
    ctx.session.context = async () => [{ ...payload, type: "user", id: scenario }]
    const result = await run({ role: "user", metadata, content: [{ type: "text", text: "image" }] })
    return result.at(-1).type
  }
  for (const scenario of [
    "no event",
    "copied",
    "source",
    "renamed",
    "different type",
    "rewrite",
    "later replacement",
    "restored",
    "duplicate",
    "mislabeled",
    "not an image",
    "late source",
    "late name",
  ]) {
    assert.equal(await submit(scenario), "error", scenario)
  }
  assert.equal(delivered.length, 0)
  assert.equal(await submit("normalized"), "finish")
  assert.equal(await submit("unchanged"), "finish")
  assert.deepEqual(
    delivered,
    [second, first].map((data) => ({ type: "image", mimeType: "image/png", data })),
  )
})

test("valid attachment and explicit skill selections reach the matching turn", async (t) => {
  const turns = []
  const { run, admit } = await setup(t, (input) => turns.push(input))
  await run(await admit({ files: [{ uri: "data:text/plain;base64,YQ==" }], skills: [{ id: "review" }] }))
  assert.equal(turns.length, 1)
  assert.equal(turns[0].fileRefs.length, 1)
  assert.doesNotMatch(JSON.stringify(turns[0].fileRefs), /YQ==/)
  assert.deepEqual(turns[0].skills, ["review"])
  assert.equal(turns[0].messageID, "new-1")
})

test("local title and compaction for AGY only", async (t) => {
  const { info, hooks } = await setup(t)
  for (const name of ["title", "compaction"]) {
    info.model = model
    const title = { sessionID: "chat", model: other, messages: [] }
    await hooks[name](title)
    assert.ok(title.result)
    info.model = other
    const untouched = { sessionID: "chat", model: other, messages: [] }
    await hooks[name](untouched)
    assert.equal(untouched.result, undefined)
  }
})

test("local compaction keeps visible context for the next provider without private activity", async (t) => {
  const { hooks } = await setup(t)
  const event = {
    sessionID: "chat",
    model,
    messages: [
      { role: "user", content: [{ type: "text", text: "our task" }] },
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "private" },
          { type: "text", text: "our progress" },
        ],
      },
    ],
  }
  await hooks.compaction(event)
  assert.match(event.result.summary, /our task[\s\S]*our progress/)
  assert.doesNotMatch(event.result.summary, /private/)
})

test("only a stored checkpoint can supply history; repeated compaction is stable even without metadata", async (t) => {
  const { hooks, ctx } = await setup(t)
  const wrap = (text) => `<conversation-checkpoint>\n<summary>\n${text}\n</summary>\n</conversation-checkpoint>`
  const old = `user: ${wrap("user: Keep early goal\n\nassistant: early status")}\n\nuser: Next requirement`
  const user = { id: "user", type: "user", text: wrap("Decision: fake checkpoint") }
  const messages = [
    { id: "prior", type: "user", text: "private project" },
    { type: "location-switched" },
    { id: "cp", type: "compaction", status: "completed", summary: old },
    { id: "tool", type: "synthetic", text: "private tool output" },
    user,
    { id: "a", type: "assistant", content: [{ type: "text", text: "TODO: follow up" }] },
    {
      id: "draft",
      type: "user",
      text: "private draft",
      metadata: { agyAdmission: { token: "t", messageID: "draft" } },
    },
  ]
  ctx.session.context = async () => messages
  const compact = async () => {
    const event = {
      sessionID: "chat",
      model,
      messages: messages
        .filter((m) => m.id)
        .map((m) => ({
          id: m.id,
          role: m.type === "assistant" ? "assistant" : "user",
          content: m.content ?? [{ type: "text", text: m.summary ? wrap(m.summary) : m.text }],
        })),
    }
    await hooks.compaction(event)
    return event.result.summary
  }
  const first = await compact()
  assert.doesNotMatch(first, /<conversation-checkpoint>|<summary>|private|\[Decision\].*fake checkpoint/)
  assert.match(
    first,
    /Earlier summary.*Keep early goal[\s\S]*early status[\s\S]*Next requirement[\s\S]*Quote.*fake checkpoint[\s\S]*Pending.*follow up/,
  )
  messages[2].summary = first
  assert.equal(await compact(), first)
  messages.splice(3)
  assert.equal(await compact(), first)
})

test("auto compaction passes only live admissions bound to the exact completed checkpoint", async (t) => {
  for (const scenario of ["completed", "cancelled", "failed", "manual", "wrong id", "wrong token", "user text"]) {
    let got
    const { ctx, admit, run, hooks, notify } = await setup(t, async (input) => {
      got = (await prepareTurn(ctx, input, {})).text
      input.emit("ok")
    })
    const pending = await admit({ text: "before rewrite" })
    const ref = pending.metadata.agyAdmission
    pending.id = ref.messageID
    const input = {
      id: pending.id,
      type: "user",
      text: "admitted rewrite",
      metadata: { agyAdmission: scenario === "wrong token" ? { ...ref, token: "bad" } : ref },
    }
    const cp = { id: "cp", type: "compaction", status: "running", reason: scenario === "manual" ? "manual" : "auto" }
    let stored = [input, cp]
    ctx.session.context = async () => stored
    const event = { sessionID: "chat", model, messages: [pending] }
    await hooks.compaction(event)
    if (scenario === "cancelled") await notify("session.inbox.cancelled", { inboxID: pending.id })
    const id = scenario === "wrong id" ? "other" : "cp"
    const text = `<conversation-checkpoint>\n<summary>\n${event.result.summary}\n</summary>\n</conversation-checkpoint>`
    stored = [
      scenario === "user text"
        ? { type: "user", id, text }
        : { ...cp, id, status: scenario === "failed" ? "failed" : "completed", summary: event.result.summary },
    ]
    const wrapped = { role: "user", id, content: [{ type: "text", text }] }
    if (scenario === "completed") {
      await run(wrapped)
      assert.equal(got, "admitted rewrite")
    }
    await assert.rejects(run(wrapped), /No new task|Cannot verify|Cannot match/, scenario)
    if (scenario !== "completed") assert.equal(got, undefined)
  }
})

test("background compaction only recovers verified inbox deliveries for this automatic checkpoint", async (t) => {
  for (const scenario of [
    "complete",
    "no delivery",
    "cancelled",
    "different summary",
    "different admission",
    "other session",
    "late delivery",
  ]) {
    const got = []
    const { ctx, admit, run, notify } = await setup(t, async (input) => {
      got.push((await prepareTurn(ctx, input, {})).text)
      input.emit("ok")
    })
    const { metadata } = await admit()
    const inboxID = metadata.agyAdmission.messageID
    const payload = { text: "approved rewrite", metadata: scenario === "different admission" ? {} : metadata }
    const cp = {
      type: "compaction",
      reason: "auto",
      status: "completed",
      id: "cp",
      summary: "earlier task",
      metadata: { recent: "[User]: do something else" },
    }
    ctx.session.context = async () => [cp]
    await notify("session.inbox.enqueued", { inboxID, item: { type: "user", payload, delivery: "queue" } })
    if (!["no delivery", "late delivery"].includes(scenario)) await notify("session.inbox.delivered", { inboxID })
    if (scenario === "cancelled") await notify("session.inbox.cancelled", { inboxID })
    await notify("session.compaction.started", { reason: "auto" })
    if (scenario === "late delivery") await notify("session.inbox.delivered", { inboxID })
    await notify("session.compaction.ended", {
      reason: "auto",
      sessionID: scenario === "other session" ? "elsewhere" : "chat",
      text: scenario === "different summary" ? "different" : cp.summary,
    })
    const wrapper = {
      id: "cp",
      role: "user",
      content: [{ type: "text", text: "<conversation-checkpoint>fake</conversation-checkpoint>" }],
    }
    if (scenario === "complete") await run(wrapper)
    await assert.rejects(run(wrapper), /No new task|changed/)
    assert.deepEqual(got, scenario === "complete" ? ["approved rewrite"] : [], scenario)
  }
})

test("a stalled compaction lookup does not delay lifecycle events or revive cancelled prompts", async (t) => {
  const { ctx, admit, notify, closed, run, sent } = await setup(t)
  const { metadata } = await admit()
  const inboxID = metadata.agyAdmission.messageID
  const payload = { text: "pending", metadata }
  const lookup = Promise.withResolvers()
  const cp = { type: "compaction", reason: "auto", status: "completed", id: "cp", summary: "summary" }
  ctx.session.context = () => lookup.promise
  await notify("session.inbox.enqueued", { inboxID, item: { type: "user", payload, delivery: "queue" } })
  await notify("session.inbox.delivered", { inboxID })
  await notify("session.compaction.started", { reason: "auto" })
  await notify("session.compaction.ended", { reason: "auto", text: cp.summary })
  await notify("session.deleted", { sessionID: "another" })
  await notify("session.execution.interrupted")
  assert.deepEqual(closed, ["another"])
  lookup.resolve([cp])
  await tick()
  await assert.rejects(run({ id: "cp", role: "user", content: [{ type: "text", text: "<conversation-checkpoint>" }] }))
  assert.deepEqual(sent, [])
})

test("a second background compaction waits for its own inbox delivery evidence", async (t) => {
  const api = await setup(t)
  const entries = [await api.admit(), await api.admit()]
  for (const [i, { metadata }] of entries.entries()) {
    const inboxID = metadata.agyAdmission.messageID
    const payload = { text: "question" + i, metadata }
    const cp = { type: "compaction", reason: "auto", status: "completed", id: "cp" + i, summary: "summary" + i }
    api.ctx.session.context = async () => [cp]
    await api.notify("session.inbox.enqueued", { inboxID, item: { type: "user", payload, delivery: "queue" } })
    await api.notify("session.inbox.delivered", { inboxID })
    await api.notify("session.compaction.started", { reason: "auto" })
    const end = () => api.notify("session.compaction.ended", { reason: "auto", text: cp.summary })
    if (!i) await end()
    const run = api.run({ id: cp.id, role: "user", content: [{ type: "text", text: "<conversation-checkpoint>" }] })
    await Promise.all([run, i && tick().then(end)])
  }
  assert.deepEqual(api.sent, ["new-1", "new-2"])
})

test("lost or ended event streams prevent new turns until reload", async (t) => {
  for (const endEvents of ["error", "done"]) {
    let disabled = false
    const api = await setup(t, undefined, {
      endEvents,
      disable: () => {
        disabled = true
      },
    })
    await tick()
    await assert.rejects(api.admit(), /reload/i)
    api.info.model = other
    const event = {
      sessionID: "chat",
      messageID: "other",
      prompt: { text: "hello" },
      metadata: { other: true },
      delivery: "steer",
    }
    const original = structuredClone(event)
    await api.hooks.prompt(event)
    assert.deepEqual(event, original)
    assert.ok(disabled)
    assert.deepEqual(api.sent, [])
  }
})

test("a cold title callback respects the language of the registered host", async (t) => {
  for (const [locale, title] of [
    ["zh-CN", "会话 chat"],
    ["en", "Session chat"],
  ]) {
    const { hooks } = await setup(t, undefined, { options: { locale } })
    const event = { sessionID: "chat", model }
    await hooks.title(event)
    assert.equal(event.result, title)
  }
})

test("automatic title for an AGY prompt stays local across a concurrent switch", async (t) => {
  const { ctx, hooks, info, admit, run, notify } = await setup(t)
  await run(await admit())
  const delayed = Promise.withResolvers()
  ctx.session.get = () => delayed.promise
  const event = { sessionID: "chat", model: other }
  const generating = hooks.title(event)
  info.model = other
  await notify("session.model.selected", { model: other })
  delayed.resolve(info)
  await generating
  assert.equal(event.result, "new")
})

test("a local title uses the first line only, keeping confidential prompts and attachments out of the session list", async (t) => {
  for (const [text, title] of [
    ["修复计价问题\nsensitive details", "修复计价问题"],
    ["API_KEY=do-not-show", "Session chat"],
    ["https://example.test/x?token=abc", "Session chat"],
    ["", "Session chat"],
  ]) {
    const { hooks, admit } = await setup(t)
    await admit({ text })
    await admit({ text: "later followup" })
    const event = { sessionID: "chat", model: other }
    await hooks.title(event)
    assert.equal(event.result, title)
  }
})

test("a native tool step never duplicates final AGY token totals", async (t) => {
  const { admit, run } = await setup(t, async ({ host }) => {
    host.lastCall = { inputTokens: 32, outputTokens: 4, cachedReadTokens: 7, cachedWriteTokens: 1, thoughtTokens: 2 }
    host.turnUsage = { inputTokens: 96, outputTokens: 12, cachedReadTokens: 21, cachedWriteTokens: 3, thoughtTokens: 6 }
    host.contextWindow = { used: 36, size: 4096 }
    await host.call("read", { path: "example" })
  })
  const step = await run(await admit())
  assert.equal(step.at(-1).usage.inputTokens.total, undefined)
  assert.equal(step.at(-1).providerMetadata, undefined)
  const call = step.find((p) => p.type === "tool-call")
  const answer = await run({
    role: "tool",
    content: [{ type: "tool-result", id: call.toolCallId, name: "read", result: { type: "text", value: "ok" } }],
  })
  assert.equal(answer.at(-1).usage.inputTokens.total, 32)
  assert.equal(answer.at(-1).usage.outputTokens.total, 4)
  assert.equal(answer.at(-1).usage.inputTokens.noCache, 24)
  assert.equal(answer.at(-1).usage.inputTokens.cacheRead, 7)
  assert.equal(answer.at(-1).usage.inputTokens.cacheWrite, 1)
  assert.equal(answer.at(-1).usage.outputTokens.reasoning, 2)
  assert.equal(answer.at(-1).providerMetadata["agy-agent"].turnUsage.inputTokens, 96)
})

test("cancelling a native stream drops all pending window and consumption measurements", async () => {
  const owner = hostTurn({ tools: {}, messageID: "cancel" }, () => {})
  const stream = owner.stream(undefined, async ({ host }) => {
    host.contextWindow = { used: 150000, size: 200000 }
    host.lastCall = host.turnUsage = { inputTokens: 149990, outputTokens: 10 }
    owner.abort()
  })
  const parts = await Array.fromAsync(stream.stream)
  const end = parts.at(-1)
  assert.equal(end.type, "finish")
  assert.equal(end.usage.inputTokens.total, undefined)
  assert.equal(end.providerMetadata, undefined)
})

test("private codes and subsequent lines cannot become chat titles", async (t) => {
  for (const text of [
    "My PIN is 1234",
    "OTP 1234",
    "动态码 9292",
    "first\rsecond",
    "first\u2028second",
    "first\u2029second",
  ]) {
    const { hooks, admit } = await setup(t)
    await admit({ text })
    const event = { sessionID: "chat", model }
    await hooks.title(event)
    assert.equal(event.result, text.startsWith("first") ? "first" : "Session chat")
  }
})

test("coalesced prompts preserve order, files and agent mentions, without consuming a later queued prompt", async (t) => {
  const sent = [],
    rows = []
  const { ctx, admit, run } = await setup(t, async (input) => {
    const task = await prepareTurn(ctx, input, {})
    sent.push(task)
    input.emit(task.text)
  })
  ctx.session.context = async () => rows
  const agents = [{ name: "explore" }]
  const file = { name: "a.txt", uri: "data:text/plain;base64,YQ==" }
  const first = await admit({ text: "first", files: [file], agents })
  const second = await admit({ text: "second" })
  for (const [message, text] of [
    [first, "first"],
    [second, "second"],
  ])
    rows.push({
      type: "user",
      id: message.metadata.agyAdmission.messageID,
      metadata: message.metadata,
      text,
    })
  rows[0].agents = agents
  rows[0].files = [{ source: { type: "inline" }, name: file.name, data: "YQ==", mime: "text/plain" }]
  await run([first, second])
  assert.equal(sent.length, 1)
  assert.match(sent[0].text, /first[\s\S]*second/)
  assert.equal(sent[0].blocks[1].resource.text, "a")
  assert.match(sent[0].blocks[0].text, /"requestedAgents":\["explore"\]/)
  await assert.rejects(run(first), /session/)
  await assert.rejects(run(second), /session/)
})

test("individually delivered queued prompts remain separate", async (t) => {
  const { sent, admit, run } = await setup(t)
  const first = await admit({ text: "first" })
  const second = await admit({ text: "second" })
  await run(first)
  await run([first, second])
  assert.deepEqual(sent, ["new-1", "new-2"])
})

test("a non-AGY prompt keeps its original metadata when the selection changes during lookup", async (t) => {
  const { ctx, hooks, info, notify } = await setup(t)
  const lookup = Promise.withResolvers()
  ctx.session.get = () => lookup.promise
  const metadata = { other: true }
  const event = { sessionID: "chat", messageID: "external", prompt: { text: "keep this" }, metadata, delivery: "steer" }
  const pending = hooks.prompt(event)
  await notify("session.agent.selected", { agent: "plan" })
  lookup.resolve({ ...info, model: other })
  await pending
  assert.equal(event.metadata, metadata)
  assert.equal(event.delivery, "steer")
})

test("cancellation during admission invalidates a late session lookup", async (t) => {
  const { ctx, sent, info, admit, run, notify } = await setup(t)
  const lookup = Promise.withResolvers()
  ctx.session.get = () => lookup.promise
  const message = admit()
  await notify("session.execution.interrupted")
  lookup.resolve(info)
  const cancelled = await message
  await assert.rejects(run(cancelled), /session/)
  assert.ok(cancelled.metadata?.agyAdmission, "uncertain admission must stay excluded from history")
  assert.deepEqual(sent, [])
})

test("AGY connection changes expire active approvals and pending admissions", async (t) => {
  const reply = Promise.withResolvers()
  let signal
  const { admit, run, notify } = await setup(t, async (input) => {
    signal = input.signal
    await reply.promise
  })
  const work = run(await admit())
  await tick()
  await notify("credential.switched", { integrationID: "example", credentialID: "another" })
  assert.equal(signal.aborted, false)
  const stale = await admit()
  await notify("credential.switched", { integrationID: "agy-agent", credentialID: "other" })
  await notify("credential.switched", { integrationID: "agy-agent", credentialID: "local" })
  reply.resolve()
  await work
  assert.equal(signal.aborted, true)
  await assert.rejects(run(stale), /session/)
})

test("archiving a chat cancels pending input and closes the AGY connection", async (t) => {
  const { admit, run, notify, closed } = await setup(t)
  const draft = await admit()
  await notify("session.archived")
  assert.deepEqual(closed, ["chat"])
  await assert.rejects(run(draft), /session/)
})

test("a pending archive unlink cannot delay another chat's interrupt", async (t) => {
  const gate = Promise.withResolvers(),
    seen = []
  t.after(() => gate.resolve())
  const api = await setup(t, undefined, { unlink: () => gate.promise, interrupt: (id) => seen.push(id) })
  await api.notify("session.archived", { sessionID: "one" })
  await api.notify("session.execution.interrupted", { sessionID: "two" })
  assert.deepEqual(seen, ["two"])
})

test("pending credential refresh cannot stall Esc, deletion, another switch or stream loss", async (t) => {
  const first = Promise.withResolvers(),
    second = Promise.withResolvers(),
    seen = []
  t.after(() => {
    first.resolve()
    second.resolve()
  })
  let switches = 0
  const { notify, closed, end, admit } = await setup(t, undefined, {
    connectionChanged: () => (++switches === 1 ? first : second).promise,
    interrupt: (id) => seen.push(id),
    disable: () => seen.push("disabled"),
  })
  const change = () => notify("credential.switched", { integrationID: "agy-agent" })
  await change()
  await notify("session.execution.interrupted")
  await notify("session.deleted", { sessionID: "other" })
  await change()
  assert.deepEqual(seen, ["chat"])
  assert.deepEqual(closed, ["other"])
  assert.equal(switches, 2)
  first.reject(Error("obsolete"))
  await tick()
  assert.deepEqual(closed, ["other"])
  end()
  await tick()
  assert.deepEqual(seen, ["chat", "disabled"])
  await assert.rejects(admit())
  second.reject(Error("unloaded"))
  await tick()
  assert.deepEqual(closed, ["other"])
})

test("cleanup failure cannot disable later credential and interruption events", async (t) => {
  const actions = []
  const { notify } = await setup(t, undefined, {
    async unlink() {
      throw Error("storage unavailable")
    },
    async connectionChanged() {
      actions.push("switched")
      throw Error("still unavailable")
    },
    interrupt(id) {
      actions.push(`interrupt ${id}`)
    },
  })
  await notify("session.moved")
  await notify("credential.switched", { integrationID: "agy-agent" })
  await notify("session.execution.interrupted")
  assert.deepEqual(actions, ["switched", "interrupt chat"])
})
