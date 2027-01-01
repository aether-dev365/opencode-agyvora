import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createTools } from "../src/bridge/tools.mjs"
import { client } from "../fixtures/host-peer.mjs"
import { canListen } from "../fixtures/listeners.mjs"
import { chatTitle, planInfo, safeToolInfo, toolDisplay, turnDisplay } from "../src/session/display.mjs"

test("activity and plan labels discard terminal formatting and preserve readable emoji and Chinese", () => {
  const title = "\x1b[32m查\u200b看\u202e\n  文件\t👩‍💻\u2069\ufffd"
  const visible = "查看 文件 👩‍💻"
  assert.equal(planInfo([{ content: title, status: "pending" }]).step, visible)
  assert.equal(safeToolInfo({ title, kind: "read" }, process.cwd()).title, visible)
  assert.ok(toolDisplay(title).includes("`" + visible + "`"))
  assert.equal(planInfo([{ content: "to\u200bken PRIVATE", status: "pending" }]).step, undefined)
  assert.equal(safeToolInfo({ title: "Read se\u200bcret", kind: "read" }, process.cwd()).title, "AGY read")
  assert.equal(
    safeToolInfo({ title: "Read", kind: "read", locations: [{ path: "a\u200bb" }] }, process.cwd()).path,
    undefined,
  )
})

test("a shortened label does not cut a combined emoji or leave a dangling joiner", () => {
  const title = "字".repeat(156) + "👩‍💻完成"
  const card = safeToolInfo({ title, kind: "read" }, process.cwd())
  assert.equal(card.title, "字".repeat(156) + "…")
  const step = planInfo([{ content: title.slice(20), status: "pending" }])
  assert.equal(step.step, "字".repeat(136) + "…")
})

