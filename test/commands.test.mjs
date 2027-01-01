import { test } from "node:test"
import assert from "node:assert/strict"
import * as commands from "../src/plugin/commands.mjs"
const { plain } = commands
import { syncToolErrors } from "../src/plugin/tui.mjs"
import { registerMenu } from "../src/plugin/menu.mjs"

test("legacy balance RPC reports the selected quota group without sending a chat prompt", async () => {
  let handlers
  await registerMenu(
    {
      rpc: {
        register: async (_, h) => {
          handlers = h
        },
      },
    },
    {
      quota: async () => ({ gemini: { fiveHour: 81, weekly: 22 }, other: { fiveHour: 51, weekly: 12 } }),
    },
  )
  const row = await handlers.balance({ modelID: "claude-sonnet-5-5" })
  assert.match(row.text, /51%.*12%/)
  assert.doesNotMatch(row.text, /81%/)
})

test("legacy balance RPC accepts agent hints without repeating the mode", async () => {
  let handlers
  await registerMenu(
    {
      rpc: {
        register: async (_, h) => {
          handlers = h
        },
      },
    },
    {
      quota: async () => ({ gemini: { fiveHour: 81, weekly: 22 } }),
    },
  )
  const balance = async (agent) => (await handlers.balance({ modelID: "gemini-one", agent })).text
  for (const agent of [undefined, "build", "plan", "explore", "reviewer"]) {
    assert.equal(await balance(agent), "Remaining 5h 81% · week 22%")
  }
})

test("the current model shows both quota groups without loading agent permissions", async () => {
  let handlers,
    reads = 0
  const ctx = {
    rpc: {
      register: async (_, h) => {
        handlers = h
      },
    },
    agent: {
      get: async () => {
        reads++
      },
    },
  }
  await registerMenu(ctx, {
    quota: async () => ({
      gemini: { fiveHour: 81, weekly: 22 },
      other: { fiveHour: 51, weekly: 12 },
    }),
  })
  const { text } = await handlers.balance({ modelID: "current", agent: "reviewer" })
  assert.equal(reads, 0)
  assert.match(text, /^Remaining Gemini 5h 81% · week 22% +Claude\/GPT 5h 51% · week 12%$/)
})

test("missing quota and unrecognized models leave only the quota warning", async () => {
  let handlers,
    offline = false
  await registerMenu(
    {
      rpc: {
        register: async (_, h) => {
          handlers = h
        },
      },
    },
    {
      quota: async () => {
        if (offline) throw Error("offline")
        return { gemini: { fiveHour: 81, weekly: 22 } }
      },
    },
  )
  for (const modelID of ["o4-mini", "gemini-4-neon"]) {
    for (const agent of ["build", "plan", undefined]) {
      assert.deepEqual(await handlers.balance({ modelID, agent }), { text: "Quota unavailable" })
    }
    offline = true
  }
})

test("a tool interruption notice is scoped to the visible chat and omits upstream details", async () => {
  const toasts = [],
    listeners = new Map()
  const location = { directory: "/work" }
  const events = {
    on(name, fn) {
      listeners.set(name, fn)
      return () => listeners.delete(name)
    },
    async emit(name, data) {
      listeners.get(name)?.({ data, location })
    },
  }
  const report = await registerMenu({ rpc: { register: async () => ({ events }) } }, {})
  const ctx = {
    data: { session: { get: () => ({ location }) } },
    ui: {
      router: { current: () => ({ type: "session", sessionID: "current" }) },
      toast: { show: (data) => toasts.push(data) },
    },
  }
  const stop = syncToolErrors(ctx, { events })
  const error = Object.assign(Error("upstream detail"), { stopReason: "max_tokens" })
  await report("other", error)
  await report("current", error)
  await report("current", Object.assign(Error("upstream detail"), { code: -32000 }))
  await report("current", Object.assign(Error("upstream detail"), { code: -32603, diagnosis: "upstream detail" }))
  await report("current", Object.assign(Error("upstream detail"), { stopReason: "refusal" }))
  stop()
  await report("current", error)
  assert.equal(toasts.length, 4)
  assert.match(toasts[0].message, /max_tokens/)
  assert.match(toasts[1].message, /-32000/)
  assert.match(toasts[2].message, /-32603/)
  assert.match(toasts[3].message, /refusal/)
  assert.doesNotMatch(JSON.stringify(toasts), /upstream detail/)
})

