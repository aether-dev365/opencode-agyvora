import { test } from "node:test"
import assert from "node:assert/strict"
import * as tui from "../src/plugin/tui.mjs"
import { EventEmitter } from "node:events"

test("native AGY commands keep help local and query quota only on explicit selection", async () => {
  const alerts = [],
    requests = []
  let layer
  const ctx = {
    options: { locale: "zh-CN" },
    app: { version: "2.7.0" },
    location: { directory: "PRIVATE" },
    keymap: {
      layer: (factory) => {
        layer = factory()
      },
    },
    ui: {
      dialog: { alert: (item) => alerts.push(item) },
      model: { current: () => ({ providerID: "agy-agent", modelID: "PRIVATE" }) },
    },
  }
  const rpc = {
    balance: async (input) => {
      requests.push(input)
      throw Error("PRIVATE")
    },
  }
  tui.registerCommands(ctx, rpc)
  assert.deepEqual(
    layer.commands.map((c) => c.slash.name),
    ["agy", "agy-status", "agy-doctor", "agy-usage", "agy-about"],
  )
  assert.deepEqual(layer.commands[0].slash.aliases, ["agy-help"])
  for (const c of layer.commands.filter((c) => c.slash.name !== "agy-usage")) await c.run()
  assert.equal(requests.length, 0)
  assert.match(alerts[0].message, /用量/)
  assert.match(alerts[1].message, /已选择/)
  assert.match(alerts[2].message, /2.7.0/)
  await layer.commands[3].run()
  assert.deepEqual(requests, [{ modelID: "current" }])
  assert.match(alerts.at(-1).message, /不可用/)
  assert.doesNotMatch(JSON.stringify(alerts), /PRIVATE/)
  ctx.options.locale = "en"
  ctx.app.version = "PRIVATE"
  tui.registerCommands(ctx, { balance: async () => ({ text: "50%" }) })
  await layer.commands[2].run()
  assert.match(alerts.at(-1).message, /OpenCode/)
  assert.doesNotMatch(alerts.at(-1).message, /PRIVATE/)
  await layer.commands[3].run()
  assert.equal(alerts.at(-1).message, "50%")
  assert.doesNotThrow(() => tui.registerCommands({}, rpc))
})

const modelID = "gemini-4-neon"
const model = { providerID: "agy-agent", id: modelID }
const tokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
const card = {
  type: "tool",
  id: "agy_view_0123456789abcdef0123456789abcdef",
  name: "agy_usage",
  executed: true,
  state: { status: "completed", input: { context: "上下文 33858/1048576" } },
}
const sample = { id: "first", type: "assistant", model, tokens, finish: "stop", content: [card] }
const reading = (context) => ({
  ...sample,
  id: "second",
  content: [{ ...card, state: { ...card.state, input: { context } } }],
})

test("AGY footer formats the latest real window reading like the native footer", () => {
  assert.equal(tui.contextLabel([sample], modelID), "33.9K (3%)")
  for (const [counts, expected] of [
    ["13/1048576", "13 (0%)"],
    ["1000/2000", "1.0K (50%)"],
    ["999949/2000000", "999.9K (50%)"],
    ["999950/2000000", "1.0M (50%)"],
    ["1048576/1048576", "1.0M (100%)"],
  ]) {
    assert.equal(tui.contextLabel([sample, reading("上下文 " + counts)], modelID), expected)
  }
})

test("native input, output, reasoning or cache usage takes precedence", () => {
  for (const usage of [
    { input: 1 },
    { output: 1 },
    { reasoning: 1 },
    { cache: { read: 1, write: 0 } },
    { cache: { read: 0, write: 1 } },
  ]) {
    assert.equal(tui.contextLabel([{ ...sample, tokens: { ...tokens, ...usage } }], modelID), "")
  }
})