test("long project names and code punctuation survive without exposing paths or credentials", () => {
  const path = "docs/superpowers/specs/2026-12-29-agy-claude-ux-design.md"
  const diff = { type: "diff", path, oldText: "before", newText: "after" }
  for (const title of ["Read src/runtime.mjs", "Edit `@lib/core/a[b].js`", `Edit "${path}"`]) {
    const tool = { kind: "edit", title, content: [diff] }
    assert.deepEqual(safeToolInfo(tool, process.cwd()), { kind: "edit", title, path })
    assert.match(toolDisplay(title, tool), /```diff[\s\S]*-before\n\+after/)
  }
  assert.equal(chatTitle("s", "2026-12-29-agy-claude-ux-design.md"), "2026-12-29-agy-claude-ux-design.md")
  for (const value of [
    ".env.production",
    "keys/id_ed25519",
    "id_rsa",
    "abc123DEF456".repeat(3),
    "0123456789abcdef".repeat(2),
    "sk-proj-1234567890abcdef",
    "ghp_1234567890abcde",
  ]) {
    const tool = { kind: "read", title: `Read ${value}`, locations: [{ path: value }] }
    assert.deepEqual(safeToolInfo(tool, process.cwd()), { kind: "read", title: "AGY read" }, value)
  }
  for (const s of [
    "/outside",
    "../outside",
    "src/../../outside",
    "~/outside",
    "https://outside",
    "file:///outside",
    "Bearer sk-proj-1234567890abcdef",
    "API_KEY=private",
  ]) {
    assert.equal(safeToolInfo({ kind: "read", title: `Read '${s}'` }, process.cwd()).title, "AGY read", s)
  }
  assert.equal(chatTitle("s", "token sk-1234567890abcdef1234"), "Session s")
  const preview = toolDisplay("Edit", {
    content: [{ ...diff, newText: "keep\nsk-proj-1234567890abcdef\n" + "x ".repeat(110) + "API_KEY=PRIVATE" }],
  })
  assert.match(preview, /\+keep/)
  assert.doesNotMatch(preview, /PRIVATE|sk-proj/)
})

test("filter only confirmed host wrappers and internal schema reads; retain failed calls, diffs and other servers", () => {
  const cards = []
  const view = turnDisplay(assert.fail, (info) => (status, detail) => cards.push({ ...info, status, detail }))
  const start = (toolCallId, route, more) =>
    view.tool("", { toolCallId, title: "MCP Tool read", kind: "execute", status: "in_progress", route, ...more })
  const finish = (toolCallId, status = "completed", content) => view.tool("", { toolCallId, status, content })
  start("schema", "schema", { kind: "read" })
  finish("schema")
  start("host", "host")
  finish("host")
  start("matched")
  view.hostTool("read")
  view.newStep()
  finish("matched")
  assert.equal(cards.length, 0)
  start("other", "external")
  view.hostTool("read")
  finish("other")
  start("unconfirmed")
  finish("unconfirmed")
  start("failed", "host")
  finish("failed", "failed")
  start("changed", "host")
  finish("changed", "completed", [{ type: "diff", path: "x.js", newText: "new" }])
  start("actual", undefined, { kind: "read", title: "Read source" })
  finish("actual")
  view.finish()
  assert.deepEqual(
    cards.map((c) => c.status),
    ["completed", "completed", "failed", "completed", "completed"],
  )
  assert.match(cards[3].detail, /\+new/)
  assert.equal(cards[4].title, "Read source")
})

test("parameterized titles retain safe tool names and relative project paths only", () => {
  const cwd = process.cwd()
  for (const [title, expected] of [
    ['MCP Tool read {"Path":"PRIVATE"}', "MCP Tool read"],
    ["MCP Tool glob pattern=PRIVATE", "MCP Tool glob"],
    ['MCP Tool grep(pattern: "PIN 123456")', "MCP Tool grep"],
    ["MCP Tool lookup: person@example.org", "MCP Tool lookup"],
    ["MCP Tool person@example.org", "AGY read"],
    ["MCP Tool : person@example.org", "AGY read"],
    [`Read ${cwd}/src/feature.js`, "Read src/feature.js"],
    ["Read /external/PRIVATE", "AGY read"],
    ["MCP Tool token=PRIVATE", "AGY read"],
    [`Read ${cwd}/.env`, "AGY read"],
  ])
    assert.equal(safeToolInfo({ title, kind: "read" }, cwd).title, expected)
})

test("a host call never hides a same-name external or ambiguous MCP activity", () => {
  const cards = []
  const view = turnDisplay(assert.fail, (info) => (status) => cards.push([info.title, status]))
  const begin = (toolCallId, route) => view.tool("", { toolCallId, title: "MCP Tool read", kind: "execute", route })
  const done = (toolCallId, route) => view.tool("", { toolCallId, status: "completed", route })
  begin("external")
  begin("ours", "host")
  view.hostTool("read")
  done("external", "external")
  done("ours")
  assert.equal(cards.length, 1)
  begin("unidentified")
  begin("known", "host")
  view.hostTool("read")
  done("known")
  done("unidentified")
  assert.equal(cards.length, 2)
  begin("a")
  begin("b")
  view.hostTool("read")
  done("a")
  done("b")
  assert.equal(cards.length, 4)
  begin("late")
  view.hostTool("read")
  done("late", "external")
  assert.equal(cards.length, 5)
  for (const [id, title] of [
    ["prefixed", "MCP Tool: opencode_host/read"],
    ["eager", "MCP Tool mcp_opencode_host_read"],
  ]) {
    view.tool("", { toolCallId: id, title, kind: "execute" })
    view.hostTool("read")
    view.tool("", { toolCallId: id, status: "completed" })
  }
  assert.equal(cards.length, 5)
  view.tool("", {
    toolCallId: "unmatched-eager",
    title: "MCP Tool mcp_opencode_host_grep",
    kind: "execute",
    status: "completed",
  })
  assert.equal(cards.length, 6)
})

test("an initially unnamed tool that resolves to a host relay never leaves a running placeholder", () => {
  const cards = []
  const view = turnDisplay(assert.fail, (info) => {
    const card = { info }
    cards.push(card)
    return (status) => {
      card.status = status
    }
  })
  view.tool("", { toolCallId: "pending", status: "pending" })
  view.tool("", {
    toolCallId: "pending",
    kind: "execute",
    route: "host",
    title: "MCP Tool read",
    status: "in_progress",
  })
  view.hostTool("read")
  view.newStep()
  view.tool("", { toolCallId: "pending", status: "completed" })
  view.tool("", { toolCallId: "second", status: "pending" })
  view.tool("", { toolCallId: "second", kind: "read", title: "Read main.js", status: "completed" })
  view.finish()
  assert.deepEqual(
    cards.map((c) => [c.info.title, c.status]),
    [["Read main.js", "completed"]],
  )
})

test("a failed unnamed command keeps its sanitized type and path when the last event lacks details", () => {
  const results = []
  const view = turnDisplay(assert.fail, (info) => (status) => results.push({ info, status }))
  view.tool("", {
    toolCallId: "late",
    kind: "execute",
    locations: [{ path: "src/main.js" }],
    rawInput: { command: "PRIVATE" },
    status: "in_progress",
  })
  view.tool("", { toolCallId: "late", status: "failed" })
  view.finish()
  assert.deepEqual(results, [
    { info: { kind: "tool", toolKind: "execute", title: "AGY execute", path: "src/main.js" }, status: "failed" },
  ])
})

test("tool completion and delayed cards start fresh Markdown blocks before a new fence", () => {
  for (const delayed of [false, true]) {
    const cards = []
    const view = turnDisplay(
      () => {},
      (info) => {
        cards.push(info.title)
        return () => {}
      },
    )
    if (delayed) {
      view.text("```sh\none\n")
      view.status("prior")
      view.text("```\n说明：")
    } else {
      view.text("说明：")
      view.tool("", { toolCallId: "a", kind: "execute", title: "MCP Tool search", status: "completed" })
    }
    assert.equal(cards.length, 1)
    view.text("```js\nx\n")
    view.status("inside")
    assert.equal(cards.length, 1)
    view.text("```\n")
    view.status("outside")
    assert.deepEqual(cards.slice(1), ["inside", "outside"])
  }
})

