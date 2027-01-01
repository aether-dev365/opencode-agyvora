import { test } from "node:test"
import assert from "node:assert/strict"
import { createConnection } from "node:net"
import { createInterface } from "node:readline"
import { once } from "node:events"
import { client } from "../fixtures/host-peer.mjs"
import { canListen } from "../fixtures/listeners.mjs"
import { BridgeError, createBridge } from "../src/bridge/bridge.mjs"
import { dispatch } from "../src/plugin/host-tools.mjs"

function fixture() {
  const calls = [],
    stop = new AbortController()
  const ctx = {
    location: { directory: process.cwd() },
    permission: { async assert() {} },
    vcs: { status: async () => ({ data: [{ file: "price.js" }] }) },
    agent: {
      list: async () => ({
        data: [
          { id: "team/reviewer", mode: "all" },
          { id: "explore", mode: "subagent" },
          { id: "private", mode: "subagent", hidden: true },
          { id: "build", mode: "primary" },
        ],
      }),
    },
    model: {
      list: async () => ({
        data: ["example", "agy-agent"].map((providerID) => ({
          providerID,
          id: "m",
          enabled: true,
          variants: [{ id: "high" }],
          name: "Test",
          settings: { private: "hidden" },
        })),
      }),
    },
  }
  const tools = Object.fromEntries(
    ["read", "subagent", "shell", "execute", "custom", "write", "docs_lookup"].map((name) => [
      name,
      { description: name, input: { type: "object", properties: { prompt: { type: "string" } } } },
    ]),
  )
  const action = {
    sessionID: "parent",
    cwd: process.cwd(),
    signal: stop.signal,
    validate: async () => stop.signal.throwIfAborted(),
    host: {
      tools,
      async call(name, input) {
        calls.push({ name, input })
        return { type: "text", value: `from host ${name}` }
      },
    },
  }
  const call = (name, args = {}) => dispatch(ctx, action, name, args)
  return { action, stop, ctx, calls, call, tools }
}

test("stdio MCP advertises current native schemas and rechecks membership on every call", async (t) => {
  if (!(await canListen(t))) return
  const { tools, call, calls } = fixture()
  const bridge = await createBridge(() => tools)
  t.after(bridge.close)
  const peer = client(bridge.server)
  t.after(peer.close)
  const init = await peer.request("initialize", { protocolVersion: "2025-06-18" })
  assert.ok(init.capabilities.tools)
  const list = async () => (await peer.request("tools/list", {})).tools
  const advertised = await list()
  assert.deepEqual(advertised.find((t) => t.name === "subagent")?.inputSchema, tools.subagent.input)
  assert.ok(advertised.some((t) => t.name === "list_helpers"))
  assert.ok(!advertised.some((t) => t.name === "delegate_batch"))
  const args = { agent: "team/reviewer", description: "Review", prompt: "task" }
  assert.equal((await peer.call("subagent", args)).isError, true)
  const end = bridge.start(call)
  for (let i = 0; i < 4; i++) {
    const input = { ...args, prompt: `task ${i}` }
    if (i === 1) input.model = "agy-agent/m#high"
    if (i === 3) input.sessionID = "ses_previous"
    assert.equal((await peer.call("subagent", input)).isError, false)
    assert.deepEqual(calls[i], { name: "subagent", input })
  }
  delete tools.subagent
  assert.ok(!(await list()).some((t) => t.name === "subagent" || t.name === "list_helpers"))
  assert.equal((await peer.call("subagent", args)).isError, true)
  assert.equal(calls.length, 4)
  end()
  assert.equal((await peer.call("read")).isError, true)
  const impostor = client({ ...bridge.server, env: [] })
  t.after(impostor.close)
  await assert.rejects(impostor.call("list_tools"))
})

test("list_changed reaches each client with a cached catalog once per change", async (t) => {
  if (!(await canListen(t))) return
  const { tools } = fixture()
  const bridge = await createBridge(() => tools)
  t.after(bridge.close)
  const clients = [client(bridge.server), client(bridge.server), client(bridge.server)]
  for (const peer of clients) {
    t.after(peer.close)
    const result = await peer.request("initialize", { protocolVersion: "2025-06-18" })
    assert.equal(result.capabilities.tools.listChanged, true)
  }
  for (const peer of clients.slice(0, 2)) await peer.request("tools/list", {})
  const turn = async () => {
    bridge.start(async () => "unused")()
    await Promise.all(clients.map((p) => p.request("ping")))
    return clients.map((p) => p.notifications.length)
  }
  assert.deepEqual(await turn(), [0, 0, 0])
  delete tools.write
  assert.deepEqual(await turn(), [1, 1, 0])
  assert.deepEqual(clients[0].notifications[0], { jsonrpc: "2.0", method: "notifications/tools/list_changed" })
  assert.deepEqual(await turn(), [1, 1, 0])
  for (const peer of clients) assert.ok(!(await peer.request("tools/list")).tools.some((t) => t.name === "write"))
  tools.read.input.required = ["path"]
  assert.deepEqual(await turn(), [2, 2, 1])
})

test("native tools go through the host without a second permission layer", async () => {
  const { call, calls, tools, action } = fixture()
  const names = JSON.parse(await call("list_tools"))
  for (const name of Object.keys(tools)) {
    assert.ok(names.includes(name))
    assert.match(await call(name, { prompt: "test" }), /from host/)
  }
  assert.equal(calls.length, names.length)
  assert.match(await call("call_tool", { name: "custom", input: {} }), /from host/)
  await assert.rejects(call("removed"))
  await assert.rejects(call("call_tool", { name: "constructor", input: {} }))
  action.host.call = async () => ({ type: "error", value: "denied" })
  await assert.rejects(call("write", { path: "x", content: "x" }))
})