test("new context metadata needs no visible tool and still defers to native counts", () => {
  const reply = {
    ...sample,
    content: [{ type: "text", text: "done" }],
    native: { contextWindow: { used: 2751, size: 10000 } },
  }
  assert.equal(tui.contextLabel([sample, reply], modelID), "2.8K (28%)")
  assert.equal(tui.contextLabel([{ ...reply, tokens: { input: 1 } }], modelID), "")
  assert.equal(tui.contextLabel([{ ...reply, model: { ...model, id: "other" } }], modelID), "")
  assert.equal(tui.contextLabel([reply, { type: "compaction", status: "completed" }], modelID), "")
  for (const [used, size] of [
    [-1, 10],
    [1.5, 10],
    [3, 2],
    [0, 0],
    ["100", 200],
    [50, 1e30],
  ]) {
    assert.equal(tui.contextLabel([{ ...reply, native: { contextWindow: { used, size } } }], modelID), "")
  }
})

test("AGY context observes undo, compaction and in-progress tool steps", () => {
  const next = reading("上下文 104928/1048576")
  const reset = { type: "compaction", status: "completed" }
  const prompt = { type: "user", id: "boundary" }
  const pending = { ...sample, id: "partial", content: [], tokens: undefined, finish: undefined }
  const tool = { ...pending, finish: "tool-calls", tokens }
  assert.equal(tui.contextLabel([sample, prompt, tool, pending], modelID), "33.9K (3%)")
  assert.equal(tui.contextLabel([sample, prompt, reset, next], modelID, prompt.id), "33.9K (3%)")
  assert.equal(tui.contextLabel([sample, next], modelID, "unloaded"), "")
  assert.equal(tui.contextLabel([sample, reset], modelID), "")
  assert.equal(tui.contextLabel([sample, reset, next], modelID), "104.9K (10%)")
  assert.equal(tui.contextLabel([sample, { ...reset, status: "error" }], modelID), "33.9K (3%)")
  assert.equal(tui.contextLabel([sample, { ...next, content: [] }], modelID), "")
})

test("only completed AGY display records with valid integer occupancy are trusted", () => {
  for (const part of [
    { ...card, executed: false },
    { ...card, id: "agy_view_fake" },
    { ...card, name: "read" },
    { ...card, type: "text" },
    { ...card, state: { ...card.state, status: "running" } },
  ]) {
    assert.equal(tui.contextLabel([{ ...sample, content: [part] }], modelID), "")
  }
  for (const value of [
    "上下文 0/0",
    "上下文 -3/5",
    "上下文 2/1",
    "上下文 1/9007199254740992",
    "上下文 1.1/2",
    "上下文 1/2 extra",
    "1/2",
    null,
    ["上下文 1/2"],
  ]) {
    assert.equal(tui.contextLabel([reading(value)], modelID), "")
  }
})

const turnUsage = { inputTokens: 1600, cachedReadTokens: 1500, cachedWriteTokens: 50, outputTokens: 100 }
const turn = {
  ...sample,
  content: [],
  tokens: { ...tokens, input: 720 },
  native: { contextWindow: { used: 720, size: 8192 }, turnUsage },
}

function statusFor(messages, boundary, locale) {
  const session = { get: () => ({ revert: { messageID: boundary } }), message: { list: () => messages } }
  const ctx = { data: { session }, ui: { model: { current: () => ({ providerID: "agy-agent", modelID }) } } }
  return tui.footerStatus({ ...ctx, options: { locale } }, { sessionID: "a", mode: "normal", showDetails: true })
}

test("the footer clears context and cache readings when a chat moves workspaces", () => {
  const messages = [{ ...turn, tokens }, { type: "location-switched" }]
  assert.equal(statusFor(messages), "")
  assert.equal(statusFor([...messages, turn]), " · 94% cache")
})

test("the cache suffix and standalone label use the selected language", () => {
  assert.equal(statusFor([turn], undefined, "zh-CN"), " · 94% 缓存")
  assert.equal(statusFor([{ ...turn, tokens, native: { turnUsage } }], undefined, "zh-CN"), "94% 缓存")
})