test("an explicit external route shows one running MCP card even when confirmed late", () => {
  for (const late of [false, true]) {
    const events = []
    const view = turnDisplay(
      () => {},
      (info) => {
        events.push(info.title)
        return (state) => events.push(state)
      },
    )
    const call = { toolCallId: "e", kind: "execute", title: "MCP Tool search", status: "in_progress" }
    if (late) view.tool("", call)
    view.tool("", { ...call, route: "external" })
    view.hostTool("search")
    assert.deepEqual(events, ["MCP Tool search"])
    view.tool("", { toolCallId: "e", status: "completed" })
    assert.deepEqual(events, ["MCP Tool search", "completed"])
  }
})

test("inline triple backticks release cards immediately, split code fences wait for closure", () => {
  const events = []
  const view = turnDisplay(
    (chunk) => events.push(chunk),
    (info) => () => events.push(info.kind),
  )
  const plan = { completed: 1, total: 2, step: "Check", summary: "Plan 1/2" }
  const inline = "```npm test``` 通过了。\n继续检查。\n"
  view.text(inline)
  view.plan(plan)
  assert.deepEqual(events, [inline, "plan"])
  view.text("``")
  view.text("`js\nconst x = 1")
  view.plan(plan)
  assert.equal(events.at(-1), "`js\nconst x = 1")
  view.finish()
  assert.deepEqual(events, [inline, "plan", "``", "`js\nconst x = 1", "plan"])
})

test("a backtick beyond the retained line prefix releases live cards across chunks", () => {
  const cards = [],
    chunks = []
  const view = turnDisplay(
    (chunk) => chunks.push(chunk),
    (info) => () => cards.push(info.kind),
  )
  const opening = "```" + "x".repeat(600)
  view.text(opening)
  view.plan({ summary: "1/2" })
  assert.deepEqual(cards, [])
  view.text("``` done")
  assert.deepEqual(cards, ["plan"])
  view.text("\n")
  view.plan({ summary: "2/2" })
  assert.deepEqual(cards, ["plan", "plan"])
  view.finish()
  assert.equal(chunks.join(""), opening + "``` done\n")
})

