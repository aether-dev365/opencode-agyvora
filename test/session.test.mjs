import { test } from "node:test"
import assert from "node:assert/strict"
import { setImmediate as tick } from "node:timers/promises"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import { Rpc } from "../src/agents/agy/transport.mjs"
import { Session } from "../src/session/session.mjs"
import manifest from "../package.json" with { type: "json" }

const quota = `### Quota
- **Gemini Models**
  - Weekly Limit Remaining: 81% (resets 2027-01-05 09:41 CST)
  - Five Hour Limit Remaining: 93% (resets 2026-12-29 14:41 CST)
- **Claude and GPT models**
  - Weekly Limit Remaining: 98%
  - Five Hour Limit Remaining: 99%`
const option = (id, currentValue, values) => ({
  type: "select",
  id,
  currentValue,
  options: values.map((value) => ({ value, name: value.toUpperCase() })),
})
const defaults = [option("model", "gemini-one", ["gemini-one", "two"]), option("thought_level", "on", ["off", "on"])]

async function setup(t, changes = {}) {
  const sent = [],
    lines = [],
    notices = []
  const ui = {
    clear: () => lines.splice(0),
    message: (kind, text) => lines.push({ kind, text }),
    permission: async () => false,
    changed() {},
    lost: (error) => notices.push(error),
    ...changes,
  }
  const s = new Session("/work", ui)
  const server = {
    config: defaults,
    usage: quota,
    sent,
    lines,
    ui,
    s,
    notices,
    update(update, sessionId = "id1") {
      s.update({ sessionId, update })
    },
    async request(method, params, apply) {
      const result = await this.respond(method, params)
      apply?.(result)
      return result
    },
    async respond(method, params) {
      sent.push({ method, params })
      switch (method) {
        case "initialize":
          return {
            protocolVersion: 1,
            agentInfo: { name: "Antigravity ACP Server", version: "1.6.5" },
            agentCapabilities: { loadSession: true, sessionCapabilities: { list: {}, resume: {}, close: {} } },
            authMethods: [{ id: "oauth-personal" }],
          }
        case "session/new":
          return { sessionId: "id1", configOptions: server.config }
        case "session/close":
          return {}
        case "session/list":
          return {
            sessions: [
              { sessionId: "other", cwd: "/other" },
              { sessionId: "old", title: "prior", cwd: "/work" },
            ],
          }
        case "session/load":
          server.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "prior text" } }, "old")
          return { configOptions: server.config }
        case "session/set_config_option":
          return { configOptions: server.config }
        case "session/prompt": {
          if (params.prompt[0].text !== "/usage") return server.answer(params)
          server.update(
            { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "quota thought" } },
            params.sessionId,
          )
          server.update(
            { sessionUpdate: "agent_message_chunk", content: { type: "text", text: server.usage } },
            params.sessionId,
          )
          return { stopReason: "end_turn" }
        }
        default:
          throw new Error("unexpected method")
      }
    },
    answer() {
      return { stopReason: "end_turn" }
    },
    notify(method, params) {
      sent.push({ method, params })
    },
    close() {},
    prompts: () => sent.filter((x) => x.method === "session/prompt").map((x) => x.params.prompt[0].text),
  }
  await s.connect(server)
  t.after(() => s.close())
  await s.open()
  return server
}

test("session listing bounds fresh cursors and rows and releases the operation", async (t) => {
  const server = await setup(t)
  let pages = 0
  server.respond = async () => ({ sessions: [], nextCursor: "repeated" })
  await assert.rejects(server.s.list(), /pagination/i)
  server.respond = async () => ({ sessions: [], nextCursor: ++pages < 102 ? String(pages) : undefined })
  await assert.rejects(server.s.list(), /limit/)
  assert.equal(pages, 100)
  const row = { cwd: "/work", sessionId: "old" }
  server.respond = async () => ({ sessions: Array(10001).fill(row) })
  await assert.rejects(server.s.list(), /limit/)
  server.respond = async (_, p) => ({
    sessions: [{ ...row, sessionId: p.cursor ?? "first" }],
    nextCursor: p.cursor ? undefined : "second",
  })
  assert.deepEqual(
    (await server.s.list()).map((x) => x.sessionId),
    ["first", "second"],
  )
})

test("a failed prompt reports its reason before cancelling the pending host tool", async (t) => {
  const order = []
  const error = Error("synthetic failure")
  const server = await setup(t, {
    beginTask(signal) {
      signal.addEventListener("abort", () => order.push("abort"), { once: true })
      return (failure) => order.push(failure)
    },
  })
  server.request = async (method, params, apply, onError) => {
    onError()
    throw error
  }
  await assert.rejects(server.s.send("task"), /synthetic failure/)
  assert.deepEqual(order, [error, "abort"])
})