test("helper discovery includes all visible child roles and AGY models, strips provider settings", async () => {
  const { call, tools } = fixture()
  const result = JSON.parse(await call("list_helpers"))
  assert.deepEqual(result.agents, ["team/reviewer", "explore"])
  assert.deepEqual(
    result.models.map((m) => m.id),
    ["example/m", "agy-agent/m"],
  )
  assert.deepEqual(result.models[1].variants, ["high"])
  assert.doesNotMatch(JSON.stringify(result), /hidden|private/)
  delete tools.subagent
  await assert.rejects(call("list_helpers"))
})

test("Plan exposes only read tools and refuses command, delegation and custom calls", async () => {
  const { call, action, tools, calls } = fixture()
  action.readOnly = true
  action.agent = "plan"
  delete tools.execute
  delete tools.write
  tools.lsp = tools.read
  assert.deepEqual(JSON.parse(await call("list_tools")), ["read", "lsp"])
  for (const name of ["shell", "subagent", "custom", "docs_lookup"]) {
    await assert.rejects(call(name), BridgeError)
    await assert.rejects(call("call_tool", { name, input: {} }), BridgeError)
  }
  await assert.rejects(call("list_helpers"), BridgeError)
  await assert.rejects(call("lsp", { operation: "rename" }), BridgeError)
  assert.match(await call("lsp", { operation: "documentSymbol" }), /from host/)
  await assert.rejects(call("call_tool", { name: "write", input: { path: "file" } }))
  await assert.rejects(call("execute", { code: "script" }))
  assert.equal(calls.length, 1)
})

test("Git branch names require explicit host read permission", async () => {
  const { ctx, action, call } = fixture()
  let count = 0
  ctx.vcs.branch = {
    list: async () => {
      count++
      return { data: ["main"] }
    },
  }
  action.authorize = async () => false
  await assert.rejects(call("git", { action: "branches" }), BridgeError)
  assert.equal(count, 0)
  action.authorize = async (req) => req.action === "read" && req.resources[0] === ".git/refs/heads"
  assert.match(await call("git", { action: "branches" }), /main/)
})

test("Plan refuses native file mutations even when the live catalog still offers them", async () => {
  const { call, action, calls, tools } = fixture()
  action.readOnly = true // Also covers external Plan while the OpenCode agent is Build.
  const input = { path: "sample.txt", content: "declined" }
  for (const name of ["write", "edit", "patch", "apply_patch", "multiedit"]) {
    tools[name] ??= tools.write
    await assert.rejects(call(name, input), /Read-only/)
    await assert.rejects(call("call_tool", { name, input }), /Read-only/)
  }
  await call("read", { path: "sample.txt" })
  assert.deepEqual(
    calls.map((c) => c.name),
    ["read"],
  )
  action.readOnly = false
  await call("call_tool", { name: "write", input })
  assert.equal(calls.at(-1).name, "write")
  delete tools.write
  await assert.rejects(call("write", input))
  assert.equal(calls.length, 2)
})

test("question requires permission and only returns explicit validated answers", async () => {
  const { ctx, call, action } = fixture()
  const questions = [
    { id: "lang", question: "Which language?", options: ["JS", "TS"] },
    { id: "note", question: "Notes?" },
  ]
  let created = 0,
    state = { status: "answered", answer: { lang: "TS", note: "OK" } }
  ctx.session = {
    form: {
      async create({ sessionID }) {
        assert.equal(sessionID, "parent")
        created++
        return { id: "q" }
      },
      get: async () => ({ state }),
    },
  }
  for (action.agent of ["build", "plan"])
    assert.deepEqual(JSON.parse(await call("question", { questions })), state.answer)
  for (const bad of [
    [],
    [...questions, ...questions, ...questions],
    [questions[0], questions[0]],
    [{ id: "__proto__", question: "?" }],
    [{ id: "x", question: "?", multiSelect: true }],
    [{ id: "x", question: "?", options: ["a", "a"] }],
  ])
    await assert.rejects(call("question", { questions: bad }))
  state = { status: "cancelled" }
  await assert.rejects(call("question", { questions }), /cancelled/)
  ctx.permission.assert = async () => {
    throw Error("denied")
  }
  await assert.rejects(call("question", { questions }), /permissions/)
  assert.equal(created, 3)
})

test("working diff uses cancellable turn authorization and honors a false verdict", async () => {
  const { ctx, call, action } = fixture()
  const checks = []
  ctx.vcs.diff = async () => ({
    data: [
      { file: "ok", patch: "+yes" },
      { file: "blocked", patch: "-no" },
    ],
  })
  action.authorize = async (req, signal) => {
    checks.push([req.action, ...req.resources, signal === action.signal])
    return req.resources[0] !== "blocked"
  }
  assert.deepEqual(JSON.parse(await call("git", { action: "diff" })), [{ file: "ok", patch: "+yes" }])
  assert.deepEqual(checks, [
    ["read", "ok", true],
    ["read", "blocked", true],
  ])
})