test("tool titles never end with half of a surrogate pair", () => {
  const title = toolDisplay("a".repeat(299) + "😀 and more")
  assert.ok(title.isWellFormed())
  assert.doesNotMatch(title, /and more/)
})

test("plans wait for a closed fence; only plain clients need a visible usage summary", () => {
  const plan = { completed: 1, total: 3, step: "核对单价", summary: "Plan 1/3 · 核对单价" }
  const context = "Context 345/1048576",
    label = `${context} · Input 10 · Output 5 tokens`
  const cards = [],
    chunks = []
  const view = turnDisplay(
    (chunk) => chunks.push(chunk),
    (info) => {
      cards.push(info.kind)
      return (status) => cards.push(status)
    },
  )
  view.text("```js\nlet x = ")
  view.plan(plan)
  view.summary(label, { context })
  assert.deepEqual(cards, [])
  view.text("1\n```\n")
  assert.deepEqual(cards, ["plan", "completed"])
  view.summary("Input 7 · Output 1 tokens", {})
  view.finish()
  assert.equal(chunks.join(""), "```js\nlet x = 1\n```\n")
  assert.equal(cards.length, 2)
  const fallback = turnDisplay((chunk) => chunks.push(chunk))
  fallback.plan(plan)
  fallback.summary(label, { context })
  fallback.finish()
  assert.match(chunks.join(""), /Plan 1\/3 · 核对单价[\s\S]*Context 345\/1048576 · Input 10 · Output 5 tokens/)
})

test("dated mixed-case filenames retain diffs but environment variants and adjacent absolute paths stay hidden", () => {
  for (const path of ["db/2026_12_29_add_userProfile_migration.sql", "docs/2026-12-29-AGY-Claude-parity-design.md"]) {
    const tool = { title: `Edit ${path}`, kind: "edit", content: [{ type: "diff", path, newText: "visible" }] }
    assert.deepEqual(safeToolInfo(tool, process.cwd()), { kind: "edit", title: `Edit ${path}`, path })
    assert.match(toolDisplay("edit", tool), /\+visible/)
    assert.equal(chatTitle("s", path.split("/").at(-1)), path.split("/").at(-1))
  }
  for (const path of [".env_local", ".envrc", "config/.env_local", "/outside/report.md"]) {
    const tool = {
      title: `读取${path}`,
      kind: "read",
      locations: [{ path }],
      content: [{ type: "diff", path, newText: "private" }],
    }
    assert.deepEqual(safeToolInfo(tool, process.cwd()), { kind: "read", title: "AGY read" })
    assert.doesNotMatch(toolDisplay("read", tool), /private/)
  }
})

test("status notices stay in removable native records", () => {
  const cards = []
  const view = turnDisplay(assert.fail, (info) => (status) => cards.push([info.title, status]))
  view.status("AGY 仍保留此前对话。")
  view.finish()
  assert.deepEqual(cards, [["AGY 仍保留此前对话。", "completed"]])
})

test("tool activity renders a bounded diff and leaves surrounding markdown intact", () => {
  const diff = { type: "diff", path: "pricing.js", oldText: "line 1\nold\nsame\n", newText: "line 1\nnew\nsame\n" }
  const output = toolDisplay("Edit `src` · completed", { content: [diff] })
  assert.match(output, /pricing\.js/)
  assert.match(output, /```diff[\s\S]*-old\n\+new[\s\S]*```\n\n$/)
  assert.doesNotMatch(output, /-same/)
  assert.ok(toolDisplay("big", { content: [{ ...diff, newText: "x".repeat(80_000) }] }).length < 9000)
  assert.doesNotMatch(toolDisplay("test\x1b[2J", {}), /\x1b/)
})