test("a prompt response closes streaming before the next update in the same read", async (t) => {
  const server = await setup(t)
  const emit = (text, sessionUpdate = "agent_message_chunk") =>
    server.update({ sessionUpdate, content: { type: "text", text } })
  server.request = async (method, params, apply) => {
    assert.equal(method, "session/prompt")
    emit("before")
    const result = { stopReason: "end_turn" }
    apply?.(result)
    emit("after")
    emit("late", "agent_thought_chunk")
    server.update({ sessionUpdate: "compaction_update", status: "completed", compactionId: "final" })
    return result
  }
  await server.s.send("task")
  assert.deepEqual(
    server.lines.map((x) => x.text),
    ["task", "before"],
  )
  assert.equal(server.s.compactions.length, 1)
})

test("ACP plans and valid window sizes are projected once without exposing private steps", async (t) => {
  const updates = [],
    limits = []
  const server = await setup(t, {
    contextSize: (size) => limits.push(size),
    message: (kind, text, info) => {
      if (info) updates.push([kind, info])
    },
  })
  server.answer = () => {
    for (const content of ["核对单价", "核对单价", "Read /outside/secret.txt", "读取/outside/report.md"]) {
      server.update({ sessionUpdate: "plan", entries: [{ status: "in_progress", content }] })
    }
    for (const size of [0, 1.2, -7, 2 ** 54, 1048576]) server.update({ sessionUpdate: "usage_update", used: 1, size })
    return { stopReason: "end_turn" }
  }
  await server.s.send("work")
  assert.deepEqual(limits, [1048576])
  assert.deepEqual(updates[0], ["plan", { completed: 0, total: 1, step: "核对单价", summary: "Plan 0/1 · 核对单价" }])
  assert.equal(updates.length, 3)
  assert.doesNotMatch(JSON.stringify(updates), /outside/)
  assert.deepEqual(updates.at(-1), ["summary", { contextWindow: { used: 1, size: 1048576 } }])
})

test("ACP v1 opts into compaction and retires stale usage only on a distinct same-session completion", async (t) => {
  const server = await setup(t)
  assert.deepEqual(server.sent[0].params.clientCapabilities.session?.compaction, {})
  const completed = {
    sessionUpdate: "compaction_update",
    compactionId: "one",
    status: "completed",
    summary: [{ type: "text", text: "PRIVATE summary" }],
  }
  server.answer = ({ prompt }) => {
    const send = server.update
    server.s.update(null)
    server.s.update({ sessionId: "id1", update: null })
    send({ sessionUpdate: "usage_update", used: 300, size: 1000 })
    send({ sessionUpdate: "usage_update", used: 5, size: 1000 })
    send(completed, "other")
    for (const status of ["in_progress", "failed", "cancelled", "unknown", null, undefined]) {
      send({ ...completed, status, compactionId: `partial-${status}` })
    }
    for (const compactionId of ["", " ", null, 123, undefined]) send({ ...completed, compactionId })
    send({
      sessionUpdate: "compaction_summary_chunk",
      compactionId: "one",
      content: { type: "text", text: "PRIVATE chunk" },
    })
    if (prompt[0].text !== "before") send(completed)
    return { stopReason: "end_turn" }
  }
  await server.s.send("before")
  await server.s.send("boundary")
  await server.s.send("duplicate")
  assert.deepEqual(
    server.lines.map((m) => m.text),
    ["before", "Context 5/1000", "boundary", "duplicate", "Context 5/1000"],
  )
  assert.doesNotMatch(JSON.stringify(server.lines), /PRIVATE/)
})

test("only the active task emits thoughts, separately from plans, answers and usage", async (t) => {
  const totals = []
  const server = await setup(t, { usage: (counts) => totals.push(counts) })
  const plan = {
    sessionUpdate: "plan",
    entries: [
      { status: "completed", content: "读取文件" },
      { status: "in_progress", content: "核对单价" },
    ],
  }
  server.update({ ...plan, entries: [{ status: "pending", content: "stale plan" }] })
  server.update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "old" } })
  await server.s.usage()
  server.answer = () => {
    server.update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "private" } })
    server.update(plan)
    server.update(plan)
    server.update({ sessionUpdate: "usage_update", used: 5, size: 1000 })
    server.update({ sessionUpdate: "usage_update", used: 30, size: 1000 })
    server.update({ sessionUpdate: "usage_update", used: 999, size: 1000 }, "other")
    return { stopReason: "end_turn", usage: { inputTokens: 24, outputTokens: 6, totalTokens: 30 } }
  }
  await server.s.send("work")
  assert.deepEqual(
    server.lines.filter((l) => l.kind === "thought"),
    [{ kind: "thought", text: "private" }],
  )
  const output = server.lines
    .filter((l) => l.kind !== "thought")
    .map((l) => l.text)
    .join("\n")
  assert.doesNotMatch(output, /private|999|stale plan/)
  assert.equal(output.match(/核对单价/g)?.length, 1)
  assert.match(output, /1\/2/)
  assert.match(output, /Context 30\/1000/)
  assert.deepEqual(totals, [{ inputTokens: 24, outputTokens: 6 }])
  server.answer = () => {
    server.update({ sessionUpdate: "usage_update", used: -2, size: 3 })
    return { stopReason: "end_turn", usage: { inputTokens: 24, outputTokens: -6 } }
  }
  await server.s.send("again")
  assert.equal(totals.length, 1)
  assert.equal(server.lines.filter((l) => l.text.includes("Context")).length, 1)
})