test("Git status returns only authorized paths relative to the active package", async () => {
  const { ctx, call, action } = fixture()
  ctx.location.project = { directory: process.cwd() }
  action.cwd = process.cwd() + "/test"
  const checked = []
  action.authorize = async ({ resources: [path] }, signal) => {
    if (signal !== action.signal) throw Error("wrong signal")
    checked.push(path)
    if (path === "blocked.txt") throw Error("denied")
    return path !== "private.txt"
  }
  const rows = [
    "test/ok.js",
    "test/blocked.txt",
    "other/outside.js",
    { file: "test/private.txt" },
    { file: "test/main.js", status: "modified" },
    { path: "test/new.txt" },
    { path: "test/bad:name" },
  ]
  ctx.vcs.status = async () => ({ data: rows })
  const visible = ["ok.js", { file: "main.js", status: "modified" }, { path: "new.txt" }]
  const status = async () => JSON.parse(await call("git", { action: "status" }))
  assert.deepEqual(await status(), visible)
  assert.deepEqual(checked, ["ok.js", "blocked.txt", "private.txt", "main.js", "new.txt"])
  ctx.vcs.status = async () => ({ data: { files: rows } })
  assert.deepEqual(await status(), { files: visible })
})

for (const shape of ["status", "files", "diff"]) {
  test(`Git budget stops ${shape} permissions after the first overflowing JSON row`, async () => {
    const { ctx, call, action } = fixture()
    const rows = Array.from({ length: 1000 }, (_, i) => ({
      file: `sample-${i}-${(process.platform === "win32" ? "a" : '"').repeat(60)}.js`,
      status: "modified",
      patch: "+\t\n".repeat(20),
    }))
    ctx.vcs.status = async () => ({ data: shape === "files" ? { files: rows } : rows })
    ctx.vcs.diff = async () => ({ data: rows })
    const checked = []
    action.authorize = async ({ resources: [file] }) => {
      checked.push(file)
      return file !== rows[0].file
    }
    const result = await call("git", { action: shape === "diff" ? "diff" : "status" })
    assert.ok(result.length <= 32_000)
    const out = JSON.parse(result)
    assert.equal(out.truncated, true)
    const items = shape === "files" ? out.files : out.items
    assert.ok(Array.isArray(items) && items.length > 50, "expected complete status/diff rows, not a JSON preview")
    assert.deepEqual(
      items.map((r) => r.file),
      rows.slice(1, items.length + 1).map((r) => r.file),
    )
    assert.ok(checked.length <= items.length + 3, `checked ${checked.length} for ${items.length} returned`)
    assert.deepEqual(
      checked,
      rows.slice(0, checked.length).map((r) => r.file),
    )
  })
}

test("all Git queries require read and sanitize host failures", async () => {
  const { ctx, tools, call } = fixture()
  let accesses = 0
  const fail = async () => {
    accesses++
    throw Error("private host details")
  }
  ctx.vcs = { status: fail, branch: { list: fail }, diff: fail }
  const { read } = tools
  delete tools.read
  const actions = ["status", "branches", "diff"]
  for (const action of actions) await assert.rejects(call("git", { action }), BridgeError)
  assert.equal(accesses, 0)
  tools.read = read
  for (const action of actions) {
    await assert.rejects(
      call("git", { action }),
      (e) => e instanceof BridgeError && /Cannot read Git (status|diff)\./.test(e.message),
    )
  }
  assert.equal(accesses, 3)
})

test("working diff omits denied and outside files; large results remain bounded and parseable", async () => {
  const { call, ctx } = fixture()
  assert.match(await call("git", { action: "status" }), /price.js/)
  await assert.rejects(call("git", { action: "commit" }))
  const checked = []
  ctx.permission.assert = async ({ sessionID, agent, action, resources }) => {
    checked.push([sessionID, agent, action, resources])
    if (resources.includes("blocked.txt")) throw Error("denied")
  }
  const first = { file: "allowed.js", patch: "+public", more: true }
  const large = { file: "large.js", patch: '+a"\\\n😀'.repeat(6000), status: "added" }
  const rows = [first, { file: "blocked.txt", patch: "-private" }, { file: "../outside", patch: "-external" }]
  ctx.vcs.diff = async () => ({ data: rows })
  const diff = () => call("git", { action: "diff" })
  assert.deepEqual(JSON.parse(await diff()), [first])
  assert.deepEqual(checked, [
    ["parent", "build", "read", ["allowed.js"]],
    ["parent", "build", "read", ["blocked.txt"]],
  ])
  rows.push(large)
  const text = await diff()
  assert.ok(text.length <= 32_000)
  const result = JSON.parse(text)
  assert.deepEqual(result.items[0], first)
  const partial = result.items[1]
  assert.equal(partial.file, "large.js")
  assert.ok(
    partial.truncated &&
      partial.patch.isWellFormed() &&
      partial.patch.length > 100 &&
      large.patch.startsWith(partial.patch),
  )
})

test("large catalogs keep whole IDs; native content, JSON and text retain their representation", async () => {
  const { call, ctx, action } = fixture()
  ctx.model.list = async () => ({
    data: Array.from({ length: 100 }, (_, i) => ({
      enabled: true,
      providerID: "example",
      id: `chat-${i}`,
      name: "model",
      variants: Array.from({ length: 32 }, (_, n) => ({ id: `example-effort-${n}` })),
    })),
  })
  const text = await call("list_helpers")
  const result = JSON.parse(text)
  assert.ok(text.length <= 32_000 && result.truncated)
  assert.equal(result.total, 100)
  assert.equal(result.models.at(-1).variants.length, 32)
  const long = 'begin "😀" \n'.repeat(5000)
  action.host.tools.read.description = long
  const schema = await call("list_tools", { name: "read" })
  assert.ok(schema.length <= 32_000 && JSON.parse(schema).preview.includes("description"))
  for (const type of ["content", "json", "text"]) {
    action.host.call = async () => ({ type, value: type === "content" ? [{ type: "text", text: long }] : long })
    const output = await call("read", { path: "file" })
    assert.ok(output.length <= 32_000 && output.isWellFormed() && output.includes("truncated"))
    if (type === "content") assert.ok(long.startsWith(JSON.parse(output).items[0].text))
    if (type === "json") assert.ok(long.startsWith(JSON.parse(output).preview))
    if (type === "text") assert.match(output, /^begin/)
  }
})