test("skill and CodeGraph MCP calls require the live host catalog on each turn", async (t) => {
  if (!(await canListen(t))) return
  const input = { type: "object" }
  let active = { skill: { input }, codegraph_codegraph_explore: { input } }
  const tools = await createTools(
    {
      skill: { list: async () => ({ data: [{ id: "review", content: "private stale snapshot" }] }) },
      tool: { list: async () => [] },
    },
    () => active,
  )
  t.after(tools.close)
  const [server] = await tools.refresh()
  assert.deepEqual(
    tools.servers.map((s) => s.name),
    ["opencode_host"],
  )
  const mcp = client(server)
  t.after(mcp.close)
  const names = async () => (await mcp.request("tools/list")).tools.map((t) => t.name)
  for (const name of Object.keys(active)) assert.ok((await names()).includes(name))
  const end = tools.bridge.start(async (name) => "native:" + name)
  assert.equal((await mcp.call("skill", { id: "review" })).content[0].text, "native:skill")
  end()
  active = {}
  tools.bridge.start(async () => "wrong")
  for (const name of ["skill", "codegraph_codegraph_explore"]) {
    assert.ok(!(await names()).includes(name))
    assert.equal((await mcp.call(name, {})).isError, true)
  }
})

test("deduplicate tool updates, enforce a turn budget and preserve split markdown fences", () => {
  const chunks = []
  const view = turnDisplay((chunk) => chunks.push(chunk))
  view.text("``")
  view.text("`js\nlet a =")
  const diff = { type: "diff", path: "price.js", oldText: "old", newText: "updated" }
  for (let i = 0; i < 20; i++) view.tool("Edit · completed", { content: [diff] })
  view.text(" 42\n```\nAfter code")
  for (let i = 0; i < 20; i++)
    view.tool("Edit · completed", { content: [{ ...diff, newText: `${i}${"x".repeat(6050)}` }] })
  view.finish()
  const result = chunks.join("")
  assert.ok(result.startsWith("```js\nlet a = 42\n```\nAfter code"))
  assert.equal(result.match(/\+updated/g)?.length, 1)
  assert.ok(result.length < 16_500)
  assert.match(result, /omitted/)
})

test("the final summary follows deferred tool output and appears only once", () => {
  const chunks = []
  const view = turnDisplay((text) => chunks.push(text))
  view.text("~~~js\nconst value =")
  view.tool("edit", {
    toolCallId: "a",
    status: "completed",
    content: [{ type: "diff", path: "a.txt", oldText: "", newText: "content" }],
  })
  view.text(" 42\n~~~\n")
  view.summary("Context 30/1000")
  view.finish()
  view.finish()
  const output = chunks.join("")
  assert.match(output, /^~~~js\nconst value = 42\n~~~\n[\s\S]*\+content[\s\S]*Context 30\/1000/)
  assert.equal(output.match(/Context/g)?.length, 1)
})

test("the omitted-preview notice also fits the preview budget", () => {
  const chunks = []
  const view = turnDisplay((text) => chunks.push(text))
  for (const [i, length] of [5900, 5900, 4037, 1000].entries()) {
    view.tool("edit", {
      toolCallId: String(i),
      status: "completed",
      content: [{ type: "diff", path: "x", oldText: "", newText: "x".repeat(length) }],
    })
  }
  view.finish()
  const output = chunks.join("")
  assert.ok(output.length <= 16_000, String(output.length))
  assert.equal(output.match(/omitted/g)?.length, 1)
})

test("distant edits do not show unchanged lines as deletions", () => {
  const same = "unchanged\n".repeat(110)
  const content = [{ type: "diff", path: "test", oldText: "a\n" + same + "b", newText: "c\n" + same + "d" }]
  const result = toolDisplay("Edit", { content })
  assert.match(result, /-a\n\+c[\s\S]*-b\n\+d/)
  assert.doesNotMatch(result, /-unchanged/)
})