test("the footer uses the entire turn's input for cache reads and leaves native window counts alone", () => {
  assert.equal(statusFor([turn]), " · 94% cache")
  assert.equal(tui.contextLabel([turn], modelID), "")
  assert.equal(statusFor([{ ...turn, tokens }]), "720 (9%) · 94% cache")
  assert.equal(statusFor([{ ...turn, tokens, native: { turnUsage } }]), "94% cache")
  const halfway = { inputTokens: 200, cachedReadTokens: 29, outputTokens: 12 }
  assert.equal(statusFor([{ ...turn, native: { turnUsage: halfway } }]), " · 15% cache")
  for (const cache of [
    { read: 400, write: 0 },
    { read: 0, write: 50 },
  ]) {
    assert.equal(statusFor([{ ...turn, tokens: { ...tokens, input: 100, cache } }]), "")
  }
})

test("cache precision matches OpenCode near 100% without rounding a partial hit up to full", () => {
  for (const [read, rate] of [
    [6600, "66"],
    [9899, "99"],
    [9900, "99"],
    [9979, "99.7"],
    [9999, "99.9"],
    [10000, "100"],
  ]) {
    const usage = { inputTokens: 10000, cachedReadTokens: read, outputTokens: 16 }
    assert.equal(statusFor([{ ...turn, native: { turnUsage: usage } }]), ` · ${rate}% cache`)
  }
})

test("cache placement waits for a late native usage row without driving a render loop", () => {
  const renderer = new EventEmitter()
  let renders = 0
  renderer.requestRender = () => renders++
  const label = { plainText: "" }
  const native = { primaryAxis: "row", visible: true, width: 0, getChildren: () => [label] }
  let current = native
  const hints = { visible: true, width: 15 }
  const anchor = { parent: { width: 114, getChildren: () => [anchor, current, hints] } }
  let mounted
  const stop = tui.waitForCacheRow(renderer, () => {
    mounted = tui.cacheRow(anchor, 160, " · 61% cache", mounted)
    return mounted
  })
  renderer.emit("frame")
  renderer.emit("frame")
  assert.equal(mounted, undefined)
  assert.equal(renders, 1)
  label.plainText = "345 (8%)"
  native.width = 8
  renderer.emit("frame")
  assert.equal(mounted, native)
  current = { ...native }
  renderer.emit("frame")
  assert.equal(mounted, current)
  hints.width = 100
  renderer.emit("frame")
  assert.equal(mounted, undefined)
  assert.equal(renders, 1)
  stop()
  assert.equal(renderer.listenerCount("frame"), 0)
  const cancel = tui.waitForCacheRow(renderer, () => assert.fail("placement after disposal"))
  cancel()
  renderer.emit("frame")
  assert.equal(renderer.listenerCount("frame"), 0)
})

test("the suffix needs one recognizable native usage row in the same footer and enough room on resize", () => {
  const row = (plainText, width) => ({ primaryAxis: "row", visible: true, width, getChildren: () => [{ plainText }] })
  const native = row("14.6K (1%)", 10)
  const commands = { visible: true, width: 15 }
  const suffix = " · 66% cache"
  const children = [row("999 (1%)", 8)]
  const anchor = { parent: { getChildren: () => children } }
  children.push(anchor, native, commands)
  assert.equal(tui.cacheRow(anchor, 74, " · 66% 缓存"), undefined)
  assert.equal(tui.cacheRow(anchor, 75, " · 66% 缓存"), native)
  assert.equal(tui.cacheRow(anchor, 80, suffix), native)
  // A previously mounted suffix contributes to the measured row's width.
  native.width += suffix.length
  assert.equal(tui.cacheRow(anchor, 80, suffix, native), native)
  assert.equal(tui.cacheRow(anchor, 64, suffix, native), undefined)
  children.splice(1, 2, anchor, row(" · 14.6K (1%) · $0.01", 21))
  assert.equal(tui.cacheRow(anchor, 120, suffix), children[2])
  children.push(native)
  assert.equal(tui.cacheRow(anchor, 160, suffix), undefined)
  for (const text of ["14.6K (1%) · 66% cache", "14.6K (1%) · $1.00 · 66% cache", "another status"]) {
    children.splice(2, children.length, row(text, 32))
    assert.equal(tui.cacheRow(anchor, 120, suffix), undefined)
  }
  assert.equal(tui.cacheRow({}, 160, suffix), undefined)
})