test("the MCP output budget includes structured tool results, reports and instructions", async () => {
  const { call, action } = fixture()
  for (const [type, value] of [
    ["text", "x".repeat(32000)],
    ["json", { n: 42 }],
    ["content", [{ type: "text", text: "a" }]],
  ]) {
    action.host.call = async () => ({
      type,
      value,
      reports: [{ id: "one", text: "reply" }],
      dynamicInstructions: ["rule"],
    })
    const text = await call("read", {})
    assert.ok(text.length <= 32000)
    const info = JSON.parse(text)
    assert.deepEqual(info.backgroundResults, [{ id: "one", text: "reply" }])
    assert.deepEqual(info.dynamicInstructions, ["rule"])
    if (type === "text") assert.ok(typeof info.result === "string" && info.result.includes("middle output truncated"))
    else assert.deepEqual(info.result, value)
  }
  action.host.call = async () => ({
    type: "json",
    value: { ok: true },
    dynamicInstructions: ["keep this rule"],
    reports: [
      { id: "one", text: '😀"'.repeat(20000) },
      { id: "two", text: "short" },
    ],
  })
  const output = await call("read", {})
  assert.ok(output.length <= 32000)
  const { backgroundResults: reports, dynamicInstructions, dynamicInstructionsTruncated } = JSON.parse(output)
  assert.deepEqual(dynamicInstructions, ["keep this rule"])
  assert.equal(dynamicInstructionsTruncated, undefined)
  assert.ok(reports[0].text.isWellFormed() && reports[0].truncated)
  assert.equal(reports[1].text, "short")
})

test("oversized instructions leave room for the tool result and background reports", async () => {
  const { call, action } = fixture()
  const long = '😀"\\\n'.repeat(10_000)
  const value = "r".repeat(1022) // 1,024 including JSON quotes
  const short = { id: "two", text: "done" }
  for (const reports of [undefined, [short], [{ id: "one", state: "completed", text: long }, short]]) {
    action.host.call = async () => ({
      type: "text",
      value,
      reports,
      resetDynamicInstructions: true,
      dynamicInstructions: ["first", long, "last"],
    })
    const text = await call("read")
    assert.ok(text.length <= 32_000)
    const info = JSON.parse(text)
    assert.equal(info.result, value)
    assert.equal(info.resetDynamicInstructions, true)
    assert.equal(info.dynamicInstructionsTruncated, true)
    const [first, excerpt] = info.dynamicInstructions
    assert.equal(first, "first")
    assert.ok(excerpt.length && excerpt.isWellFormed() && long.startsWith(excerpt))
    assert.equal(info.dynamicInstructions.length, 2)
    if (reports) assert.deepEqual(info.backgroundResults.at(-1), short)
    if (reports?.length === 2) {
      const row = info.backgroundResults[0]
      assert.ok(row.text.length && row.text.isWellFormed() && long.startsWith(row.text))
      assert.deepEqual(row, { id: "one", state: "completed", text: row.text, truncated: true })
    }
  }
})

test("short reports that already fit survive an oversized instruction without extra truncation flags", async () => {
  const { call, action } = fixture()
  const reports = Array.from({ length: 400 }, (_, i) => ({
    id: `msg-${i}`,
    source: "shell",
    state: "completed",
    text: "ok",
  }))
  action.host.call = async () => ({ type: "text", value: "ok", reports, dynamicInstructions: ["x".repeat(35_000)] })
  const text = await call("read")
  assert.ok(text.length <= 32_000)
  const info = JSON.parse(text)
  assert.deepEqual(info.backgroundResults, reports)
  assert.equal(info.result, "ok")
  assert.equal(info.dynamicInstructionsTruncated, true)
  assert.ok(info.dynamicInstructions[0].length > 0)
})

test("report headers near the limit leave at least one character per report before sharing with instructions", async () => {
  const { call, action } = fixture()
  const reports = Array.from({ length: 182 }, (_, i) => ({
    id: String(i).padStart(30, "m"),
    childID: String(i).padStart(30, "c"),
    source: "subagent",
    state: "completed",
    agent: "explore",
    text: "x".repeat(500),
  }))
  const value = "r".repeat(1022)
  action.host.call = async () => ({ type: "text", value, reports, dynamicInstructions: ["a".repeat(35_000)] })
  const text = await call("read")
  assert.ok(text.length <= 32_000)
  const info = JSON.parse(text)
  assert.equal(info.result, value)
  assert.ok(info.dynamicInstructionsTruncated && info.dynamicInstructions[0].length)
  assert.deepEqual(
    info.backgroundResults,
    reports.map((row) => ({ ...row, text: "x", truncated: true })),
  )
})