test("batch AGY tool activity into a single count, preserving failure and diff without command text", () => {
  const chunks = []
  const view = turnDisplay((text) => chunks.push(text))
  for (let i = 0; i < 12; i++) {
    for (const status of ["in_progress", "completed", "completed"]) {
      view.tool("shell private arguments · " + status, { toolCallId: String(i), status })
    }
  }
  view.tool("shell private arguments · failed", { toolCallId: "err", status: "failed" })
  view.tool("edit · completed", {
    toolCallId: "change",
    status: "completed",
    content: [{ type: "diff", path: "x", oldText: "old", newText: "new" }],
  })
  view.text("Answer")
  view.finish()
  const output = chunks.join("")
  assert.doesNotMatch(output, /private arguments|in_progress/)
  assert.match(output, /Completed tool calls: 12/)
  assert.match(output, /failed/)
  assert.match(output, /\+new/)
  assert.ok(output.length < 300)
})

test("malformed tool events do not fall back to showing an untrusted command", () => {
  const chunks = []
  const view = turnDisplay((chunk) => chunks.push(chunk))
  for (const toolCallId of ["", " ", undefined]) {
    view.tool("shell sensitive raw input", { toolCallId, status: "completed" })
  }
  view.finish()
  assert.doesNotMatch(chunks.join(""), /sensitive/)
})

test("live tools start immediately, keep an early diff and close once per id in completion order", () => {
  const records = []
  const view = turnDisplay(assert.fail, (info) => {
    const item = { info, results: [] }
    records.push(item)
    return (status, detail) => item.results.push({ status, detail })
  })
  view.tool("", {
    toolCallId: "one",
    status: "in_progress",
    kind: "edit",
    title: "Edit\nfile",
    locations: [{ path: join(process.cwd(), "src/a.js") }],
    rawInput: { secret: "RAW_COMMAND" },
  })
  assert.deepEqual(records, [
    { info: { kind: "tool", toolKind: "edit", title: "Edit file", path: "src/a.js" }, results: [] },
  ])
  view.tool("", {
    toolCallId: "one",
    status: "in_progress",
    content: [{ type: "diff", path: "src/a.js", oldText: "before", newText: "after" }],
  })
  view.tool("", { toolCallId: "two", status: "failed", title: "token=PRIVATE", kind: "unknown" })
  assert.equal(records[1].results[0].status, "failed")
  assert.equal(records[1].info.toolKind, "other")
  assert.equal(records[0].results.length, 0)
  for (const status of ["completed", "failed"]) view.tool("", { toolCallId: "one", status })
  view.finish()
  assert.equal(records[0].results.length, 1)
  assert.match(records[0].results[0].detail, /```diff[\s\S]*-before\n\+after/)
  assert.doesNotMatch(JSON.stringify(records), /PRIVATE|RAW_COMMAND|rawInput/)
})

test("cards omit external paths, credentials and untrusted tool arguments and bound diff output", (t) => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "agy-view-")))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  symlinkSync(tmpdir(), join(cwd, "link"), process.platform === "win32" ? "junction" : "dir")
  const cards = []
  const view = turnDisplay(
    assert.fail,
    (info) => (status, detail) => cards.push({ info, status, detail }),
    undefined,
    cwd,
  )
  for (const [i, path] of ["../outside", "/outside", "link/outside", "safe.js"].entries()) {
    view.tool("", {
      toolCallId: String(i),
      status: "completed",
      kind: "edit",
      title: ["Read /outside", "Bearer abcdef", "API_KEY=hidden", "字".repeat(500)][i],
      locations: [{ path }],
      content: [{ type: "diff", path, oldText: "old", newText: i < 3 ? "PRIVATE" : "x".repeat(20_000) }],
      rawInput: { text: "PRIVATE" },
      rawOutput: "PRIVATE",
    })
  }
  assert.equal(cards.length, 4)
  assert.ok(cards.slice(0, 3).every((c) => !c.info.path))
  assert.doesNotMatch(JSON.stringify(cards), /outside|hidden|abcdef|PRIVATE/)
  assert.ok(cards[3].info.title.length <= 160)
  assert.equal(cards[3].info.path, "safe.js")
  assert.ok(cards[3].detail.length < 8000)
  assert.match(cards[3].detail, /partial changes/)
})

test("only the first 64 tools and one separate overflow notice are shown without changing Markdown", () => {
  const calls = [],
    text = []
  const view = turnDisplay(
    (chunk) => text.push(chunk),
    (info) => {
      calls.push(info)
      return () => {}
    },
  )
  for (let i = 0; i < 100; i++) view.tool("", { toolCallId: String(i), status: "completed" })
  view.finish()
  assert.equal(calls.length, 65)
  assert.match(calls.at(-1).title, /omitted/)
  assert.equal(text.join(""), "")
})

test("a fenced edit can show its diff only in a display card after the code", () => {
  const text = [],
    cards = []
  const view = turnDisplay(
    (chunk) => text.push(chunk),
    (info) => {
      assert.ok(text.join("").includes("42\n```"))
      return (status, detail) => cards.push({ info, status, detail })
    },
  )
  view.text("```js\nlet value = ")
  view.tool("", {
    toolCallId: "inside",
    status: "completed",
    kind: "edit",
    title: "Edit example",
    content: [{ type: "diff", path: "example.js", oldText: "old", newText: "AGY_DIFF_FIXTURE" }],
  })
  view.text("42\n```\n")
  view.finish()
  assert.doesNotMatch(text.join(""), /AGY_DIFF_FIXTURE|example\.js/)
  assert.equal(cards.length, 1)
  assert.match(cards[0].detail, /AGY_DIFF_FIXTURE/)
})