test("per-call token updates count once even with a final usage report", async (t) => {
  const totals = []
  const server = await setup(t, { usage: (counts) => totals.push(counts) })
  server.answer = ({ prompt }) => {
    for (const inputTokens of [7, 5])
      server.update({
        sessionUpdate: "token_usage",
        usage: { inputTokens, outputTokens: 3, totalTokens: inputTokens + 3 },
      })
    return {
      stopReason: "end_turn",
      usage: prompt[0].text === "both" ? { inputTokens: 12, outputTokens: 6 } : undefined,
    }
  }
  await server.s.send("calls")
  await server.s.send("both")
  assert.deepEqual(totals, Array(2).fill({ inputTokens: 12, outputTokens: 6 }))
})

test("ACP advertises token usage and separates the last active model call from the full turn", async (t) => {
  const totals = [],
    windows = [],
    limits = []
  const server = await setup(t, {
    usage: (value) => totals.push(value),
    contextUsage: (window, last) => windows.push([window, last]),
    contextSize: (n) => limits.push(n),
  })
  assert.deepEqual(server.sent[0].params.clientCapabilities.session.tokenUsage, {})
  const final = { inputTokens: 956000, cachedReadTokens: 896000, outputTokens: 1600 }
  server.answer = () => {
    server.update({ sessionUpdate: "usage_update", size: 1048576, used: 60800 })
    server.update({ sessionUpdate: "usage_update", size: 500, used: 900 })
    server.update({ sessionUpdate: "usage_update", model: "two", size: 200000, used: 199999 })
    server.update({ sessionUpdate: "token_usage", usage: { inputTokens: 1500, outputTokens: 600 } })
    server.update({
      sessionUpdate: "token_usage",
      model: "gemini-one",
      usage: {
        inputTokens: 4500,
        cachedReadTokens: 56000,
        outputTokens: 100,
        totalTokens: 60600,
        secret: "PRIVATE",
      },
    })
    server.update({ sessionUpdate: "token_usage", model: "two", usage: { inputTokens: 199999, outputTokens: 1 } })
    server.update({ sessionUpdate: "token_usage", usage: { inputTokens: 250000, outputTokens: 2 } }, "other")
    return { stopReason: "end_turn", usage: { ...final, raw: "PRIVATE" } }
  }
  await server.s.send("work")
  assert.deepEqual(limits, [1048576])
  assert.deepEqual(totals, [final])
  assert.deepEqual(windows, [
    [
      { used: 60800, size: 1048576 },
      { inputTokens: 60500, cachedReadTokens: 56000, outputTokens: 100 },
    ],
  ])
})

test("only fresh readings survive a peer compaction, malformed final call or a new turn", async (t) => {
  const windows = [],
    totals = []
  const server = await setup(t, {
    usage: (value) => totals.push(value),
    contextUsage: (window, last) => windows.push([window, last]),
  })
  const large = { inputTokens: 900000, outputTokens: 200000 }
  const small = { inputTokens: 50, outputTokens: 5 }
  const call = (usage) => server.update({ sessionUpdate: "token_usage", usage })
  server.answer = ({ prompt }) => {
    const text = prompt[0].text
    if (text !== "final only") call(large)
    if (text === "broken") call({ inputTokens: 2, outputTokens: -1 })
    if (text === "compact" || text === "refresh") {
      server.update({ sessionUpdate: "usage_update", size: 1000000, used: 959999 })
      server.update({ sessionUpdate: "compaction_update", status: "completed", compactionId: text })
      if (text === "refresh") call(small)
    }
    return { stopReason: text === "failed" ? "refusal" : "end_turn", usage: large }
  }
  for (const text of ["compact", "broken", "refresh", "final only"]) await server.s.send(text)
  await assert.rejects(server.s.send("failed"), /refusal/)
  assert.deepEqual(totals, Array(4).fill(large))
  assert.deepEqual(
    windows.filter(([window, last]) => window || last),
    [[undefined, small]],
  )
})