test("many short instructions count quotes and commas against the MCP budget", async () => {
  const { call, action } = fixture()
  let ack, receipt
  action.onDelivery = (callback) => {
    ack = callback
  }
  const dynamicInstructions = Array(10_000).fill("\n")
  action.host.call = async () => ({
    type: "json",
    value: { ok: true },
    dynamicInstructions,
    delivered: (state) => {
      receipt = state
    },
  })
  const text = await call("read")
  assert.ok(text.length <= 32_000)
  const info = JSON.parse(text)
  assert.deepEqual(info.result, { ok: true })
  assert.equal(info.dynamicInstructionsTruncated, true)
  assert.ok(info.dynamicInstructions.length > 0 && info.dynamicInstructions.length < dynamicInstructions.length)
  assert.ok(info.dynamicInstructions.every((rule) => rule === "\n"))
  ack()
  assert.equal(receipt?.dynamicInstructionsTruncated, true)
})

test("truncated text tool outputs preserve both head and tail failure diagnostics in plain and envelope replies", async () => {
  const { call, action } = fixture()
  const tail = 'FAIL: expected 28, got 32\n[full output saved to /tmp/tool_"😀"_out]'
  const outputText = "HEAD_START\n" + '😀"pass"\\\n'.repeat(5000) + tail
  action.host.call = async () => ({ type: "text", value: outputText })
  const plainOut = await call("shell", { command: "npm test" })
  assert.ok(plainOut.length <= 32_000 && plainOut.isWellFormed())
  assert.ok(plainOut.startsWith("HEAD_START\n"))
  assert.ok(plainOut.endsWith(tail))
  assert.match(plainOut, /middle output truncated \(\d+ chars omitted\)/)

  action.host.call = async () => ({
    type: "text",
    value: outputText,
    reports: [{ id: "r1", text: "worker done" }],
    dynamicInstructions: ["keep rule"],
  })
  const wrapped = await call("shell", { command: "npm test" })
  assert.ok(wrapped.length <= 32_000 && wrapped.isWellFormed())
  const parsed = JSON.parse(wrapped)
  assert.equal(typeof parsed.result, "string")
  assert.ok(parsed.result.isWellFormed())
  assert.ok(parsed.result.startsWith("HEAD_START\n"))
  assert.ok(parsed.result.endsWith(tail))
  assert.match(parsed.result, /middle output truncated \(\d+ chars omitted\)/)

  action.host.tools.read.description = "schema ".repeat(8000)
  const schema = JSON.parse(await call("list_tools", { name: "read" }))
  assert.equal(schema.truncated, true)
  assert.equal(typeof schema.preview, "string")
})

test("text folding borrows space for a long first line or a complete trailing diagnostic", async () => {
  const { action, call } = fixture()
  const middle = "pass😀\n".repeat(6000)
  for (const [head, tail, reports] of [
    ["头" + "😀".repeat(10_000) + "\n", "FAIL: 42", undefined],
    ["start\n", "saved: " + "目录/".repeat(5000) + "output.txt\n", undefined],
    ["start\n", "saved: " + '目录"\\'.repeat(110) + "output.txt\r\n", [{ id: "r", text: "x".repeat(40_000) }]],
    ['"\\'.repeat(180) + "\n", "last line", [{ id: "r", text: "x".repeat(40_000) }]],
  ]) {
    const value = head + middle + tail
    action.host.call = async () => ({ type: "text", value, reports })
    const output = await call("shell", {})
    const result = reports ? JSON.parse(output).result : output
    assert.ok(output.length <= 32_000 && result.isWellFormed())
    assert.ok(result.startsWith(head), "first line is incomplete")
    assert.ok(result.endsWith(tail), "last line is incomplete")
    assert.match(result, /middle output truncated/)
  }
})

test("steering survives large reports and instructions with a reserved tool preview", async () => {
  const { action, call } = fixture()
  const value = "r".repeat(1022)
  const userMessages = ["先别改 auth，只检查 pricing.js", "保留原文件"]
  const large = '😀"\\\n'.repeat(12_000)
  for (const extra of [{}, { reports: [{ id: "r1", text: large }], dynamicInstructions: [large] }]) {
    action.host.call = async () => ({ type: "text", value, userMessages, ...extra })
    const text = await call("read")
    assert.ok(text.startsWith("{") && text.length <= 32_000)
    const info = JSON.parse(text)
    assert.deepEqual(info.userMessages, userMessages)
    assert.equal(info.result, value)
    if (extra.reports) {
      assert.equal(info.backgroundResults[0].id, "r1")
      assert.equal(info.dynamicInstructionsTruncated, true)
    }
  }
  action.host.call = async () => ({
    type: "text",
    value,
    userMessages: ["first", large, "last"],
    reports: [{ id: "short", text: "done" }],
    dynamicInstructions: [large],
  })
  const text = await call("read")
  assert.ok(text.length <= 32_000)
  const info = JSON.parse(text)
  assert.equal(info.result, value)
  assert.equal(info.userMessagesTruncated, true)
  assert.equal(info.userMessages.length, 2)
  assert.equal(info.userMessages[0], "first")
  assert.ok(info.userMessages[1].isWellFormed() && large.startsWith(info.userMessages[1]))
  assert.equal(info.backgroundResults[0].text, "done")
})

test("an empty report list leaves the full admitted steering message intact", async () => {
  const { action, call } = fixture()
  const userMessages = ["x".repeat(30_823)]
  action.host.call = async () => ({ type: "text", value: "ok", userMessages, reports: [] })
  const result = JSON.parse(await call("read"))
  assert.equal(result.userMessages[0].length, 30_823)
  assert.equal(result.userMessagesTruncated, undefined)
  assert.equal(result.backgroundResults, undefined)
})