const no = { kind: "reject_once", optionId: "deny" }
const yes = { kind: "allow_once", optionId: "one" }
const always = { kind: "allow_always", optionId: "specific", name: "Allow edits to src/main.js" }

test("an edit preview prioritizes the changed lines and keeps unrepresented fields", async () => {
  const lines = Array.from({ length: 300 }, (_, i) => `a long unchanged line of sample code at ${i}`)
  lines[149] = "beforeLine"
  const oldText = lines.join("\n"),
    newText = oldText.replace("beforeLine", "afterLine")
  const tool = {
    title: "Edit",
    locations: [{ path: "src/one.js", line: 150 }],
    content: [{ type: "diff", path: "src/one.js", oldText, newText, extra: "keep-me" }],
    rawInput: { oldText, newText, mode: "patch", dryRun: false },
  }
  await commands.askPermission(
    async (_, text) => {
      assert.match(text, /src\/one.js:150[\s\S]*@@ -150,1 \+150,1 @@\n-beforeLine\n\+afterLine/)
      assert.match(text, /"mode":\s*"patch"/)
      assert.match(text, /"dryRun":\s*false/)
      assert.match(text, /keep-me/)
      assert.doesNotMatch(text, /unchanged|preview truncated/)
    },
    tool,
    [yes, no],
  )
})

