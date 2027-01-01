import { test } from "node:test"
import assert from "node:assert/strict"
import { setImmediate as tick } from "node:timers/promises"
import { ask } from "../src/plugin/forms.mjs"
import { syncForms } from "../src/plugin/tui.mjs"

const field = {
  title: "AGY",
  message: "Edit sample.js?",
  options: [
    { label: "Deny", value: "no" },
    { label: "Allow once", value: "yes" },
  ],
}

test("multi-field answers are complete, scoped and constrained by declared choices and text bounds", async () => {
  const { askFields } = await import("../src/plugin/forms.mjs")
  const options = field.options
  const fields = [
    { key: "one", type: "string", options },
    { key: "many", type: "multiselect", options },
    { key: "note", type: "string", maxLength: 10 },
  ]
  const good = { one: "no", many: ["yes", "no"], note: "ok" }
  for (const answer of [
    good,
    { ...good, many: [] },
    { ...good, many: ["yes", "yes"] },
    { ...good, many: "yes" },
    { ...good, many: ["bad"] },
    { ...good, one: "maybe" },
    { ...good, note: "x".repeat(11) },
    { ...good, extra: "private" },
    { many: ["no"], note: "ok" },
  ]) {
    const form = {
      create: async () => ({ id: "approval" }),
      get: async () => ({ state: { status: "answered", answer } }),
    }
    const value = await askFields(
      { session: { form } },
      "chat",
      { title: "Review", fields },
      new AbortController().signal,
    )
    assert.deepEqual(value, answer === good ? good : undefined)
  }
})

test("a pending review survives four minutes and closes at fifteen minutes or an explicit deadline", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const cancelled = []
  const form = {
    async create() {
      return { id: "approval" }
    },
    async get() {
      return { state: { status: "pending" } }
    },
    async cancel(target) {
      cancelled.push(target)
    },
  }
  const controller = new AbortController()
  t.after(() => controller.abort())
  const start = (options) => ask({ session: { form } }, "chat", { ...field, ...options }, controller.signal)
  const pending = start()
  await tick()
  t.mock.timers.tick(240_000)
  await tick()
  assert.deepEqual(cancelled, [])
  t.mock.timers.tick(660_000)
  await tick()
  assert.deepEqual(cancelled, [{ sessionID: "chat", formID: "approval" }])
  assert.equal(await pending, undefined)
  const shorter = start({ timeoutMs: 10 })
  await tick()
  t.mock.timers.tick(10)
  await tick()
  assert.equal(cancelled.length, 2)
  assert.equal(await shorter, undefined)
  const abandoned = start()
  await tick()
  controller.abort()
  assert.equal(await abandoned, undefined)
  assert.equal(cancelled.length, 3)
})

test("the form deadline covers pending creation, reads and cleanup", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  for (const phase of ["create", "get", "cancel"]) {
    const late = Promise.withResolvers()
    const cancelled = []
    const form = {
      create: async () => (phase === "create" ? late.promise : { id: "form" }),
      get: async () => (phase === "get" ? late.promise : { state: { status: "pending" } }),
      cancel: async (target) => {
        cancelled.push(target)
        return new Promise(() => {})
      },
    }
    const answer = ask({ session: { form } }, "chat", { ...field, timeoutMs: 10 }, new AbortController().signal)
    await tick()
    t.mock.timers.tick(10)
    assert.equal(await Promise.race([answer, tick().then(() => "blocked")]), undefined, phase)
    late.resolve({ id: "form" })
    await tick()
    assert.deepEqual(cancelled, [{ sessionID: "chat", formID: "form" }])
  }
})

test("form wake fallback backs off and still observes a reply without an event", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const controller = new AbortController()
  t.after(() => controller.abort())
  let reads = 0,
    answered = false
  const form = {
    create: async () => ({ id: "one" }),
    cancel: async () => {},
    async get() {
      reads++
      return { state: answered ? { status: "answered", answer: { choice: "yes" } } : { status: "pending" } }
    },
  }
  const result = ask({ session: { form } }, "chat", field, controller.signal)
  await tick()
  for (let step = 0; step < 40; step++) {
    t.mock.timers.tick(150)
    await tick()
  }
  assert.ok(reads >= 5 && reads <= 10, `read ${reads} times in six seconds`)
  answered = true
  t.mock.timers.tick(1000)
  await tick()
  assert.equal(await result, "yes")
})

test("cancellation dismisses the session form even while it is being created", async () => {
  const stop = new AbortController()
  let cancelled = false
  const form = {
    async create({ sessionID }) {
      assert.equal(sessionID, "chat")
      await tick()
      return { id: "approval" }
    },
    async get() {
      return { state: { status: "answered", answer: { choice: "yes" } } }
    },
    async cancel(target) {
      assert.deepEqual(target, { sessionID: "chat", formID: "approval" })
      cancelled = true
    },
  }
  const pending = ask({ session: { form } }, "chat", field, stop.signal)
  stop.abort()
  assert.equal(await pending, undefined)
  // The caller returns immediately. The host supplies the form ID on the next tick.
  await tick()
  assert.equal(cancelled, true)
})

test("only an explicit, listed answer to a live form is accepted", async () => {
  for (const value of ["yes", "unknown", true, ""]) {
    const form = {
      async create({ fields }) {
        assert.equal(fields[0].description, "Edit sample.js?")
        assert.equal(fields[0].options[0].value, "no")
        return { id: "approval" }
      },
      async get() {
        return { state: { status: "answered", answer: { choice: value } } }
      },
    }
    assert.equal(
      await ask({ session: { form } }, "chat", field, new AbortController().signal),
      value === "yes" ? "yes" : undefined,
    )
  }
})

test("a form event without location refreshes its AGY chat in the native TUI", async () => {
  let receive
  const refreshed = []
  syncForms({
    data: {
      on(name, fn) {
        if (name === "form.created") receive = fn
      },
      session: {
        form: {
          invalidate: (id) => refreshed.push(["invalidate", id]),
          sync: async (id) => refreshed.push(["sync", id]),
        },
      },
    },
  })
  await receive({ data: { form: { sessionID: "other" } } })
  const form = {
    async create(info) {
      await receive({ data: { form: { ...info, id: "approval" } } })
      return { id: "approval" }
    },
    async get() {
      return { state: { status: "cancelled" } }
    },
  }
  await ask({ session: { form } }, "chat", field, new AbortController().signal)
  assert.deepEqual(refreshed, [
    ["invalidate", "chat"],
    ["sync", "chat"],
  ])
})