test("diff previews hide file URIs and absolute and parent paths, including after punctuation", () => {
  const output = toolDisplay("Edit", {
    content: [
      {
        type: "diff",
        path: "src/test.js",
        oldText: "",
        newText: [
          "keep this",
          "file:///workspace/outside",
          "url(file://localhost/outside)",
          "path:/opt/outside",
          "path:../outside",
          "C:\\outside",
          "\\\\server\\outside",
        ].join("\n"),
      },
    ],
  })
  assert.match(output, /\+keep this/)
  assert.doesNotMatch(output, /outside|file:\/\//i)
})

test("native tool calls keep separate results without splitting a Markdown fence", () => {
  const text = [],
    records = []
  const view = turnDisplay(
    (chunk) => text.push(chunk),
    (info) => (status) => records.push({ info, status }),
  )
  for (let i = 0; i < 12; i++) {
    view.tool("shell private", { toolCallId: String(i), status: "in_progress" })
    view.tool("shell private", { toolCallId: String(i), status: "completed" })
  }
  view.tool("shell private", { toolCallId: "failed", status: "failed" })
  view.tool("shell private", { toolCallId: "failed", status: "failed" })
  view.text("```js\nlet x =")
  view.tool("shell private", { toolCallId: "fenced", status: "completed" })
  view.text(" 42\n```\n")
  view.finish()
  assert.equal(records.length, 14)
  assert.ok(records.slice(0, 12).every((r) => r.info.kind === "tool" && r.status === "completed"))
  assert.equal(records[12].status, "failed")
  assert.equal(records[13].status, "completed")
  assert.equal(text.join(""), "```js\nlet x = 42\n```\n")
  assert.doesNotMatch(text.join(""), /private|12 项|正在使用/)
})

test("a status inside a split code fence is deferred until after the snippet", () => {
  const chunks = [],
    calls = []
  const view = turnDisplay(
    (text) => chunks.push(text),
    (info) => {
      calls.push(info)
      return () => {}
    },
  )
  view.text("``")
  view.text("`js\nconst value =")
  view.status("AGY Plan")
  view.text(" 1\n```\n")
  view.finish()
  assert.match(chunks.join(""), /^```js\nconst value = 1\n```\n/)
  assert.match(JSON.stringify(calls), /AGY Plan/)
})