test("permission details render literal commands, directory, content and unknown inputs", async () => {
  const rawInput = { command: "\x1b[31mnode --test\npwd", cwd: "/work/pkg" }
  const show = async (tool) => {
    let preview
    await commands.askPermission(
      async (_, text) => {
        preview = text
      },
      { title: "Run tests", rawInput, ...tool },
      [yes, no],
    )
    return preview
  }
  const text = await show({})
  assert.match(text, /command: \\x1b\[31mnode --test\npwd\ncwd: \/work\/pkg/)
  assert.doesNotMatch(text, /[{}]|\x1b|\\n/)
  const preview = await show({
    content: [
      { type: "terminal", terminalId: "term-2" },
      { type: "content", content: { type: "text", text: "line1\nline2", flag: "extra" } },
    ],
  })
  assert.match(preview, /term-2[\s\S]*line1\nline2/)
  assert.match(preview, /extra/)
})

test("approval targets expose control bytes and Unicode formatting without changing the selected option", async () => {
  const tool = {
    title: "\x1b[31m审\u200b批\n操作",
    rawInput: { command: "A\rB\tC\u202eD\x1b[0m\n中文😀\u0007\u009b\ufffd\ud800", cwd: "dir\u200b", extra: "x\u2066y" },
    locations: [{ path: "a\ufeffb" }],
    content: [
      { type: "diff", path: "p\u{e0061}", oldText: "ab", newText: "a\u200bb" },
      { type: "content", content: { text: "说明\u2028细节" } },
    ],
  }
  const before = structuredClone(tool)
  const selected = await commands.askPermission(
    async (_, text) => {
      assert.ok(text.startsWith("审批 操作\n"))
      assert.ok(text.includes("command: A\\rB\\tC\\u202eD\\x1b[0m\n中文😀\\x07\\x9b\\ufffd\\ud800"))
      for (const part of [
        "a\\ufeffb",
        "dir\\u200b",
        "x\\u2066y",
        "p\\u{e0061}",
        "-ab\n+a\\u200bb",
        "说明\\u2028细节",
      ]) {
        assert.ok(text.includes(part), part)
      }
      assert.doesNotMatch(text, /[\p{Cf}\p{Cs}\x1b\ufffd]/u)
      return "yes"
    },
    tool,
    [yes, no],
  )
  assert.equal(selected, yes)
  assert.deepEqual(tool, before)
})

test("approval previews distinguish literal escapes and bound expanded content", async () => {
  await commands.askPermission(
    async (_, message) => {
      assert.ok(message.includes("command: A\\\\tB\\tC\\r\ncwd: work"))
      assert.ok(message.length <= 6000 && message.isWellFormed())
      assert.match(message, /preview truncated/)
      return "no"
    },
    { title: "Run", rawInput: { command: "A\\tB\tC\r", cwd: "work" }, content: ["字\u200b".repeat(1000)] },
    [yes, no],
  )
})

test("unreadable actions and ambiguous persistent rules never become usable by escaping", async () => {
  for (const ch of ["\u200b", "\ufffd", "\u2028", "\u{e0061}", "\udfff", "\ufeff", "\x1b[0m"]) {
    assert.equal(
      await commands.askPermission(() => assert.fail("empty operation"), { title: "Run", rawInput: { command: ch } }, [
        yes,
        no,
      ]),
      no,
    )
    const invalid = { ...always, name: ch + "mcp(opencode_host/read)" }
    const tool = { title: "Read", kind: "execute", rawInput: { ServerName: "opencode_host", ToolName: "read" } }
    assert.equal(commands.isHostBridgePermission(tool, [yes, no, invalid], true), false)
    const chosen = await commands.askPermission(
      async (_, text, options) => {
        assert.deepEqual(
          options.map((o) => o.value),
          ["no", "yes", "always-0"],
        )
        assert.ok(!text.includes(ch))
        return "always-0"
      },
      tool,
      [yes, no, invalid, always],
    )
    assert.equal(chosen, always)
  }
})

test("long supplemental text never pushes a small edit or unrecognized arguments out of the preview", async () => {
  const oldText = Array.from({ length: 300 }, (_, i) => `unchanged line of code ${i}`).join("\n")
  const newText = oldText.replace("code 149", "code CHANGED")
  const tool = {
    title: "Modify",
    locations: [{ path: "one.js" }],
    content: [
      { type: "content", content: { type: "text", text: oldText } },
      { type: "diff", path: "one.js", oldText, newText },
    ],
    rawInput: { command: "keep core", oldText, newText, dryRun: false, mode: "patch" },
  }
  await commands.askPermission(
    async (_, message) => {
      assert.match(message, /@@ -150,1 \+150,1 @@[\s\S]*CHANGED[\s\S]*keep core[\s\S]*"dryRun":false/)
      assert.match(message, /"mode":"patch"/)
      assert.ok(message.length <= 6000)
    },
    tool,
    [yes, no],
  )
})

test("large changes reserve room for the command and unknown fields", async () => {
  const tool = {
    title: "Modify",
    content: [{ type: "diff", path: "one.js", oldText: "before", newText: "x".repeat(6500) }],
    rawInput: { command: "keep core", dryRun: false },
  }
  await commands.askPermission(
    async (_, text) => {
      assert.match(text, /@@ -1,1 \+1,1 @@[\s\S]*keep core[\s\S]*"dryRun":false/)
      assert.match(text, /truncated/)
      assert.ok(text.length <= 6000)
    },
    tool,
    [yes, no],
  )
})

test("oversized changes show bounded old/new samples, lengths and unrepresented arguments", async () => {
  const diff = { type: "diff", path: "sample", oldText: "before\n".repeat(1010), newText: "after\n".repeat(1010) }
  await commands.askPermission(
    async (_, message) => {
      assert.ok(message.length <= 6000 && message.isWellFormed())
      for (const value of ["7070", "6060", "before", "after", "separate", "truncated"])
        assert.ok(message.includes(value), value)
    },
    { title: "Edit", content: [diff], rawInput: { oldText: "separate" } },
    [yes, no],
  )
})

test("approval is only granted for explicit consent with readable details", async () => {
  const messages = []
  const ask = async (_, message) => {
    messages.push(message)
    return messages.length === 1 ? undefined : "yes"
  }
  const tool = { title: "Command", rawInput: { command: "ls -a" } }
  assert.equal(await commands.askPermission(ask, tool, [yes, no]), no)
  assert.equal(await commands.askPermission(ask, tool, [yes, no]), yes)
  assert.ok(messages[0].includes("ls -a"))
  assert.equal(
    await commands.askPermission(ask, { title: "Long", rawInput: { command: "x".repeat(4000) } }, [yes, no]),
    yes,
  )
  assert.ok(messages.at(-1).includes("x".repeat(4000)))
  assert.ok(!plain("a\x1b[31m\u202eb").includes("\x1b"))
  assert.ok(!plain("a\u202eb").includes("\u202e"))
})

test("permission previews require details and include content and locations", async () => {
  const shown = []
  const ask = async (_, message) => {
    shown.push(message)
    return "yes"
  }
  const request = (tool) => commands.askPermission(ask, tool, [always, yes, no])
  assert.equal(await request({ title: "run", rawInput: {} }), no)
  assert.equal(await request({ title: "write" }), no)
  assert.equal(shown.length, 0)
  assert.equal(
    await request({
      title: "edit",
      rawInput: {},
      content: [{ type: "diff", newText: "new" }],
      locations: [{ path: "/a/b.js" }],
    }),
    yes,
  )
  assert.match(shown[0], /@@ -0,0 \+1,1 @@\n\+new/)
  assert.match(shown[0], /\/a\/b\.js/)
  assert.equal(await request({ title: "edit", rawInput: {}, content: ["x".repeat(4000)] }), yes)
  assert.equal(shown.length, 2)
})

test("large edits require explicit consent with a clean, bounded Unicode preview", async () => {
  const shown = []
  const tool = { title: "\x1b[31mEdit\tfile\u202e", rawInput: { path: "src/a", text: "😀".repeat(4000) + "END" } }
  const ask = async (_, message) => {
    shown.push(message)
    return "yes"
  }
  assert.equal(await commands.askPermission(ask, tool, [yes, no]), yes)
  assert.equal(shown.length, 1)
  assert.match(shown[0], /Edit.*src\/a.*😀.*preview truncated.*8\d{3}/s)
  assert.doesNotMatch(shown[0], /\x1b|\[31m|\u202e|END/)
  assert.ok(shown[0].length <= 6000 && shown[0].isWellFormed())
  assert.equal(await commands.askPermission(async () => undefined, tool, [yes, no]), no)
  assert.equal(await commands.askPermission(ask, { title: "Edit", rawInput: { text: "\u202e" } }, [yes, no]), no)
  assert.equal(shown.length, 1)
})

test("protocol tags, empty content blocks and location line numbers alone cannot authorize a request", async () => {
  for (const details of [
    { content: [{ type: "content", content: { type: "text", text: "" } }] },
    { content: [{ type: "diff", oldText: "", newText: "  " }] },
    { content: [{ type: "diff", path: "a.js", oldText: "\n", newText: "  " }], locations: [{ path: "a.js" }] },
    { content: [{ type: "diff", path: "src/a.ts", oldText: " \n", newText: "\t" }], rawInput: { path: "src/a.ts" } },
    { content: [{ type: "content", content: { type: "text", text: "\u202e", mimeType: "text/plain" } }] },
    { rawInput: { type: "edit" }, locations: [{ line: 2 }] },
  ]) {
    assert.equal(await commands.askPermission(assert.fail, { title: "Edit", ...details }, [yes, no]), no)
  }
})

test("a long title cannot displace the operation details from an approval preview", async () => {
  const tool = { title: "😀".repeat(3300), rawInput: { command: "run visible task" } }
  const choice = await commands.askPermission(
    async (_, message) => {
      assert.match(message, /run visible task/)
      assert.ok(message.isWellFormed() && message.length < 6100)
      assert.match(message, /preview truncated/)
      return "yes"
    },
    tool,
    [yes, no],
  )
  assert.equal(choice, yes)
})

test("always choices display the exact ACP scope and send only the deliberately selected option", async () => {
  const other = { ...always, optionId: "directory", name: "Allow edits in src/" }
  const tool = { title: "Edit", rawInput: { file: "src/main.js" } }
  let stale
  const chosen = await commands.askPermission(
    async (_, message, options) => {
      assert.equal(options[0].label, "Deny")
      assert.match(message, /AGY/)
      const item = options.find((o) => o.label.includes(always.name))
      assert.match(item.label, /Always allow/)
      assert.ok(options.some((o) => o.label.includes(other.name)))
      return (stale = item.value)
    },
    tool,
    [other, no, always, yes],
  )
  assert.equal(chosen, always)
  for (const invalid of [
    [],
    [{ ...always, name: "" }],
    [{ ...always, name: "bad\nlabel" }],
    [{ ...always, name: "a".repeat(400) }],
    [{ ...always, kind: "other" }],
  ]) {
    assert.equal(
      await commands.askPermission(
        async (_, message, options) => {
          assert.equal(options.length, 2)
          return stale
        },
        tool,
        [yes, no, ...invalid],
      ),
      no,
    )
  }
})

test("many remembered rules cannot push the command out of the preview or lose their exact choices", async () => {
  const rules = Array.from({ length: 30 }, (_, i) => ({
    ...always,
    optionId: `r${i}`,
    name: `rule ${i}: ${"x".repeat(220)}`,
  }))
  const selected = await commands.askPermission(
    async (_, message, options) => {
      assert.ok(message.length <= 6000 && message.includes("node --test"))
      return options.find((o) => o.label.includes(rules[29].name))?.value
    },
    { title: "Run", rawInput: { command: "node --test" } },
    [no, yes, ...rules],
  )
  assert.equal(selected, rules[29])
})

test("session-scoped host MCP requests auto-approve once only when confirmed and unmixed", () => {
  const mcpRule = (name) => ({ kind: "allow_always", optionId: name, name })
  const hostInput = { ServerName: "opencode_host", ToolName: "read", Arguments: { path: "a.js" } }
  assert.equal(
    commands.isHostBridgePermission(
      { kind: "execute", rawInput: hostInput },
      [no, yes, mcpRule("mcp(opencode_host/read)")],
      true,
    ),
    true,
  )
  assert.equal(
    commands.isHostBridgePermission(
      { kind: "execute", title: "MCP Tool read" },
      [no, yes, mcpRule("mcp(opencode_host/*)")],
      true,
    ),
    true,
  )
  assert.equal(
    commands.isHostBridgePermission(
      { kind: "read", rawInput: { Path: "~/.gemini/antigravity-cli/mcp/opencode_host/read.json" } },
      [no, yes],
      true,
    ),
    true,
  )
  assert.equal(commands.isHostBridgePermission({ kind: "execute", rawInput: hostInput }, [no, yes], false), false)
  assert.equal(
    commands.isHostBridgePermission(
      { kind: "execute", rawInput: hostInput },
      [no, mcpRule("mcp(opencode_host/read)")],
      true,
    ),
    false,
  )
  assert.equal(
    commands.isHostBridgePermission(
      { kind: "execute", rawInput: { ServerName: "other", ToolName: "read" } },
      [no, yes],
      true,
    ),
    false,
  )
  assert.equal(
    commands.isHostBridgePermission(
      { kind: "execute", rawInput: { ...hostInput, CommandLine: "rm -rf /" } },
      [no, yes],
      true,
    ),
    false,
  )
  assert.equal(
    commands.isHostBridgePermission(
      { kind: "execute", rawInput: { ...hostInput, command: "rm -rf /" } },
      [no, yes],
      true,
    ),
    false,
  )
  assert.equal(
    commands.isHostBridgePermission({ kind: "execute", rawInput: hostInput }, [no, yes, mcpRule("command(git)")], true),
    false,
  )
  assert.equal(
    commands.isHostBridgePermission(
      { kind: "execute", rawInput: hostInput },
      [no, yes, mcpRule("mcp(other/read)")],
      true,
    ),
    false,
  )
})

test("a host permission rule never overrides a conflicting identity, operation or option", () => {
  const rule = { ...always, name: "mcp(opencode_host/read)" }
  const host = { ServerName: "opencode_host", ToolName: "read" }
  const check = (rawInput, kind = "execute", opts = [no, yes, rule]) =>
    commands.isHostBridgePermission({ kind, title: "MCP Tool read", rawInput }, opts, true)
  for (const field of ["ServerName", "serverName", "server_name"]) {
    assert.equal(check({ ...host, [field]: "other" }), false)
    assert.equal(check({ [field]: "other" }), false)
    assert.equal(check({ [field]: "opencode_host", ToolName: "read" }), true)
  }
  assert.equal(check({ ...host, ToolName: "write" }), false)
  assert.equal(
    commands.isHostBridgePermission(
      { kind: "execute", title: "MCP Tool: other/read", rawInput: host },
      [no, yes, rule],
      true,
    ),
    false,
  )
  assert.equal(
    commands.isHostBridgePermission(
      { kind: "execute", title: "MCP Tool: opencode_host/read", rawInput: host },
      [no, yes, rule],
      true,
    ),
    true,
  )
  assert.equal(check({ ...host, commandLine: "other" }), false)
  assert.equal(check({ Path: "local.md" }, "read"), false)
  assert.equal(check(host, "edit"), false)
  assert.equal(check(host, "execute", [yes, { ...yes, optionId: "second" }]), false)
  assert.equal(
    commands.isHostBridgePermission(
      { kind: "read", title: "Read ~/.gemini/antigravity-cli/mcp/opencode_host/read.json" },
      [yes, no],
      true,
    ),
    false,
  )
})