test("call-level cache and reasoning counts are subsets of totals", async (t) => {
  const totals = []
  const server = await setup(t, { usage: (counts) => totals.push(counts) })
  server.answer = ({ prompt }) => {
    for (const inputTokens of [7, 5])
      server.update({
        sessionUpdate: "token_usage",
        usage: { inputTokens, outputTokens: 3, cachedReadTokens: prompt[0].text === "bad" ? 7 : 3, thoughtTokens: 1 },
      })
    return { stopReason: "end_turn" }
  }
  await server.s.send("work")
  await server.s.send("bad")
  assert.deepEqual(totals, [{ inputTokens: 12, outputTokens: 6, cachedReadTokens: 6, thoughtTokens: 2 }])
})

test("AGY cache-exclusive input is normalized only when the reported total confirms it", async (t) => {
  const totals = []
  const server = await setup(t, { usage: (counts) => totals.push(counts) })
  const sample = {
    inputTokens: 2166,
    cachedReadTokens: 2508,
    cachedWriteTokens: 0,
    outputTokens: 157,
    thoughtTokens: 124,
    totalTokens: 4831,
  }
  for (const usage of [
    sample,
    { ...sample, inputTokens: 4674 },
    { ...sample, totalTokens: 4832 },
    { ...sample, totalTokens: undefined },
    { ...sample, cachedReadTokens: -1 },
    { ...sample, thoughtTokens: 158 },
    { ...sample, inputTokens: Number.MAX_SAFE_INTEGER, totalTokens: Number.MAX_SAFE_INTEGER + 2508 + 157 },
  ]) {
    server.answer = () => ({ stopReason: "end_turn", usage })
    await server.s.send("read")
  }
  const expected = {
    inputTokens: 4674,
    cachedReadTokens: 2508,
    cachedWriteTokens: 0,
    outputTokens: 157,
    thoughtTokens: 124,
  }
  assert.deepEqual(totals, [expected, expected])
})

test("cache reads and writes are counted once across mixed ACP call formats", async (t) => {
  const totals = []
  const server = await setup(t, { usage: (counts) => totals.push(counts) })
  server.answer = () => {
    for (const usage of [
      { inputTokens: 100, cachedReadTokens: 7, cachedWriteTokens: 3, outputTokens: 4, totalTokens: 114 },
      { inputTokens: 50, cachedReadTokens: 20, cachedWriteTokens: 1, outputTokens: 2, totalTokens: 52 },
    ])
      server.update({ sessionUpdate: "token_usage", usage })
    return { stopReason: "end_turn" }
  }
  await server.s.send("work")
  assert.deepEqual(totals, [{ inputTokens: 160, cachedReadTokens: 27, cachedWriteTokens: 4, outputTokens: 6 }])
})

test("a missing per-call breakdown stays unknown in the aggregate", async (t) => {
  const totals = []
  const server = await setup(t, { usage: (counts) => totals.push(counts) })
  server.answer = () => {
    server.update({
      sessionUpdate: "token_usage",
      usage: { inputTokens: 7, outputTokens: 3, cachedReadTokens: 3, thoughtTokens: 1 },
    })
    server.update({ sessionUpdate: "token_usage", usage: { inputTokens: 5, outputTokens: 3, cachedWriteTokens: 4 } })
    return { stopReason: "end_turn" }
  }
  await server.s.send("work")
  assert.deepEqual(totals, [{ inputTokens: 12, outputTokens: 6, partialCache: true }])
})

test("ACP file callbacks belong only to the live user turn, never quota, replay or cancellation", async (t) => {
  const server = await setup(t, { fs: async (method, params) => ({ content: params.path }) })
  assert.deepEqual(server.sent[0].params.clientCapabilities.fs, {
    readTextFile: true,
    writeTextFile: process.platform === "darwin",
  })
  assert.equal(server.sent[0].params.clientCapabilities.terminal, false)
  const read = (sessionId = "id1") => server.s.fs("fs/read_text_file", { sessionId, path: "example" })
  await assert.rejects(read(), { code: -32000 })
  const request = server.request.bind(server)
  server.request = async (method, params, apply) => {
    if (params.prompt?.[0].text === "/usage") await assert.rejects(read(), { code: -32000 })
    return request(method, params, apply)
  }
  server.answer = async () => {
    await assert.rejects(read("wrong"), { code: -32000 })
    assert.deepEqual(await read(), { content: "example" })
    server.s.cancel()
    await assert.rejects(read(), { code: -32000 })
    return { stopReason: "cancelled" }
  }
  await server.s.send("test")
  await assert.rejects(read(), { code: -32000 })
})