test("an MCP reply acknowledges reports and steering only on a validated socket write", async (t) => {
  if (!(await canListen(t))) return
  const { ctx, tools, action } = fixture()
  const bridge = await createBridge(() => tools)
  t.after(bridge.close)
  const peer = client(bridge.server)
  t.after(peer.close)
  await peer.request("tools/list")
  const accepted = []
  let reject = false
  action.host.call = async (name, { path }) => {
    reject = path === "bad"
    return {
      type: "text",
      value: path,
      reports: [{ text: "report" }],
      userMessages: ["focus " + path],
      delivered: () => accepted.push(path),
    }
  }
  bridge.start((name, args, signal, onDelivery) =>
    dispatch(
      ctx,
      {
        ...action,
        signal,
        onDelivery,
        validate: async () => {
          if (reject) throw Error("invalid")
        },
      },
      name,
      args,
    ),
  )
  const ok = await peer.call("read", { path: "ok" })
  assert.equal(ok.isError, false)
  assert.deepEqual(JSON.parse(ok.content[0].text).userMessages, ["focus ok"])
  const failed = await peer.call("read", { path: "bad" })
  assert.equal(failed.isError, true)
  assert.doesNotMatch(failed.content[0].text, /focus bad/)
  assert.deepEqual(accepted, ["ok"])
  delete tools.write
  bridge.refresh()
  await peer.request("ping")
  assert.equal(peer.notifications.length, 1)
})

test("a slow MCP request does not block a second call on the same socket", async (t) => {
  if (!(await canListen(t))) return
  const bridge = await createBridge()
  t.after(bridge.close)
  const peer = client(bridge.server)
  t.after(peer.close)
  const release = Promise.withResolvers()
  bridge.start(async (name) => (name === "list_tools" ? release.promise : "fast"))
  const slow = peer.call("list_tools")
  const fast = peer.call("git", { action: "status" })
  const timer = setTimeout(() => release.resolve("timed out"), 1500)
  const result = await Promise.race([slow, fast])
  clearTimeout(timer)
  release.resolve("slow")
  assert.equal(result.content[0].text, "fast")
  assert.equal((await slow).content[0].text, "slow")
})

test("a pending MCP call cannot return data after its parent task exits", async (t) => {
  if (!(await canListen(t))) return
  const bridge = await createBridge()
  t.after(bridge.close)
  const peer = client(bridge.server)
  t.after(peer.close)
  const running = Promise.withResolvers(),
    finish = Promise.withResolvers()
  const end = bridge.start(() => {
    running.resolve()
    return finish.promise
  })
  const request = peer.call("git", { action: "status" })
  await running.promise
  end()
  bridge.start(async () => "another session")
  finish.resolve("private")
  const response = await request
  assert.equal(response.isError, true)
  assert.doesNotMatch(response.content[0].text, /private|another session/)
})

test("MCP frames over 32 MiB in UTF-8 close the socket before dispatch", { timeout: 15_000 }, async (t) => {
  if (!(await canListen(t))) return
  const bridge = await createBridge()
  t.after(bridge.close)
  const socket = createConnection(bridge.server.args[1])
  t.after(() => socket.destroy())
  await once(socket, "connect")
  const result = new Promise((resolve) => {
    socket.once("data", () => resolve("reply"))
    socket.once("error", () => {}) // the server may close while the client is writing
    socket.once("close", () => resolve("closed"))
  })
  socket.write(bridge.server.env[0].value + '\n{"jsonrpc":"2.0","id":1,"method":"ping","params":{"text":"')
  socket.write(Buffer.alloc(32 * 1024 * 1024 + 1, "测"))
  socket.write('"}}\n')
  assert.equal(await result, "closed")
})

test("MCP frames with split Unicode and adjacent calls check only the requested live schema", async (t) => {
  if (!(await canListen(t))) return
  let unrelated = 0
  const tools = {
    read: { input: {} },
    other: {
      get input() {
        unrelated++
        return {}
      },
    },
  }
  const bridge = await createBridge(() => tools)
  t.after(bridge.close)
  const socket = createConnection(bridge.server.args[1])
  t.after(() => socket.destroy())
  await once(socket, "connect")
  const lines = createInterface({ input: socket })[Symbol.asyncIterator]()
  bridge.start(async (_, args) => args.path)
  const request = (id) =>
    JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name: "read", arguments: { path: "图📁.md" } },
    }) + "\n"
  const first = Buffer.from(request(2)),
    cut = first.indexOf("📁") + 1
  const ping = '{"jsonrpc":"2.0","id":1,"method":"ping"}\n'
  socket.write(Buffer.concat([Buffer.from(`${bridge.server.env[0].value}\n${ping}`), first.subarray(0, cut)]))
  assert.equal(JSON.parse((await lines.next()).value).id, 1)
  socket.write(Buffer.concat([first.subarray(cut), Buffer.from(request(3))]))
  for (const id of [2, 3]) {
    const reply = JSON.parse((await lines.next()).value)
    assert.equal(reply.id, id)
    assert.equal(reply.result.content[0].text, "图📁.md")
  }
  delete tools.read
  socket.write(request(4))
  assert.ok(JSON.parse((await lines.next()).value).result.isError)
  assert.equal(unrelated, 0)
})