test("missing, partial or invalid readings hide the cache rate instead of reusing an earlier turn", () => {
  const label = (usage) => statusFor([turn, { ...turn, id: "next", native: { turnUsage: usage } }])
  assert.equal(label({ inputTokens: 320, cachedReadTokens: 320, outputTokens: 10 }), " · 100% cache")
  for (const invalid of [
    { partialCache: true },
    { inputTokens: 0 },
    { inputTokens: 1e30 },
    { inputTokens: "1600" },
    { cachedReadTokens: undefined },
    { cachedReadTokens: 0 },
    { cachedReadTokens: -1 },
    { cachedReadTokens: 1.5 },
    { cachedReadTokens: 1601 },
    { cachedWriteTokens: 101 },
    { cachedWriteTokens: -1 },
    { cachedWriteTokens: null },
  ])
    assert.equal(label({ ...turnUsage, ...invalid }), "")
  assert.equal(label(undefined), "")
  assert.equal(statusFor([turn, { ...sample, tokens: undefined, content: [] }]), "")
})

test("turn cache follows the same visible reply across undo, compaction, model switches and tool calls", () => {
  const boundary = { type: "user", id: "boundary" }
  const reset = { type: "compaction", status: "completed" }
  const next = { ...turn, id: "next", native: { turnUsage: { ...turnUsage, cachedReadTokens: 400 } } }
  const messages = [turn, boundary, reset, next]
  assert.equal(statusFor(messages), " · 25% cache")
  assert.equal(statusFor(messages, boundary.id), " · 94% cache")
  assert.equal(statusFor(messages, "unloaded"), "")
  assert.equal(statusFor([turn, reset]), "")
  assert.equal(statusFor([turn, { ...next, finish: "tool-calls", tokens }]), " · 94% cache")
  assert.equal(statusFor([turn, { ...next, model: { ...model, id: "other" } }]), "")
  assert.equal(statusFor([turn, { ...next, model: { ...model, providerID: "other" } }]), "")
  assert.equal(statusFor([turn, { ...next, error: { message: "cancelled" } }]), "")
  assert.equal(statusFor([turn, { ...next, finish: "length" }]), "")
})

test("footer only supplements the visible AGY chat in normal detail mode, never quota", () => {
  const chats = { a: [sample], b: [reading("上下文 13/1048576")] }
  const session = { get: (id) => chats[id] && {}, message: { list: (id) => chats[id] } }
  const current = { providerID: "agy-agent", modelID }
  const ctx = { data: { session }, ui: { model: { current: () => current } } }
  const input = { sessionID: "a", mode: "normal", showDetails: true }
  const status = () => tui.footerStatus(ctx, input)
  assert.equal(status(), "33.9K (3%)")
  assert.equal(tui.footerStatus(ctx, input, "剩余 5h 81% · 周 22%"), "33.9K (3%)")
  chats.a.push({ ...sample, tokens: { ...tokens, cache: { read: 100, write: 0 } } })
  assert.equal(status(), "")
  for (const id of ["", "unknown"]) assert.equal(tui.footerStatus(ctx, { ...input, sessionID: id }), "")
  input.sessionID = "b"
  assert.equal(status(), "13 (0%)")
  chats.b.push(turn)
  assert.equal(status(), " · 94% cache")
  input.showDetails = false
  assert.equal(status(), "")
  input.showDetails = true
  input.mode = "shell"
  assert.equal(status(), "")
  input.mode = "normal"
  current.modelID = "another"
  assert.equal(status(), "")
  current.modelID = modelID
  chats.b.push({ ...sample, model: { ...model, providerID: "another" } })
  assert.equal(status(), "")
  current.providerID = "another"
  chats.a.pop()
  input.sessionID = "a"
  assert.equal(status(), "")
})