test("ACP EOF immediately revokes a pending file callback while retaining exit diagnostics", async (t) => {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() {} })
  const started = Promise.withResolvers(),
    finish = Promise.withResolvers()
  const order = []
  const session = new Session("/work", {
    beginTask(signal) {
      signal.addEventListener("abort", () => order.push("abort"), { once: true })
      return (failure) => order.push(failure?.message)
    },
    clear() {},
    changed() {},
    message() {},
    async fs(method, params, current, signal) {
      started.resolve({ current, signal })
      return finish.promise
    },
  })
  const transport = new Rpc(child)
  t.after(() => session.close())
  const prompted = Promise.withResolvers()
  child.stdin.on("data", (data) => {
    const { method, id } = JSON.parse(data)
    if (method === "session/prompt") return prompted.resolve()
    const result =
      method === "initialize"
        ? { protocolVersion: 1, agentInfo: { name: "Antigravity ACP Server", version: "1.6.5" } }
        : { sessionId: "live", configOptions: defaults }
    child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n")
  })
  await session.connect(transport)
  await session.open()
  const task = assert.rejects(session.send("write"), /exit code 17/)
  await prompted.promise
  const writing = session
    .fs("fs/write_text_file", { sessionId: "live", path: "example", content: "x" })
    .catch((e) => e.code)
  const { current, signal } = await started.promise
  child.stdout.emit("end")
  const liveOnEof = current() || !signal.aborted
  finish.resolve({})
  child.emit("exit", 17)
  await task
  assert.equal(order.length, 2)
  assert.match(order[0], /lost|disconnected|closed/i)
  assert.equal(order[1], "abort")
  assert.equal(liveOnEof, false)
  assert.equal(await writing, -32000)
})

test("Esc immediately rejects an in-flight file RPC even if the host never resolves its permission", async (t) => {
  const delayed = Promise.withResolvers(),
    started = Promise.withResolvers()
  const server = await setup(t, { fs: () => delayed.promise })
  const done = Promise.withResolvers()
  let response
  server.answer = async () => {
    server.s.fs("fs/write_text_file", { sessionId: "id1", path: "file", content: "later" }).then(
      () => {
        response = "sent"
      },
      (error) => {
        response = error.code
      },
    )
    started.resolve()
    return done.promise
  }
  const work = server.s.send("test")
  await started.promise
  server.s.cancel()
  await tick()
  const before = response
  delayed.resolve({})
  done.resolve({ stopReason: "cancelled" })
  await work
  assert.equal(before, -32000)
})

test("a fresh session grants no host tools and loads only the chosen local project history", async (t) => {
  const { s, sent, lines, prompts } = await setup(t)
  assert.deepEqual(sent[0].params.clientInfo, { name: manifest.name, version: manifest.version })
  assert.equal(sent[0].params.clientCapabilities.terminal, false)
  assert.deepEqual(sent[0].params.clientCapabilities.fs, { readTextFile: false, writeTextFile: false })
  assert.deepEqual(sent[1], { method: "session/new", params: { cwd: "/work", mcpServers: [] } })
  assert.deepEqual(
    (await s.list()).map((x) => x.sessionId),
    ["old"],
  )
  await assert.rejects(s.open("other"))
  await s.open("old")
  assert.equal(s.id, "old")
  assert.deepEqual(lines, [{ kind: "agy", text: "prior text" }])
  assert.deepEqual(prompts(), [])
  assert.deepEqual(sent.at(-1), { method: "session/load", params: { cwd: "/work", sessionId: "old", mcpServers: [] } })
})

test("picker accepts only ACP values, supports groups, and reflects server-confirmed changes", async (t) => {
  const server = await setup(t)
  const { s, sent } = server
  assert.deepEqual(
    s.options("thought_level").map((x) => x.value),
    ["off", "on"],
  )
  await assert.rejects(s.select("model", "not-listed"))
  await assert.rejects(s.select("thought_level", "off"), /confirm/)
  server.config = [
    { ...option("model", "two", []), options: [{ group: "g", name: "Group", options: defaults[0].options }] },
  ]
  await s.select("model", "two")
  assert.deepEqual(sent.at(-1).params, { sessionId: "id1", configId: "model", value: "two" })
  assert.equal(s.current("model")?.name, "TWO")
  assert.deepEqual(s.options("thought_level"), [])
  server.update({ sessionUpdate: "config_option_update", configOptions: defaults })
  assert.equal(s.current("model").value, "gemini-one")
  await assert.rejects(s.select("mode", "accept-edits"))
})

async function splitFramePeer(t) {
  let owner
  const server = await setup(t, {
    beginTask(signal) {
      owner = signal
      return () => {
        owner = undefined
      }
    },
    permission: async (_, options) => options[0],
  })
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() {} })
  const rpc = new Rpc(child, {
    owner: () => owner,
    update: (params) => server.s.update(params),
    permission: (params) => server.s.permission(params),
  })
  t.after(() => rpc.close())
  function start(frame) {
    const line = JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n"
    child.stdout.write(line.slice(0, 12))
    return () => child.stdout.write(line.slice(12))
  }
  const responses = []
  child.stdin.on("data", (data) => responses.push(JSON.parse(data)))
  return { server, start, responses }
}