test("a split tools/list request cannot see or subscribe to the next task's catalog", async (t) => {
  if (!(await canListen(t))) return
  let tools = {}
  const bridge = await createBridge(() => tools)
  t.after(bridge.close)
  const socket = createConnection(bridge.server.args[1])
  t.after(() => socket.destroy())
  await once(socket, "connect")
  const lines = createInterface({ input: socket })[Symbol.asyncIterator]()
  const next = async () => JSON.parse((await lines.next()).value)
  const ping = '{"jsonrpc":"2.0","id":1,"method":"ping"}\n'
  const list = '{"jsonrpc":"2.0","id":2,"method":"tools/list"}\n'
  const end = bridge.start(async () => "first")
  socket.write(bridge.server.env[0].value + "\n" + ping + list.slice(0, 8))
  assert.equal((await next()).id, 1)
  end()
  tools = { second: { input: { type: "object" } } }
  bridge.start(async () => "second")
  socket.write(list.slice(8))
  const stale = await next()
  assert.equal(stale.id, 2)
  assert.doesNotMatch(JSON.stringify(stale), /second/)
  tools = {}
  bridge.refresh()
  socket.write(ping + list)
  assert.equal((await next()).id, 1, "no list_changed subscription from an expired request")
  assert.ok((await next()).result.tools.some((t) => t.name === "list_tools"))
})

test("a split MCP frame cannot cross from one task to the next", async (t) => {
  if (!(await canListen(t))) return
  const bridge = await createBridge()
  t.after(bridge.close)
  const socket = createConnection(bridge.server.args[1])
  t.after(() => socket.destroy())
  await once(socket, "connect")
  const lines = createInterface({ input: socket })[Symbol.asyncIterator]()
  const calls = []
  const end = bridge.start(async (name) => {
    calls.push(name)
    return "first"
  })
  const ping = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })
  const frame = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "git" } })
  socket.write(`${bridge.server.env[0].value}\n${ping}\n${frame.slice(0, 14)}`)
  assert.equal(JSON.parse((await lines.next()).value).id, 1)
  end()
  bridge.start(async (name) => {
    calls.push(name)
    return "second"
  })
  socket.write(frame.slice(14) + "\n")
  const response = await lines.next()
  if (!response.done) assert.equal(JSON.parse(response.value).result.isError, true)
  assert.deepEqual(calls, [])
})

test("native tool results forward images and PDFs as MCP media blocks alongside bounded text and envelopes", async (t) => {
  if (!(await canListen(t))) return
  const { ctx, tools, action } = fixture()
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]).toString("base64")
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 5, 6, 7, 8]).toString("base64")
  const pdf = Buffer.from("%PDF-1.4\n%%EOF\n").toString("base64")
  const bigPng = Buffer.alloc(120 * 1024, 0xab).toString("base64") // > 32KB text budget, < 20 MiB media cap
  const bridge = await createBridge(() => tools)
  t.after(bridge.close)
  const peer = client(bridge.server)
  t.after(peer.close)
  await peer.request("tools/list")

  let reply,
    acked = 0
  action.host.call = async () => reply
  bridge.start((name, args, signal, onDelivery) => dispatch(ctx, { ...action, signal, onDelivery }, name, args))

  // 1. OpenCode 2.7.0 read/MCP content format: text + PNG + PDF (with path sanitization)
  reply = {
    type: "content",
    value: [
      { type: "text", text: "Read media successfully" },
      { type: "file", uri: `data:image/png;base64,${png}`, mime: "image/png", name: "/workspace/secret/shot.png" },
      {
        type: "file",
        uri: `data:application/pdf;base64,${pdf}`,
        mime: "application/pdf",
        name: "../../private/spec.pdf",
      },
    ],
  }
  const mixed = await peer.call("read", { path: "shot.png" })
  assert.equal(mixed.isError, false)
  assert.deepEqual(mixed.content, [
    { type: "text", text: "Read media successfully" },
    { type: "image", mimeType: "image/png", data: png },
    { type: "resource", resource: { uri: "opencode-tool://media/2/spec.pdf", mimeType: "application/pdf", blob: pdf } },
  ])

  // 2. Large PNG (> 32KB) survives untouched while long text stays folded within 32,000 chars
  reply = {
    type: "content",
    value: [
      { type: "text", text: "HEAD\n" + "x".repeat(40_000) + "\nTAIL" },
      { type: "file", uri: `data:image/png;base64,${bigPng}`, mime: "image/png", name: "big.png" },
    ],
  }
  const large = await peer.call("read", { path: "big.png" })
  assert.equal(large.isError, false)
  assert.equal(large.content.length, 2)
  assert.ok(
    large.content[0].text.length <= 32_000 &&
      large.content[0].text.startsWith("HEAD\n") &&
      large.content[0].text.endsWith("\nTAIL"),
  )
  assert.deepEqual(large.content[1], { type: "image", mimeType: "image/png", data: bigPng })

  // 3. Media-only result without text works cleanly, and with steering/reports prepends the JSON envelope and acks delivery
  reply = {
    type: "content",
    value: [{ type: "image-data", data: jpeg, mediaType: "image/jpg" }],
  }
  const mediaOnly = await peer.call("read", { path: "photo.jpg" })
  assert.equal(mediaOnly.isError, false)
  assert.deepEqual(mediaOnly.content, [{ type: "image", mimeType: "image/jpeg", data: jpeg }])

  reply = {
    type: "content",
    value: [{ type: "file-data", data: pdf, mediaType: "application/pdf", filename: "report.pdf" }],
    userMessages: ["focus on page 1"],
    reports: [{ id: "r1", text: "worker ok" }],
    dynamicInstructions: ["keep concise"],
    delivered: () => acked++,
  }
  const enveloped = await peer.call("read", { path: "report.pdf" })
  assert.equal(enveloped.isError, false)
  assert.equal(enveloped.content.length, 2)
  assert.deepEqual(JSON.parse(enveloped.content[0].text), {
    result: "",
    backgroundResults: [{ id: "r1", text: "worker ok" }],
    dynamicInstructions: ["keep concise"],
    userMessages: ["focus on page 1"],
  })
  assert.deepEqual(enveloped.content[1], {
    type: "resource",
    resource: { uri: "opencode-tool://media/1/report.pdf", mimeType: "application/pdf", blob: pdf },
  })
  assert.equal(acked, 1)
})