for (const type of ["config_option_update", "compaction_update", "agent_message_chunk"]) {
  test(`a split ${type} crossing an idle-to-prompt boundary respects its scope`, async (t) => {
    const { server, start } = await splitFramePeer(t)
    const update = {
      sessionUpdate: type,
      configOptions: [...defaults, option("mode", "plan", ["plan", "default"])],
      status: "completed",
      compactionId: "checkpoint",
      content: { type: "text", text: "stale response" },
    }
    for (const sessionId of ["other", "id1"]) {
      const finish = start({ method: "session/update", params: { sessionId, update } })
      server.answer = () => {
        finish()
        return { stopReason: "end_turn" }
      }
      await server.s.send("next")
      const own = sessionId === "id1"
      assert.equal(server.s.mode, own && type === "config_option_update" ? "plan" : undefined)
      assert.equal(server.s.compactions.length, own && type === "compaction_update" ? 1 : 0)
      assert.doesNotMatch(JSON.stringify(server.lines), /stale response/)
    }
  })
}

// https://agentclientprotocol.com/protocol/v1/tool-calls#requesting-permission
test("ACP v1 permission replies contain a nested selected or cancelled outcome", async (t) => {
  const { server, start, responses } = await splitFramePeer(t)
  const request = {
    method: "session/request_permission",
    params: {
      sessionId: "id1",
      toolCall: { toolCallId: "read" },
      options: [{ kind: "allow_once", optionId: "allow-once" }],
    },
  }
  const stale = start({ ...request, id: 1 })
  server.answer = async () => {
    stale()
    start({ ...request, id: 2 })()
    await tick()
    return { stopReason: "end_turn" }
  }
  await server.s.send("active")
  server.answer = async () => {
    start({ ...request, id: 3 })()
    server.s.cancel()
    await tick()
    return { stopReason: "cancelled" }
  }
  assert.equal(await server.s.send("cancel"), false)
  assert.deepEqual(responses, [
    { jsonrpc: "2.0", id: 1, error: { code: -32000, message: "Inactive turn" } },
    { jsonrpc: "2.0", id: 2, result: { outcome: { outcome: "selected", optionId: "allow-once" } } },
    { jsonrpc: "2.0", id: 3, result: { outcome: { outcome: "cancelled" } } },
  ])
})

for (const during of ["session/new", "session/set_config_option"]) {
  test(`a newer configuration update in the same read wins after ${during}`, async (t) => {
    const session = new Session("/work", { clear() {}, changed() {} })
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() {} })
    const transport = new Rpc(child, { update: (data) => session.update(data) })
    t.after(() => session.close())
    child.stdin.on("data", (buf) => {
      const { method, id } = JSON.parse(buf)
      const result =
        method === "initialize"
          ? {
              protocolVersion: 1,
              agentInfo: { name: "Antigravity ACP Server", version: "1.6.5" },
              authMethods: [{ id: "oauth-personal" }],
              agentCapabilities: {},
            }
          : { sessionId: "a", configOptions: defaults }
      const frames = [{ id, result }]
      if (method === during)
        frames.push({
          method: "session/update",
          params: {
            sessionId: "a",
            update: {
              sessionUpdate: "config_option_update",
              configOptions: [option("model", "gemini-one", ["gemini-one"])],
            },
          },
        })
      child.stdout.write(frames.map((f) => JSON.stringify({ jsonrpc: "2.0", ...f }) + "\n").join(""))
    })
    await session.connect(transport)
    await session.open()
    if (during === "session/set_config_option") await session.select("model", "gemini-one")
    assert.deepEqual(session.options("thought_level"), [])
    assert.deepEqual(
      session.options("model").map((o) => o.value),
      ["gemini-one"],
    )
  })
}

test("the CLI handles billing; an explicit usage lookup never gates a prompt", async (t) => {
  const server = await setup(t)
  server.usage = "Enterprise · Use AI Credits: ON"
  await server.s.send("hello")
  assert.deepEqual(server.prompts(), ["hello"])
  assert.equal(await server.s.usage(), server.usage)
  await server.s.send("more")
  assert.deepEqual(server.prompts(), ["hello", "/usage", "more"])
})

test("append negotiated role instructions on new, load and fork without requiring a particular login method", async (t) => {
  const sent = []
  const session = new Session("/work", { clear() {}, changed() {}, instructions: "Review", message() {} })
  t.after(() => session.close())
  await session.connect({
    close() {},
    async request(method, params, apply) {
      if (method === "initialize")
        return {
          protocolVersion: 1,
          agentInfo: { name: "Antigravity ACP Server", version: "1.7.0" },
          authMethods: [{ id: "agent-platform" }],
          agentCapabilities: {
            loadSession: true,
            sessionCapabilities: { fork: {}, list: {} },
            _meta: { antigravity: { systemPrompt: { append: true } } },
          },
        }
      if (method === "session/list") return { sessions: [{ sessionId: "prior", cwd: "/work" }] }
      sent.push({ method, params })
      apply({ sessionId: method === "session/fork" ? "copy" : (params.sessionId ?? "new"), configOptions: defaults })
    },
  })
  await session.open()
  await session.list()
  await session.open("prior")
  await session.open("prior", { fork: true })
  assert.equal(session.id, "copy")
  assert.deepEqual(
    sent.map((x) => x.method),
    ["session/new", "session/load", "session/fork"],
  )
  for (const { params } of sent) assert.deepEqual(params._meta, { antigravity: { systemPrompt: { append: "Review" } } })
})

test("a peer without append receives the role as task context without overriding the base prompt", async (t) => {
  const server = await setup(t, { instructions: "Review only" })
  await server.s.send("hello")
  assert.equal(server.sent.find((x) => x.method === "session/new").params._meta, undefined)
  assert.match(server.sent.at(-1).params.prompt[1].text, /Review only/)
})

test("ACP identifies bridge-only events before discarding raw arguments", async (t) => {
  const tools = []
  const server = await setup(t, {
    message(kind, text, update) {
      if (kind === "tool") tools.push(update)
    },
  })
  server.answer = () => {
    const update = { sessionUpdate: "tool_call", toolCallId: "1", title: "MCP Tool read", kind: "execute" }
    server.update({
      ...update,
      rawInput: { ServerName: "opencode_host", ToolName: "read", Arguments: { path: "PRIVATE" } },
    })
    server.update({
      ...update,
      toolCallId: "2",
      kind: "read",
      title: "Read file",
      rawInput: { Path: "~/.gemini/antigravity-cli/mcp/opencode_host/read.json" },
    })
    server.update({ ...update, toolCallId: "3", rawInput: { ServerName: "elsewhere", ToolName: "read" } })
    return { stopReason: "end_turn" }
  }
  await server.s.send("check")
  assert.deepEqual(
    tools.map((t) => t.route),
    ["host", "schema", "external"],
  )
  assert.doesNotMatch(JSON.stringify(tools), /PRIVATE|rawInput|\.gemini/)
})

test("each user input stays in one AGY session without host history or duplicated turns", async (t) => {
  const server = await setup(t)
  const { s, sent, lines } = server
  server.answer = () => {
    const chunk = (text) => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } })
    server.update(chunk("wrong session"), "wrong")
    server.update({ sessionUpdate: "tool_call", toolCallId: "a", title: "Read sample.js", status: "in_progress" })
    server.update({ sessionUpdate: "tool_call_update", toolCallId: "a", status: "completed" })
    server.update(chunk("hello"))
    return { stopReason: "end_turn" }
  }
  await s.send("read sample")
  await s.send("continue")
  assert.deepEqual(
    sent.filter((x) => x.method === "session/prompt" && x.params.prompt[0].text !== "/usage").map((x) => x.params),
    ["read sample", "continue"].map((text) => ({ sessionId: "id1", prompt: [{ type: "text", text }] })),
  )
  assert.ok(lines.some((l) => l.kind === "tool" && l.text.includes("Read sample.js")))
  assert.equal(lines.filter((l) => l.text === "hello").length, 2)
  assert.ok(lines.every((l) => !l.text.includes("Weekly Limit")))
  assert.ok(lines.every((l) => !l.text.includes("wrong session")))
  server.config = [option("model", "claude-two", ["gemini-one", "claude-two"])]
  server.update({ sessionUpdate: "config_option_update", configOptions: server.config })
  await s.send("new selection")
  assert.deepEqual(server.prompts(), ["read sample", "continue", "new selection"])
})

test("official quota refusal is final and does not switch models or retry", async (t) => {
  const server = await setup(t)
  server.answer = () => {
    throw Object.assign(Error("resource exhausted"), { code: -32003 })
  }
  await assert.rejects(server.s.send("blocked"), { code: -32003 })
  assert.deepEqual(server.prompts(), ["blocked"])
  assert.equal(
    server.sent.some((x) => x.method === "session/set_config_option"),
    false,
  )
})

const permission = {
  sessionId: "id1",
  toolCall: { toolCallId: "1", title: "Edit main.js" },
  options: [
    { kind: "allow_always", optionId: "always" },
    { kind: "allow_once", optionId: "one" },
    { kind: "reject_once", optionId: "no" },
  ],
}

test("permissions require a live turn, serialize dialogs, and keep a single approval single-use", async (t) => {
  const answers = []
  const server = await setup(t, { permission: () => new Promise((r) => answers.push(r)) })
  const { s } = server
  assert.deepEqual(await s.permission(permission), { outcome: "cancelled" })
  server.answer = async () => {
    const first = s.permission(permission),
      second = s.permission(permission)
    await tick()
    assert.equal(answers.length, 1)
    answers.shift()(permission.options[1])
    assert.deepEqual(await first, { outcome: "selected", optionId: "one" })
    await tick()
    answers.shift()(undefined)
    assert.deepEqual(await second, { outcome: "selected", optionId: "no" })
    return { stopReason: "end_turn" }
  }
  await s.send("edit")
})