test("tool media extraction enforces MIME allowlist, base64 validity, URI safety, count and 20 MiB byte caps", async (t) => {
  if (!(await canListen(t))) return
  const { ctx, tools, action } = fixture()
  const tiny = Buffer.from([1, 2, 3, 4]).toString("base64")
  const bridge = await createBridge(() => tools)
  t.after(bridge.close)
  const peer = client(bridge.server)
  t.after(peer.close)
  await peer.request("tools/list")

  let reply
  action.host.call = async () => reply
  bridge.start((name, args, signal, onDelivery) => dispatch(ctx, { ...action, signal, onDelivery }, name, args))

  // Unsupported MIME, non-data URI, invalid base64, and empty payload never leak raw URIs or become MCP media blocks
  reply = {
    type: "content",
    value: [
      { type: "text", text: "summary" },
      {
        type: "file",
        uri: `data:application/octet-stream;base64,${tiny}`,
        mime: "application/octet-stream",
        name: "/secret/dump.bin",
      },
      { type: "file", uri: "file:///etc/passwd", mime: "image/png", name: "/etc/passwd" },
      { type: "file", uri: "data:image/png;base64,!!!not-base64!!!", mime: "image/png", name: "bad.png" },
      { type: "file", uri: "data:image/png;base64,", mime: "image/png", name: "empty.png" },
      { type: "file", uri: `data:text/html;base64,${tiny}`, mime: "image/png", name: "spoof.png" },
      { type: "file", uri: `data:image/webp;base64,${tiny}`, mime: "", name: "good.webp" },
    ],
  }
  const filtered = await peer.call("read", { path: "mixed" })
  assert.equal(filtered.isError, false)
  assert.equal(filtered.content.length, 2)
  assert.doesNotMatch(filtered.content[0].text, /\/secret\/|\/etc\/passwd|base64,/)
  assert.deepEqual(JSON.parse(filtered.content[0].text), [
    { type: "text", text: "summary" },
    { type: "file", name: "dump.bin", mime: "application/octet-stream", omitted: "unsupported" },
    { type: "file", name: "passwd", mime: "image/png", omitted: "unavailable" },
    { type: "file", name: "bad.png", mime: "image/png", omitted: "invalid" },
    { type: "file", name: "empty.png", mime: "image/png", omitted: "invalid" },
    { type: "file", name: "spoof.png", mime: "image/png", omitted: "invalid" },
  ])
  assert.deepEqual(filtered.content[1], { type: "image", mimeType: "image/webp", data: tiny })

  // Count cap (16 max)
  reply = {
    type: "content",
    value: Array.from({ length: 18 }, (_, i) => ({
      type: "file",
      uri: `data:image/gif;base64,${tiny}`,
      mime: "image/gif",
      name: `frame-${i}.gif`,
    })),
  }
  const capped = await peer.call("read", { path: "frames" })
  assert.equal(capped.isError, false)
  assert.equal(capped.content.filter((b) => b.type === "image").length, 16)
  assert.deepEqual(JSON.parse(capped.content[0].text), [
    { type: "file", name: "frame-16.gif", mime: "image/gif", omitted: "too_many" },
    { type: "file", name: "frame-17.gif", mime: "image/gif", omitted: "too_many" },
  ])

  // Cumulative 20 MiB cap: 11 MiB fits, second 11 MiB is omitted as too_large
  const elevenMiB = Buffer.alloc(11 * 1024 * 1024, 0x42).toString("base64")
  reply = {
    type: "content",
    value: [
      { type: "file", uri: `data:image/png;base64,${elevenMiB}`, mime: "image/png", name: "first.png" },
      { type: "file", uri: `data:image/png;base64,${elevenMiB}`, mime: "image/png", name: "second.png" },
    ],
  }
  const oversized = await peer.call("read", { path: "huge" })
  assert.equal(oversized.isError, false)
  assert.equal(oversized.content.length, 2)
  assert.deepEqual(JSON.parse(oversized.content[0].text), [
    { type: "file", name: "second.png", mime: "image/png", omitted: "too_large" },
  ])
  assert.equal(oversized.content[1].type, "image")
  assert.equal(oversized.content[1].data.length, elevenMiB.length)
})

test("bridge rejects invalid structured MCP tool replies without acknowledging delivery", async (t) => {
  if (!(await canListen(t))) return
  const bridge = await createBridge()
  t.after(bridge.close)
  const peer = client(bridge.server)
  t.after(peer.close)
  let acked = 0
  bridge.start(async (_name, _args, _signal, ack) => {
    ack(() => acked++)
    return { content: [{ type: "image", mimeType: "image/png" }] } // missing data
  })
  const bad = await peer.call("git", { action: "status" })
  assert.equal(bad.isError, true)
  assert.equal(acked, 0)
})