test("forward only exact, unambiguous permission choices from this request", async (t) => {
  const specific = { kind: "allow_always", optionId: "specific", name: "Allow this command" }
  const request = { ...permission, options: [...permission.options, specific] }
  let answer = specific
  const server = await setup(t, { permission: async () => answer })
  server.answer = async () => {
    const selected = await server.s.permission(request)
    assert.deepEqual(selected, { outcome: "selected", optionId: "specific" })
    answer = { ...specific }
    assert.notEqual((await server.s.permission(request)).optionId, "specific")
    answer = specific
    assert.notEqual((await server.s.permission(permission)).optionId, "specific")
    assert.equal(
      (await server.s.permission({ ...request, options: [...request.options, { ...specific, kind: "reject_once" }] }))
        .outcome,
      "cancelled",
    )
    return { stopReason: "end_turn" }
  }
  await server.s.send("edit")
})

test("an incomplete ACP response cannot be reported as a successful turn", async (t) => {
  const server = await setup(t)
  for (const stopReason of ["max_tokens", "refusal", "cancelled", undefined]) {
    server.answer = () => ({ stopReason })
    await assert.rejects(server.s.send("work"), /stopped|interrupted|cancelled/)
  }
  assert.deepEqual(server.prompts(), Array(4).fill("work"))
})

test("cancel while a permission dialog is open invalidates pending approvals and overlapping sends", async (t) => {
  const dialog = Promise.withResolvers()
  let signal
  const server = await setup(t, {
    permission: (_, __, stop) => {
      signal = stop
      return dialog.promise
    },
  })
  const { s, sent } = server
  server.answer = async () => {
    assert.deepEqual(await s.permission(permission), { outcome: "cancelled" })
    return { stopReason: "cancelled" }
  }
  const turn = s.send("edit")
  await tick()
  await assert.rejects(s.send("overlap"))
  s.cancel()
  assert.equal(signal?.aborted, true)
  dialog.resolve(permission.options[0])
  await turn
  assert.equal(sent.at(-1).method, "session/cancel")
  assert.deepEqual(server.prompts(), ["edit"])
})

test("graceful cancellation discards late answer chunks and never accepts a quota probe", async (t) => {
  const server = await setup(t)
  for (const stopReason of ["cancelled", "end_turn"]) {
    server.answer = () => {
      assert.equal(server.s.cancel(), true)
      server.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "stale after Esc" } })
      return { stopReason }
    }
    assert.equal(await server.s.send("work"), false)
  }
  assert.doesNotMatch(JSON.stringify(server.lines), /stale after Esc/)
  const probe = server.s.usage()
  assert.equal(server.s.cancel(), false)
  assert.equal(await probe, quota)
  assert.equal(server.sent.filter((c) => c.method === "session/cancel").length, 2)
})

test("closing before final validation cannot send the pending question", async (t) => {
  const dialog = Promise.withResolvers()
  const server = await setup(t, { beforeSend: () => dialog.promise })
  const turn = server.s.send("never")
  await tick()
  server.s.close()
  dialog.resolve(true)
  await assert.rejects(turn)
  assert.deepEqual(server.prompts(), [])
})

test("an unresponsive turn is disconnected on cancel deadline; Esc can also leave immediately", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const server = await setup(t)
  const gate = Promise.withResolvers()
  server.answer = () => gate.promise
  server.close = () => gate.reject(new Error("disconnected"))
  const pending = server.s.send("read")
  await tick()
  assert.equal(server.s.cancel(), true)
  assert.equal(server.s.cancel(), false)
  t.mock.timers.tick(4000)
  assert.equal(server.notices.length, 1)
  await assert.rejects(pending, /disconnected/)
  await assert.rejects(server.s.send("retry"))
  assert.deepEqual(server.prompts(), ["read"])
})

test("unsupported image input is rejected before usage or task delivery", async (t) => {
  const { s, prompts } = await setup(t)
  await assert.rejects(s.send("inspect", [{ type: "image", mimeType: "image/png", data: "YWJj" }]), /image/)
  assert.deepEqual(prompts(), [])
})

test("new AGY conversations do not inherit the previous MCP snapshot", async (t) => {
  const { s, sent, ui } = await setup(t)
  ui.mcpServers = async () => [{ name: "codegraph", command: "local", args: [], env: [] }]
  await s.open()
  assert.equal(sent.at(-1).params.mcpServers[0].name, "codegraph")
  ui.mcpServers = async () => []
  await s.open()
  assert.deepEqual(sent.at(-1).params.mcpServers, [])
})
