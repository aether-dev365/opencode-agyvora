import { test } from "node:test"
import assert from "node:assert/strict"
import { setImmediate as tick } from "node:timers/promises"
import { execFileSync } from "node:child_process"
import { pathToFileURL } from "node:url"
import {
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { createRuntime } from "../src/plugin/runtime.mjs"
import { hostTurn } from "../src/plugin/turn.mjs"
import { modelRows, peer } from "../fixtures/fake-acp.mjs"
import { client } from "../fixtures/host-peer.mjs"
import { canListen } from "../fixtures/listeners.mjs"

// Peers sharing a provider must allocate distinct remote IDs across transports.
const sequences = new WeakMap()

function setup(
  t,
  answer = () => "yes",
  sharedStorage,
  modifyTransport,
  {
    sessions,
    pool,
    messages = [],
    cwd = process.cwd(),
    query = async () => "gemini-one\tGemini One",
    factory = createRuntime,
  } = {},
) {
  const sent = [],
    events = [],
    offered = [],
    lines = []
  const saved = sharedStorage ?? new Map()
  const sequence = sequences.get(saved) ?? { value: 0 }
  sequences.set(saved, sequence)
  const model = { providerID: "agy-agent", id: "current" }
  const chat = { agent: "build", model, location: { directory: cwd } }
  const ctx = {
    options: { confirmProject: true },
    location: chat.location,
    session: {
      get: async () => chat,
      switchModel: async (x) => {
        chat.model = x.model
      },
      context: async () => messages,
    },
    provider: { reload: async () => {} },
    storage: {
      get: async (key) => saved.get(key),
      set: async (key, value) => saved.set(key, value),
      remove: async (key) => saved.delete(key),
    },
    integration: { connection: { active: async () => ({ id: "local", method: "external" }) } },
  }
  let session
  const runtime = factory(ctx, {
    pool,
    query,
    ask: async (ctx, id, field, signal) => {
      offered.push(field)
      return answer(field, chat, signal)
    },
    transport(s) {
      session = s
      const channel = peer(
        s,
        (method, params) => {
          events.push([method, params])
          if (method === "session/prompt" && params.prompt[0].text !== "/usage") sent.push(params.prompt[0].text)
        },
        sessions,
        sequence,
      )
      modifyTransport?.(channel, s)
      return channel
    },
  })
  t.after(() => runtime.close())
  const turn = (text, overrides = {}) => {
    const ref = { messageID: `message-${messages.length}`, token: `token-${messages.length}` }
    messages.push({ id: ref.messageID, type: "user", text, metadata: { agyAdmission: ref } })
    return runtime.turn({
      sessionID: "chat",
      ...ref,
      cwd,
      model: chat.model,
      agent: chat.agent,
      signal: new AbortController().signal,
      emit: (line) => lines.push(line),
      ...overrides,
    })
  }
  function reconfigure(model, effort) {
    session.update({
      sessionId: session.id,
      update: {
        sessionUpdate: "config_option_update",
        configOptions: [
          { id: "model", type: "select", currentValue: model, options: session.options("model") },
          { id: "thought_level", type: "select", currentValue: effort, options: session.options("thought_level") },
        ],
      },
    })
  }
  function invalidateQuota() {
    const update = session.update.bind(session)
    session.update = (params) => {
      if (params.update.content?.text?.startsWith("### Quota")) params.update.content.text = "quota unavailable"
      update(params)
    }
  }
  return { runtime, chat, turn, events, sent, offered, lines, ctx, reconfigure, saved, invalidateQuota }
}

const grants = (saved) => Array.from(saved.values()).filter((value) => value?.persistent || value?.until)
const remember = (field) => field.options.find((o) => o.label.includes("Remember"))?.value

function imageFixture(t) {
  const { cwd } = profileProject(t)
  const messages = [],
    reports = [],
    files = [],
    reads = []
  const api = setup(t, undefined, undefined, undefined, { cwd, messages })
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
    "base64",
  )
  function job(name, count = 1) {
    const path = join(cwd, name)
    const id = `image_${reports.length}`
    const names = Array.from({ length: count }, (_, i) => path + (i ? `-${i}` : "") + ".png")
    const saved = count === 1 ? `image: ${names[0]}` : `${count} images: ${names.join(", ")}`
    const text = `<background-result kind="image" id="${id}" state="completed">\nImage request finished. Saved ${saved} (example/offline).\n</background-result>`
    const call = {
      type: "tool",
      id: "agy_" + String(reports.length).padStart(32, "0"),
      name: "generate_image",
      state: {
        status: "completed",
        input: { path: name + ".jpg" },
        metadata: { jobID: id, path, model: "example/offline" },
      },
    }
    const assistant = { type: "assistant", model: api.chat.model, content: [call], finish: "tool-calls" }
    const report = { id: `notice-${id}`, jobID: id, source: "generate_image", state: "completed", text }
    const notice = {
      type: "synthetic",
      id: report.id,
      text,
      metadata: { path, jobID: id, source: report.source, state: report.state },
    }
    messages.push(assistant, notice)
    reports.push(report)
    return { call, assistant, report, notice, names }
  }
  async function run(allow) {
    api.ctx.permission = {
      async assert(input) {
        reads.push(input)
        return allow?.(input)
      },
    }
    const host = { imageReports: reports, preview: (batch) => files.push(...batch) }
    await api.turn("after the images", { host, reports })
    assert.equal(api.sent.length, 1)
    assert.doesNotMatch(JSON.stringify(api.events), /iVBORw0KGgo|data:image\/png/)
    return files.map((f) => f.name)
  }
  return { job, run, cwd, png, reads, files, messages, chat: api.chat }
}

test("image preview follows the actual format and numbered Code Mode outputs, once per file", async (t) => {
  const { job, run, png, files, reads } = imageFixture(t)
  const { call, assistant, names } = job("my drawing", 3)
  assistant.content = [
    {
      ...call,
      name: "execute",
      state: { status: "completed", metadata: { toolCalls: [{ tool: call.name, ...call.state }] } },
    },
  ]
  writeFileSync(names[0], png)
  writeFileSync(names[2], png)
  assert.deepEqual(await run(), ["my drawing.png", "my drawing-2.png"])
  assert.ok(
    files.every(
      (f) => f.type === "file" && f.mime === "image/png" && f.uri === `data:image/png;base64,${png.toString("base64")}`,
    ),
  )
  assert.ok(
    reads.some(
      (r) =>
        r.sessionID === "chat" && r.agent === "build" && r.action === "read" && r.resources[0] === "my drawing.png",
    ),
  )
})

test("image preview requires a matching AGY tool and stored completion, never a lookalike or another directory", async (t) => {
  const { job, run, png, reads } = imageFixture(t)
  for (const [name, change] of [
    [
      "user",
      (r) => {
        r.notice.type = "user"
      },
    ],
    [
      "different",
      (r) => {
        r.call.state.metadata.jobID = "image_unrelated"
      },
    ],
    [
      "wrong-prefix",
      (r) => {
        r.notice.metadata.path += "-other"
      },
    ],
    [
      "wrong-text-id",
      (r) => {
        r.notice.text = r.report.text = r.report.text.replace(r.report.jobID, "image_wrong")
      },
    ],
    [
      "edited",
      (r) => {
        r.notice.text += "extra"
      },
    ],
    [
      "cancelled",
      (r) => {
        r.notice.metadata.state = "cancelled"
      },
    ],
    [
      "failed",
      (r) => {
        r.call.state.status = "error"
      },
    ],
    [
      "other",
      (r) => {
        r.assistant.model = { providerID: "other" }
      },
    ],
    [
      "hosted",
      (r) => {
        r.call.executed = true
      },
    ],
    [
      "different-output",
      (r) => {
        r.call.state.input.path = "unrelated.png"
      },
    ],
    [
      "wrong-default",
      (r) => {
        r.call.state.input.path = undefined
      },
    ],
  ]) {
    const row = job(name)
    change(row)
    writeFileSync(row.names[0], png)
  }
  const external = profileProject(t).cwd
  const outside = job("../" + basename(external) + "/external")
  writeFileSync(outside.names[0], png)
  writeFileSync(job("real").names[0], png)
  assert.deepEqual(await run(), ["real.png"])
  assert.deepEqual(
    reads.map((r) => r.resources),
    [["real.png"]],
  )
})

test("image preview does not reopen a consumed job or a file replaced after the completion notice", async (t) => {
  const { job, run, png, messages } = imageFixture(t)
  const old = job("old")
  messages.push({ ...old.notice, id: "repeated" })
  old.report.id = "repeated"
  writeFileSync(old.names[0], png)
  const stale = job("predates-job")
  stale.assistant.time = { created: Date.now() + 5000 }
  writeFileSync(stale.names[0], png)
  const changed = job("overwritten")
  changed.notice.time = { created: Date.now() - 5000 }
  writeFileSync(changed.names[0], png)
  writeFileSync(job("new").names[0], png)
  assert.deepEqual(await run(), ["new.png"])
})

test("image preview checks the final path when the stem is the project directory itself", async (t) => {
  const { job, run, png, cwd } = imageFixture(t)
  const sibling = job("../" + basename(cwd))
  writeFileSync(sibling.names[0], png, { flag: "wx" })
  t.after(() => rmSync(sibling.names[0]))
  writeFileSync(job("valid").names[0], png)
  assert.deepEqual(await run(), ["valid.png"])
})

test("image preview discards even buffered files if the active agent changes during authorization", async (t) => {
  const { job, run, png, chat } = imageFixture(t)
  for (const file of job("multiple", 2).names) writeFileSync(file, png)
  assert.deepEqual(
    await run(({ resources }) => {
      if (resources[0] === "multiple-1.png") chat.agent = "plan"
    }),
    [],
  )
})

test("image preview skips images already shown by read and limits each batch to 16", async (t) => {
  const { job, run, png, messages } = imageFixture(t)
  const { names } = job("many", 18)
  for (const file of names) writeFileSync(file, png)
  messages.push({
    type: "assistant",
    content: [
      {
        type: "tool",
        name: "read",
        state: {
          status: "completed",
          input: { path: names[0] },
          content: [{ type: "file", mime: "image/png", uri: `data:image/png;base64,${png.toString("base64")}` }],
        },
      },
    ],
  })
  const shown = await run()
  assert.equal(shown.length, 16)
  assert.equal(shown[0], "many-1.png")
  assert.equal(shown.at(-1), "many-16.png")
})

test("image preview drops links, replaced, denied, oversized and disguised files without losing the answer", async (t) => {
  const { job, run, png, cwd } = imageFixture(t)
  const source = join(cwd, "source.png")
  writeFileSync(source, png)
  symlinkSync(source, job("symlink").names[0])
  linkSync(source, job("hardlink").names[0])
  writeFileSync(job("wrong-format").names[0], Buffer.from("not an image"))
  const large = job("large").names[0]
  writeFileSync(large, png)
  truncateSync(large, 20 * 1024 * 1024 + 1)
  const swapped = job("swap").names[0]
  writeFileSync(swapped, png)
  writeFileSync(job("deny").names[0], png)
  writeFileSync(job("valid").names[0], png)
  assert.deepEqual(
    await run(({ resources: [resource] }) => {
      if (resource === "deny.png") throw Error("denied")
      if (resource === "swap.png") {
        rmSync(swapped)
        writeFileSync(swapped, png)
      }
    }),
    ["valid.png"],
  )
})

test("restore menu uses bounded single-line labels and opens the original session by ID", async (t) => {
  const a = setup(
    t,
    (field) => {
      if (field.title.includes("Project settings")) return "yes"
      assert.equal(field.options[1].label, "会话 👩‍💻 示例")
      assert.equal(field.options[2].label, "other")
      assert.ok(field.options[3].label.length <= 160 && field.options[3].label.isWellFormed())
      return field.options[1].value
    },
    undefined,
    (channel) => {
      const send = channel.request
      channel.request = (method, ...rest) =>
        method === "session/list"
          ? {
              sessions: [
                { sessionId: "previous", cwd: process.cwd(), title: "\x1b[31m会\u200b话\n👩‍💻\t示例\u202e" },
                { sessionId: "other", cwd: process.cwd(), title: "\u200b\t" },
                { sessionId: "long", cwd: process.cwd(), title: "字" + "😀".repeat(180) },
              ],
            }
          : send(method, ...rest)
    },
  )
  await a.runtime.manage({ sessionID: "chat", action: "sessions" })
  assert.ok(a.events.some(([method, params]) => method === "session/load" && params.sessionId === "previous"))
})

function profileProject(t) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "agy-profile-")))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const file = join(cwd, ".agents/agents/opencode-host-v1.md")
  function install() {
    mkdirSync(join(cwd, ".agents/agents"), { recursive: true })
    writeFileSync(file, execFileSync(process.execPath, ["host-profile.mjs"]), { flag: "wx" })
  }
  return { cwd, file, install }
}

test("compactHost validates before starting ACP and never creates or follows a workspace role", async (t) => {
  const { cwd, file } = profileProject(t)
  const a = setup(t, remember, undefined, undefined, { cwd })
  a.ctx.options = { compactHost: "true" }
  await assert.rejects(a.turn("invalid"), /compactHost.*boolean/)
  a.ctx.options.compactHost = true
  await assert.rejects(a.turn("no bridge"), /opencode_host/)
  a.ctx.tool = { list: async () => [] }
  await assert.rejects(a.runtime.warm("chat"), /opencode-host-v1/)
  await assert.rejects(a.turn("missing"), /opencode-host-v1/)
  assert.equal(existsSync(join(cwd, ".agents")), false)
  mkdirSync(join(cwd, ".agents/agents"), { recursive: true })
  const other = join(cwd, "another.md")
  writeFileSync(other, execFileSync(process.execPath, ["host-profile.mjs"]))
  symlinkSync(other, file)
  await assert.rejects(a.turn("linked"), /opencode-host-v1/)
  assert.equal(a.events.length, 0)
})

test("compactHost is limited to primary Build and Plan without an explicit mapping", async (t) => {
  if (!(await canListen(t))) return
  const project = profileProject(t)
  project.install()
  const starts = []
  const a = setup(t, remember, undefined, (_, s) => starts.push([s.ui.agent, !!s.ui.processPerSession]), {
    ...project,
    sessions: new Map(),
  })
  a.ctx.tool = { list: async () => [] }
  a.ctx.options = { compactHost: true, agents: { review: "auditor" } }
  await a.runtime.warm("chat")
  await a.turn("mode check")
  assert.match(a.lines.join(""), /mode: accept-edits/)
  a.chat.agent = "plan"
  await a.turn("mode check")
  assert.match(a.lines.join(""), /mode: plan/)
  assert.deepEqual(starts, [["opencode-host-v1", true]])
  a.chat.agent = "review"
  await a.turn("review")
  a.chat.agent = "explore"
  await a.turn("explore")
  a.chat.agent = "build"
  a.chat.parentID = "parent"
  await a.turn("child", { sessionID: "child", parent: "parent" })
  delete a.chat.parentID
  a.ctx.options.agents.build = "custom"
  await a.turn("custom")
  delete a.ctx.options.agents.build
  a.ctx.options.compactHost = false
  await a.turn("normal")
  assert.deepEqual(starts.slice(1), [
    ["auditor", false],
    [undefined, false],
    [undefined, false],
    ["custom", false],
    [undefined, false],
  ])
})

test("compactHost rechecks a changed template on a warm connection after consent", async (t) => {
  if (!(await canListen(t))) return
  const project = profileProject(t)
  project.install()
  const a = setup(t, remember, undefined, undefined, project)
  a.ctx.tool = { list: async () => [] }
  a.ctx.options.compactHost = true
  await a.turn("accepted")
  writeFileSync(project.file, "modified")
  await assert.rejects(a.turn("blocked"), /opencode-host-v1/)
  assert.deepEqual(a.sent, ["accepted"])
  assert.equal(a.offered.length, 1)
})

for (const boundary of ["initialize", "session/new", "session/set_config_option"]) {
  test(`compactHost stops if its role disappears during ${boundary}`, async (t) => {
    if (!(await canListen(t))) return
    const project = profileProject(t)
    project.install()
    let removed = false
    const a = setup(
      t,
      remember,
      undefined,
      (channel) => {
        const send = channel.request.bind(channel)
        channel.request = async (method, ...args) => {
          const result = await send(method, ...args)
          if (!removed && method === boundary) {
            rmSync(project.file)
            removed = true
          }
          return result
        }
      },
      { ...project, sessions: new Map() },
    )
    a.ctx.tool = { list: async () => [] }
    a.ctx.options = { compactHost: true }
    await assert.rejects(a.turn("blocked"), /opencode-host-v1/)
    assert.ok(removed)
    assert.deepEqual(a.sent, [])
    assert.ok(a.events.some(([m]) => m === "closed"))
    if (boundary === "initialize") assert.ok(!a.events.some(([m]) => m === "session/new"))
    project.install()
    await a.turn("retry")
    assert.equal(a.events.filter(([m]) => m === "initialize").length, 2)
    if (boundary === "session/new") assert.ok(!a.events.some(([m]) => m === "session/load"))
    assert.deepEqual(a.sent, ["retry"])
  })
}

test("automatic resume and fork only reuse transcripts with the same explicit CLI agent", async (t) => {
  const messages = []
  const a = setup(t, remember, undefined, undefined, { messages, sessions: new Map() })
  a.ctx.options = { agents: { build: "private-role-a" } }
  await a.turn("first")
  messages.push({ type: "assistant", model: a.chat.model, content: [{ type: "text", text: "first reply" }] })
  a.runtime.close("chat")
  await a.turn("second")
  messages.push({ type: "assistant", model: a.chat.model, content: [{ type: "text", text: "second reply" }] })
  a.ctx.options.agents.build = "private-role-b"
  a.chat.fork = { sessionID: "chat" }
  await a.turn("fork", { sessionID: "branch" })
  assert.match(JSON.stringify(promptContext(a).history ?? {}), /second reply/)
  delete a.chat.fork
  await a.turn("switch")
  delete a.ctx.options.agents.build
  await a.turn("default")
  assert.deepEqual(
    a.events.filter(([m]) => ["session/new", "session/load", "session/fork"].includes(m)).map(([m]) => m),
    ["session/new", "session/load", "session/new", "session/new", "session/new"],
  )
  assert.doesNotMatch(JSON.stringify([...a.saved.values()]), /private-role/)
})

test("profile changes rebuild from visible history, retaining external Plan even across reload", async (t) => {
  if (!(await canListen(t))) return
  const project = profileProject(t)
  project.install()
  const { createPool } = await import("../src/session/pool.mjs")
  const shared = { ...project, messages: [], pool: createPool(), sessions: new Map() }
  const a = setup(
    t,
    remember,
    undefined,
    (transport) => {
      const send = transport.request.bind(transport)
      transport.request = (m, p, apply) =>
        send(m, p, (result) => {
          if (m === "session/new") result.configOptions.find((o) => o.id === "mode").currentValue = "plan"
          apply?.(result)
        })
    },
    shared,
  )
  a.ctx.options = {}
  a.ctx.tool = { list: async () => [] }
  await a.turn("early task")
  shared.messages.push({
    type: "assistant",
    model: a.chat.model,
    content: [{ type: "text", text: "AGY: early answer" }],
  })
  a.runtime.suspend()
  const b = setup(t, remember, a.saved, undefined, shared)
  b.ctx.options = { compactHost: true }
  b.ctx.tool = a.ctx.tool
  await b.turn("mode check")
  assert.match(b.lines.join(""), /mode: plan/)
  assert.ok(
    b.events.some(([m]) => m === "session/new"),
    "must not adopt the old ACP process",
  )
  assert.match(JSON.stringify(promptContext(b).history), /early task/)
  b.runtime.close("chat")
  await b.turn("mode check")
  b.ctx.options.compactHost = false
  await b.turn("mode check")
  assert.deepEqual(
    b.events.filter(([m]) => ["session/new", "session/load"].includes(m)).map(([m]) => m),
    ["session/new", "session/load", "session/new"],
  )
  assert.deepEqual(
    b.lines.filter((line) => line.startsWith("mode: ")),
    ["mode: plan", "mode: plan", "mode: plan"],
  )
})

test("a reconnected peer without Plan cannot silently drop a saved external restriction", async (t) => {
  const a = setup(t, remember, undefined, (transport) => {
    const send = transport.request.bind(transport)
    transport.request = (m, p, apply) =>
      send(m, p, (result) => {
        const mode = result.configOptions?.find((o) => o.id === "mode")
        if (m === "session/new") mode.currentValue = "plan"
        if (m === "session/load") mode.options = mode.options.filter((o) => o.value !== "plan")
        apply?.(result)
      })
  })
  await a.turn("first")
  a.runtime.close("chat")
  await assert.rejects(a.turn("blocked"), /Plan/)
  assert.deepEqual(a.sent, ["first"])
})

test("a local external Plan is reconfirmed after a serial restore changes the conversation binding", async (t) => {
  let count = 0
  const a = setup(t, previous, undefined, (channel) => {
    const request = channel.request.bind(channel)
    channel.request = (method, params, apply) =>
      request(method, params, (result) => {
        if (method === "session/load" && ++count === 1) {
          result.configOptions.find((o) => o.id === "mode").currentValue = "plan"
        }
        apply?.(result)
      })
  })
  for (const sessionID of ["chat", "other"]) {
    await a.runtime.manage({ sessionID, action: "sessions" })
    a.runtime.close(sessionID)
  }
  await a.turn("mode check")
  assert.match(a.lines.join(""), /mode: plan/)
})

test("a compact native fork cannot copy the parent into a differently configured role", async (t) => {
  if (!(await canListen(t))) return
  const project = profileProject(t)
  project.install()
  const messages = []
  const a = setup(t, remember, undefined, undefined, { ...project, messages, sessions: new Map() })
  a.ctx.options = { compactHost: true }
  a.ctx.tool = { list: async () => [] }
  await a.turn("parent")
  messages.push({ type: "assistant", model: a.chat.model, content: [{ type: "text", text: "AGY: parent" }] })
  a.chat.fork = { sessionID: "chat" }
  await a.turn("same", { sessionID: "same" })
  a.ctx.options.agents = { build: "my-agent" }
  await a.turn("other", { sessionID: "other" })
  assert.deepEqual(
    a.events.filter(([m]) => ["session/new", "session/fork"].includes(m)).map(([m]) => m),
    ["session/new", "session/fork", "session/new"],
  )
  assert.match(JSON.stringify(promptContext(a).history), /AGY: parent/)
})

for (const branch of ["same profile", "switched profile", "no fork support", "pending AGY compaction"]) {
  test(`external Plan on a compact parent survives a fork: ${branch}`, async (t) => {
    if (!(await canListen(t))) return
    const project = profileProject(t)
    project.install()
    const messages = []
    let parent
    const a = setup(
      t,
      remember,
      undefined,
      (transport, session) => {
        parent ??= session
        const send = transport.request.bind(transport)
        transport.request = (m, p, apply) =>
          send(m, p, (result) => {
            if (m === "session/new" && !messages.some((m) => m.type === "assistant")) {
              result.configOptions.find((o) => o.id === "mode").currentValue = "plan"
            }
            apply?.(result)
          })
      },
      { ...project, messages, sessions: branch === "no fork support" ? undefined : new Map() },
    )
    a.ctx.options = { compactHost: true }
    a.ctx.tool = { list: async () => [] }
    await a.turn("parent")
    messages.push({ type: "assistant", model: a.chat.model, content: [{ type: "text", text: "AGY: parent" }] })
    if (branch === "pending AGY compaction") peerEvent(parent, "unsynchronized")
    a.chat.fork = { sessionID: "chat" }
    a.ctx.options.compactHost = branch !== "switched profile"
    await a.turn("mode check", { sessionID: "branch" })
    assert.deepEqual(
      a.lines.filter((line) => line.startsWith("mode: ")),
      ["mode: plan"],
    )
    assert.equal(a.events.filter(([m]) => m === "session/fork").length, branch === "same profile" ? 1 : 0)
  })
}

for (const scenario of [
  "latest",
  "older",
  "unfinished",
  "expired",
  "no cursor",
  "other connection",
  "revoked",
  "before answer",
]) {
  test(`native fork: ${scenario} parent history`, async (t) => {
    const sessions = new Map()
    const a = setup(t, remember, undefined, undefined, { sessions })
    await a.turn("parent")
    const link = [...a.saved.values()].find((row) => row?.cursor === "message-0")
    if (scenario === "older") await a.turn("future")
    if (scenario === "unfinished") link.submitted = "partial"
    if (scenario === "expired") sessions.clear()
    if (scenario === "no cursor") delete link.cursor
    if (scenario === "other connection") link.connection = "old"
    if (scenario === "revoked") link.generation = "old"
    const read = a.ctx.session.context
    a.ctx.session.context = async () => {
      const rows = await read()
      if (scenario === "before answer") return [rows[0], rows.at(-1)]
      return [
        rows[0],
        { type: "assistant", model: a.chat.model, content: [{ type: "text", text: "AGY: parent" }] },
        ...rows.slice(scenario === "older" ? 2 : 1),
      ]
    }
    a.chat.fork = { sessionID: "chat" }
    await a.turn("child", { sessionID: "branch" })
    const forks = a.events.filter(([m]) => m === "session/fork")
    assert.deepEqual(
      forks.map(([, p]) => p.sessionId),
      ["latest", "expired"].includes(scenario) ? ["fake-1"] : [],
    )
    const payload = a.events.at(-1)[1]
    const { history, environment } = JSON.parse(payload.prompt[1].text.split("\n").at(-1))
    if (scenario === "latest") {
      assert.equal(environment, undefined)
      assert.equal(history, undefined)
      assert.deepEqual(sessions.get("fake-1"), ["parent"])
      assert.deepEqual(sessions.get(payload.sessionId), ["parent", "child"])
      await a.turn("more", { sessionID: "branch" })
      assert.equal(a.events.filter(([m]) => m === "session/fork").length, 1)
      assert.deepEqual(sessions.get(payload.sessionId), ["parent", "child", "more"])
    } else {
      assert.equal(environment.cwd, process.cwd())
      assert.equal(a.events.filter(([m]) => m === "session/new").length, 2)
      if (scenario === "before answer") assert.equal(history, undefined)
      else
        assert.deepEqual(
          history.messages.map((m) => m.text),
          ["parent", "AGY: parent"],
        )
    }
  })
}

test("a local fork card, interrupted answer or unfinished text cannot establish a copied parent reply", async (t) => {
  const notice = { type: "synthetic", description: "Fork notice", text: "<fork-notice>local</fork-notice>" }
  const answer = {
    type: "assistant",
    model: { providerID: "agy-agent", id: "current" },
    time: { completed: 100 },
    finish: "stop",
    content: [{ type: "text", text: "future" }],
  }
  const card = {
    ...answer,
    content: [
      {
        type: "tool",
        name: "agy_tool",
        executed: true,
        id: "agy_view_" + "a".repeat(32),
        state: { status: "completed" },
      },
    ],
  }
  for (const copied of [
    [notice, card],
    [card],
    [notice, answer],
    [{ ...answer, time: { created: 10 } }],
    [{ ...answer, finish: "error" }],
    [{ ...answer, finish: "tool-calls" }, notice, card],
    [{ ...answer, native: { answeredMessageIDs: ["unrelated"] } }],
  ]) {
    const messages = []
    const a = setup(t, remember, undefined, undefined, { sessions: new Map(), messages })
    await a.turn("parent")
    messages.push(...copied)
    a.chat.fork = { sessionID: "chat" }
    await a.turn("child", { sessionID: "branch" })
    assert.equal(a.events.filter(([m]) => m === "session/fork").length, 0)
    assert.equal(a.events.filter(([m]) => m === "session/new").length, 2)
    if (copied[0].finish === "error" || copied[0].time?.created) {
      assert.doesNotMatch(a.events.at(-1)[1].prompt[1].text, /future/)
    }
  }
})

test("a parent advancing during an ACP fork discards the stale clone before sending", async (t) => {
  const messages = [],
    sessions = new Map()
  const a = setup(
    t,
    remember,
    undefined,
    (channel) => {
      const send = channel.request.bind(channel)
      channel.request = async (method, params, apply) => {
        const result = await send(method, params, apply)
        if (method === "session/fork") {
          const [key, row] = [...a.saved.entries()].find(([, value]) => value?.cursor === "message-0")
          a.saved.set(key, { ...row, cursor: "advanced" })
        }
        return result
      }
    },
    { messages, sessions },
  )
  await a.turn("parent")
  messages.push({ type: "assistant", model: a.chat.model, finish: "stop", content: [{ type: "text", text: "done" }] })
  a.chat.fork = { sessionID: "chat" }
  await a.turn("child", { sessionID: "branch" })
  assert.deepEqual(sessions.get("fork-2"), ["parent"])
  assert.deepEqual(sessions.get(a.events.at(-1)[1].sessionId), ["child"])
})

test("custom child sessions use their mapped CLI agent and native permission mode without a billing form", async (t) => {
  const a = setup(
    t,
    () => "no",
    undefined,
    (_, s) => assert.equal(s.ui.agent, "security-review"),
  )
  a.ctx.options = { agents: { reviewer: "security-review" } }
  a.chat.agent = "reviewer"
  a.chat.parentID = "parent"
  await a.turn("mode check", { baseInstructions: "Review", parent: "parent" })
  assert.match(a.lines.join(""), /mode: default/)
  assert.equal(a.offered.length, 0)
  assert.deepEqual(a.sent, ["mode check"])
  assert.deepEqual(
    a.events.filter(([m]) => m === "session/prompt").map(([, p]) => p.prompt[0].text),
    ["mode check"],
  )
})

test("Explore and edit-denied custom children use Plan even when Build accepts edits", async (t) => {
  for (const agent of ["explore", "reader"]) {
    const a = setup(t)
    a.chat.agent = agent
    a.chat.parentID = "parent"
    await a.turn("mode check", { readOnly: agent === "reader", parent: "parent" })
    assert.match(a.lines.join(""), /mode: plan/)
  }
})

test("idle children close fifteen seconds after their last follow-up; primary sessions keep thirty minutes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const minute = 60_000
  const primary = setup(t),
    child = setup(t)
  child.chat.parentID = "parent"
  const askChild = (text) => child.turn(text, { parent: "parent" })
  const closed = (a) => a.events.some(([m]) => m === "closed")
  await primary.turn("main")
  await askChild("first")
  t.mock.timers.tick(10_000)
  await askChild("follow-up")
  assert.match(child.lines.join(""), /first\|follow-up/)
  t.mock.timers.tick(14_999)
  assert.equal(closed(child), false)
  t.mock.timers.tick(1)
  assert.equal(closed(child), true)
  t.mock.timers.tick(30 * minute - 25_001)
  assert.equal(closed(primary), false)
  t.mock.timers.tick(1)
  assert.equal(closed(primary), true)
})

test("child retirement respects the configured limit and an explicit idle hint", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const a = setup(t)
  a.chat.parentID = "lead"
  const send = () => a.turn("child", { parent: "lead" })
  const closed = () => a.events.filter(([m]) => m === "closed").length
  for (const childIdleMs of [999, 300_001, 1000.1, "1000", null]) {
    a.ctx.options.childIdleMs = childIdleMs
    await assert.rejects(send(), /childIdleMs/)
  }
  a.ctx.options.childIdleMs = 20_000
  await send()
  t.mock.timers.tick(19_999)
  assert.equal(closed(), 0)
  t.mock.timers.tick(1)
  assert.equal(closed(), 1)
  await send()
  assert.equal(a.events.filter(([m]) => m === "session/load").length, 1)
  a.runtime.retireChild("chat")
  t.mock.timers.tick(1_999)
  assert.equal(closed(), 1)
  t.mock.timers.tick(1)
  assert.equal(closed(), 2)
})

test("prewarming initializes once and the first prompt supplies its own negotiated role", async (t) => {
  const a = setup(t, assert.fail, undefined, (channel) => {
    const send = channel.request.bind(channel)
    channel.request = async (...args) => {
      const result = await send(...args)
      if (args[0] === "initialize") result.agentCapabilities._meta = { antigravity: { systemPrompt: { append: true } } }
      return result
    }
  })
  await a.runtime.warm("chat")
  assert.deepEqual(a.events, [])
  a.ctx.options = {}
  a.chat.parentID = "parent"
  await a.runtime.warm("chat")
  assert.deepEqual(a.events, [])
  delete a.chat.parentID
  await Promise.all([a.runtime.warm("chat"), a.runtime.warm("chat")])
  assert.deepEqual(
    a.events.map(([m]) => m),
    ["initialize"],
  )
  await a.turn("first", { baseInstructions: "Role" })
  assert.equal(a.events.filter(([m]) => m === "initialize").length, 1)
  assert.equal(a.events.find(([m]) => m === "session/new")[1]._meta.antigravity.systemPrompt.append, "Role")
  assert.deepEqual(a.sent, ["first"])
})

function assertReplyDefaults(guide) {
  assert.match(guide, /requested format/i)
  assert.match(guide, /short paragraphs.*flat lists/i)
  assert.match(guide, /Markdown headings/i)
  assert.match(guide, /bold only key phrases/i)
  assert.match(guide, /backticks sparingly.*code.*commands/i)
}

test("without host tools, reply defaults travel once and leave the requested format and role intact", async (t) => {
  const a = setup(t)
  const options = { baseInstructions: "Return JSON only." }
  const text = 'Keep **bold** and `code` in the "message" field.'
  await a.turn(text, options)
  const prompt = a.events.at(-1)[1].prompt
  assert.equal(prompt[0].text, text)
  assertReplyDefaults(prompt[1].text)
  assert.doesNotMatch(prompt[1].text, /opencode_host|call_mcp_tool/)
  assert.equal(prompt[2].text, "OpenCode agent instructions:\nReturn JSON only.")
  await a.turn("continue", options)
  const next = a.events.at(-1)[1].prompt[1].text
  assert.doesNotMatch(next, /backticks|Markdown headings/i)
  assert.match(next, /Apply project rules/)
})

test("new, restored and forked ACP sessions append stable bridge rules once, separately from live permissions", async (t) => {
  if (!(await canListen(t))) return
  const messages = []
  const a = setup(
    t,
    remember,
    undefined,
    (channel) => {
      const send = channel.request.bind(channel)
      channel.request = async (...args) => {
        const result = await send(...args)
        if (args[0] === "initialize")
          result.agentCapabilities._meta = { antigravity: { systemPrompt: { append: true } } }
        return result
      }
    },
    { messages, sessions: new Map() },
  )
  a.ctx.tool = { list: async () => [] }
  const options = { baseInstructions: "User role", host: { tools: { subagent: {} } } }
  await a.turn("first", options)
  await a.turn("follow", options)
  a.runtime.close("chat")
  await a.turn("restored", options)
  messages.push({ type: "assistant", model: a.chat.model, finish: "stop", content: [{ type: "text", text: "done" }] })
  a.chat.fork = { sessionID: "chat" }
  await a.turn("branch", { ...options, sessionID: "child" })
  const opens = a.events.filter(([method]) => ["session/new", "session/load", "session/fork"].includes(method))
  assert.deepEqual(
    opens.map(([method]) => method),
    ["session/new", "session/load", "session/fork"],
  )
  for (const [, params] of opens) {
    const append = params._meta.antigravity.systemPrompt.append
    assert.match(append, /^User role/)
    assertReplyDefaults(append)
    assert.equal(append.match(/call_mcp_tool/g)?.length, 1)
    assert.match(append, /150–200/)
    assert.match(append, /userMessages/)
    assert.doesNotMatch(append, /list_helpers|subagent|Read-only/)
  }
  const prompts = a.events.filter(([method]) => method === "session/prompt").map(([, p]) => p.prompt[1].text)
  for (const block of prompts) assert.doesNotMatch(block, /call_mcp_tool|150–200|User role|backticks/)
  for (const block of prompts.slice(1)) assert.ok(block.length < 300, block)
})

test("peers without system append still receive the bridge protocol and the role as task context", async (t) => {
  if (!(await canListen(t))) return
  const a = setup(t, remember)
  a.ctx.tool = { list: async () => [] }
  const options = { baseInstructions: "User role", host: { tools: { read: {} } } }
  await a.turn("read", options)
  const prompt = a.events.at(-1)[1].prompt
  assert.match(prompt[1].text, /call_mcp_tool/)
  assertReplyDefaults(prompt[1].text)
  assert.doesNotMatch(prompt[1].text, /list_helpers|subagent/)
  assert.match(prompt[2].text, /User role/)
  await a.turn("more", options)
  const next = a.events.at(-1)[1].prompt
  assert.doesNotMatch(next[1].text, /call_mcp_tool|toolSignatures|backticks/)
  assert.match(next[1].text, /opencode_host/)
  assert.match(next[2].text, /User role/)
})

test("a prompt arriving during warmup waits for the same connection", async (t) => {
  const started = Promise.withResolvers(),
    release = Promise.withResolvers()
  const a = setup(t, assert.fail, undefined, (channel) => {
    const send = channel.request.bind(channel)
    channel.request = async (...args) => {
      if (args[0] === "initialize") {
        started.resolve()
        await release.promise
      }
      return send(...args)
    }
  })
  a.ctx.options = {}
  const warm = a.runtime.warm("chat")
  await started.promise
  const first = a.turn("first")
  await tick()
  release.resolve()
  await Promise.all([first, warm])
  assert.deepEqual(a.sent, ["first"])
  assert.equal(a.events.filter(([m]) => m === "initialize").length, 1)
})

test("unused warmup expires after a minute, and cannot outlive plugin cleanup", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const a = setup(t)
  a.ctx.options = {}
  await a.runtime.warm("chat")
  t.mock.timers.tick(59_999)
  assert.deepEqual(
    a.events.map(([m]) => m),
    ["initialize"],
  )
  t.mock.timers.tick(1)
  assert.deepEqual(
    a.events.map(([m]) => m),
    ["initialize", "closed"],
  )
  const late = a.runtime.warm("chat")
  a.runtime.suspend()
  await late
  assert.equal(a.events.length, 2)
})

test("reload adopts the same ACP and bridge with the new runtime's tools, permissions and view", async (t) => {
  if (!(await canListen(t))) return
  const { createPool } = await import("../src/session/pool.mjs")
  const shared = { pool: createPool(), messages: [] }
  const storage = new Map()
  let mcp
  function reload(label) {
    const a = setup(
      t,
      (field) => (field.title.includes("Project settings") ? "yes" : label === "new" ? "yes" : "no"),
      storage,
      (channel, session) => {
        const send = channel.request.bind(channel)
        channel.request = async (method, params, apply) => {
          if (method === "session/new") {
            mcp = client(params.mcpServers[0])
            t.after(mcp.close)
          }
          if (params.prompt?.[0].text === "second") {
            const result = await mcp.call("git", { action: "status" })
            assert.deepEqual(JSON.parse(result.content[0].text), ["new.js"])
            const read = await session.fs("fs/read_text_file", { sessionId: session.id, path: "package.json" })
            assert.equal(JSON.parse(read.content).name, "opencode-agyvora")
          }
          return send(method, params, apply)
        }
      },
      shared,
    )
    a.ctx.tool = { list: async () => [] }
    a.ctx.vcs = { get: async () => ({}), status: async () => ({ data: [`${label}.js`] }) }
    a.ctx.permission = {
      assert: async () => {
        assert.equal(label, "new")
      },
    }
    return a
  }
  const a = reload("old")
  await a.turn("first", { host: { tools: { read: {} } } })
  a.runtime.suspend()
  assert.equal(shared.pool.size, 1)
  const b = reload("new")
  await b.turn("second", { host: { tools: { read: {} } } })
  assert.equal(shared.pool.size, 0)
  assert.match(b.lines.join(""), /AGY: first\|second/)
  assert.equal(JSON.parse(a.events.at(-1)[1].prompt[1].text.split("\n").at(-1)).environment, undefined)
  await b.turn("edit")
  assert.match(b.lines.join(""), /decision: allow/)
  assert.doesNotMatch(a.lines.join(""), /second/)
  assert.ok(!b.events.some(([m]) => ["initialize", "session/load", "session/new"].includes(m)))
})

for (const change of [
  "agent",
  "customizations",
  "role",
  "connection",
  "consent",
  "expiry",
  "forget",
  "lost",
  "legacy ACP",
  "locale",
]) {
  test(`reload releases a parked conversation on ${change}`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const { createPool } = await import("../src/session/pool.mjs")
    const pool = createPool()
    const shared = { pool, messages: [] }
    let first
    const a = setup(
      t,
      remember,
      undefined,
      (_, s) => {
        first = s
      },
      shared,
    )
    a.ctx.options = {}
    await a.turn("first")
    a.runtime.suspend()
    const b = setup(t, remember, a.saved, undefined, shared)
    b.ctx.options = {}
    if (change === "locale") b.ctx.options.locale = "zh-CN"
    if (change === "agent") b.ctx.options.agents = { build: "writer" }
    if (change === "customizations") b.ctx.options.defaultCustomizations = true
    if (change === "connection") b.ctx.integration.connection.active = async () => ({ method: "external", id: "other" })
    if (change === "consent") b.ctx.options.confirmProject = true
    if (change === "expiry") {
      t.mock.timers.tick(4_999)
      assert.equal(pool.size, 1)
      t.mock.timers.tick(1)
      assert.equal(pool.size, 0)
    }
    if (change === "forget") await b.runtime.manage({ action: "forget" })
    if (change === "lost") first.ui.lost(Error("closed"))
    if (change === "legacy ACP") Object.defineProperty(first, "compactions", { value: undefined })
    await b.turn("next", change === "role" ? { baseInstructions: "Changed" } : {})
    assert.equal(pool.size, 0)
    assert.equal(a.events.filter(([m]) => m === "closed").length, 1)
    assert.equal(b.events.filter(([m]) => m === "initialize").length, 1)
    if (change === "consent") assert.equal(b.offered.length, 1)
  })
}

for (const change of ["none", "agent", "customizations", "connection", "confirmation"]) {
  test(`warmup checks parked session compatibility before the first prompt: ${change}`, async (t) => {
    const { createPool } = await import("../src/session/pool.mjs")
    const shared = { pool: createPool(), messages: [] }
    const a = setup(t, assert.fail, undefined, undefined, shared)
    a.ctx.options = {}
    await a.turn("first", { baseInstructions: "Role" })
    a.runtime.suspend()
    const b = setup(t, assert.fail, a.saved, undefined, shared)
    b.ctx.options = {}
    if (change === "agent") b.ctx.options.agents = { build: "writer" }
    if (change === "customizations") b.ctx.options.defaultCustomizations = true
    if (change === "connection") b.ctx.integration.connection.active = async () => ({ method: "external", id: "other" })
    if (change === "confirmation") b.ctx.options.confirmProject = true
    await b.runtime.warm("chat")
    if (change === "none") {
      assert.equal(shared.pool.size, 1)
      await b.turn("second", { baseInstructions: "Role" })
      assert.match(b.lines.join(""), /AGY: first\|second/)
      assert.deepEqual(b.events, [])
    } else {
      assert.equal(shared.pool.size, 0)
      assert.equal(a.events.at(-1)[0], "closed")
      assert.deepEqual(
        b.events.map(([method]) => method),
        change === "confirmation" ? [] : ["initialize"],
      )
    }
  })
}

test("changed instructions reopen a conversation with the new role, preserving history", async (t) => {
  const a = setup(t)
  await a.turn("original", { baseInstructions: "Role A" })
  await a.turn("again", { baseInstructions: "Role B" })
  assert.equal(a.events.filter(([method]) => method === "session/load").length, 1)
  const prompt = a.events.at(-1)[1].prompt
  assert.match(JSON.stringify(prompt), /Role B/)
  assert.doesNotMatch(JSON.stringify(prompt), /Role A/)
})

test("environment deltas survive reconnect and refresh after a failed submission or a legacy link", async (t) => {
  const a = setup(t, remember, undefined, (channel) => {
    const send = channel.request.bind(channel)
    channel.request = async (method, params, apply) => {
      const result = await send(method, params, apply)
      return params.prompt?.[0]?.text === "interrupted" ? { stopReason: "max_tokens" } : result
    }
  })
  let branch = "private-work"
  a.ctx.permission = { assert: async () => true }
  a.ctx.vcs = { get: async () => ({ data: { branch: { current: branch } } }) }
  const environment = () => JSON.parse(a.events.at(-1)[1].prompt[1].text.split("\n").at(-1)).environment
  await a.turn("first")
  assert.equal(environment().branch, "private-work")
  assert.ok(!JSON.stringify([...a.saved.values()]).includes("private-work"))
  a.runtime.close("chat")
  await a.turn("restored")
  assert.equal(environment(), undefined)
  branch = "experiment"
  await assert.rejects(a.turn("interrupted"), /max_tokens/)
  assert.deepEqual(environment(), { branch: "experiment" })
  branch = "private-work"
  a.runtime.close("chat")
  await a.turn("retry")
  assert.equal(environment().branch, "private-work")
  await a.turn("confirmed")
  assert.equal(environment(), undefined)
  a.runtime.close("chat")
  delete [...a.saved.values()].find((row) => row.id === "fake-1").environmentDigests
  await a.turn("legacy")
  assert.equal(environment().cwd, process.cwd())
})

test("dynamic instructions deliver new notices once on a warm session and across reconnects", async (t) => {
  const a = setup(t)
  async function send(dynamicInstructions) {
    await a.turn("more", { baseInstructions: "Role A", dynamicInstructions })
    const prompt = a.events.at(-1)[1].prompt
    assert.equal(prompt[2].text, "OpenCode agent instructions:\nRole A")
    return JSON.parse(prompt[1].text.split("\n").at(-1))
  }
  assert.equal((await send([])).dynamicInstructions, undefined)
  assert.deepEqual((await send(["First"])).dynamicInstructions, ["First"])
  assert.equal((await send(["First"])).dynamicInstructions, undefined)
  assert.deepEqual((await send(["First", "Second"])).dynamicInstructions, ["Second"])
  assert.equal(a.events.filter(([m]) => m === "initialize").length, 1)
  assert.equal(a.events.filter(([m]) => m === "session/load").length, 0)
  a.runtime.close("chat")
  assert.equal((await send(["First", "Second"])).dynamicInstructions, undefined)
  assert.equal(a.events.filter(([m]) => m === "session/load").length, 1)
  const reset = await send(["Replacement"])
  assert.equal(reset.resetDynamicInstructions, true)
  assert.deepEqual(reset.dynamicInstructions, ["Replacement"])
  assert.equal((await send([])).resetDynamicInstructions, true)
  assert.ok(!JSON.stringify([...a.saved.values()]).includes("Replacement"))
})

test("unacknowledged instruction changes are resent after a failed turn", async (t) => {
  const a = setup(
    t,
    () => "yes",
    undefined,
    (channel) => {
      const send = channel.request.bind(channel)
      channel.request = async (method, params, apply) => {
        const result = await send(method, params, apply)
        return params.prompt?.[0]?.text === "interrupted" ? { stopReason: "max_tokens" } : result
      }
    },
  )
  const updates = { dynamicInstructions: ["Latest rules"] }
  await assert.rejects(a.turn("interrupted", updates), /max_tokens/)
  await a.turn("continue", updates)
  assert.match(a.events.at(-1)[1].prompt[1].text, /Latest rules/)
})

test("parallel AGY children have separate flows; cancelling one leaves its sibling active", async (t) => {
  const waiting = new Map(),
    cancelled = [],
    both = Promise.withResolvers()
  const a = setup(
    t,
    () => "yes",
    undefined,
    (channel) => {
      const send = channel.request.bind(channel)
      channel.request = (method, params, apply) => {
        const text = params.prompt?.[0].text
        if (!["alpha", "beta"].includes(text)) return send(method, params, apply)
        const done = Promise.withResolvers()
        waiting.set(text, done)
        channel.notify = () => {
          cancelled.push(text)
          done.resolve({ stopReason: "cancelled" })
        }
        if (waiting.size === 2) both.resolve()
        return done.promise
      }
    },
  )
  a.chat.agent = "general"
  a.chat.parentID = "parent"
  const pending = ["alpha", "beta"].map((sessionID) => a.turn(sessionID, { sessionID, parent: "parent" }))
  await Promise.race([both.promise, Promise.all(pending)])
  a.runtime.interrupt("alpha")
  assert.deepEqual(cancelled, ["alpha"])
  waiting.get("beta").resolve({ stopReason: "end_turn" })
  await Promise.all(pending)
})

test("an ACP authentication error in one task does not close an independent session", async (t) => {
  const a = setup(
    t,
    () => "yes",
    undefined,
    (channel) => {
      const send = channel.request.bind(channel)
      channel.request = async (method, params, apply) => {
        if (params.prompt?.[0].text === "failed") throw Object.assign(Error("login"), { code: -32000 })
        return send(method, params, apply)
      }
    },
  )
  a.ctx.options = {}
  await a.turn("one")
  await assert.rejects(a.turn("failed", { sessionID: "other" }), /login/)
  await a.turn("two")
  assert.match(a.lines.join(""), /AGY: one\|two/)
})

test("Build selects Accept edits after consent on new and restored sessions without granting a tool itself", async (t) => {
  const a = setup(t, (field) => (field.message.includes("example.js") ? "no" : previous(field)))
  await a.turn("edit")
  assert.match(a.offered[0].message, /Accept edits.*in this project.*Commands.*outside.*prompt/)
  assert.equal(a.events.find(([m]) => m === "permission")[1].optionId, "deny")
  const changed = a.events.findIndex(
    ([m, p]) => m === "session/set_config_option" && p.configId === "mode" && p.value === "accept-edits",
  )
  assert.ok(changed > 0 && changed < a.events.findIndex(([m]) => m === "session/prompt"))
  await a.turn("mode check")
  assert.match(a.lines.join(""), /mode: accept-edits/)
  assert.equal(a.events.filter(([m]) => m === "session/set_config_option").length, 1)
  await a.runtime.manage({ sessionID: "chat", action: "sessions" })
  a.runtime.close("chat")
  const before = a.lines.length
  await a.turn("mode check")
  assert.match(a.lines.slice(before).join(""), /mode: accept-edits/)
  const blocked = setup(t, () => "no")
  await assert.rejects(blocked.turn("blocked"))
  assert.deepEqual(blocked.events, [])
})

test("the retired mode action cannot open a picker or change Build permissions", async (t) => {
  const a = setup(t)
  await assert.rejects(a.runtime.manage({ sessionID: "chat", action: "mode" }), /Unknown/)
  assert.deepEqual(a.offered, [])
  assert.deepEqual(a.events, [])
})

for (const reason of ["lookup", "abort"]) {
  test(`early ${reason} failure does not affect a later input`, async (t) => {
    const a = setup(t)
    await a.turn("first")
    const get = a.ctx.session.get
    if (reason === "lookup")
      a.ctx.session.get = async () => {
        throw Error("lookup")
      }
    await assert.rejects(a.turn("early", reason === "abort" ? { signal: AbortSignal.abort() } : {}))
    a.ctx.session.get = get
    a.invalidateQuota()
    await a.turn("next")
    assert.deepEqual(a.sent, ["first", "next"])
    assert.equal(a.events.filter(([m, p]) => m === "session/prompt" && p.prompt[0].text === "/usage").length, 0)
  })
}

test("forgetting project consent requires confirmation again and leaves Build in Accept edits", async (t) => {
  const a = setup(t, remember)
  await a.turn("first")
  await a.runtime.manage({ action: "forget" })
  await a.turn("mode check")
  assert.equal(a.offered.length, 2)
  assert.match(a.lines.join(""), /mode: accept-edits/)
})

test("Plan is confirmed before work and managed Plan returns to Accept edits in Build", async (t) => {
  const a = setup(t)
  a.chat.agent = "plan"
  await a.turn("mode check")
  await a.turn("again")
  a.chat.agent = "build"
  await a.turn("mode check")
  const steps = a.events.filter(([m]) => ["session/set_config_option", "session/prompt"].includes(m))
  assert.deepEqual(
    steps.map(([, p]) => p.value ?? p.prompt[0].text),
    ["plan", "mode check", "again", "accept-edits", "mode check"],
  )
  assert.equal(a.events.filter(([m]) => m === "session/new").length, 1)
  assert.match(a.lines.join(""), /mode: plan.*mode: accept-edits/s)
})

test("Plan requires an unambiguous supported mode and refuses before usage if selection fails", async (t) => {
  for (const scenario of ["missing", "duplicated", "refused"]) {
    const a = setup(
      t,
      () => "yes",
      undefined,
      (channel) => {
        const send = channel.request.bind(channel)
        channel.request = (m, p, apply) =>
          send(m, p, (result) => {
            const mode = result.configOptions?.find((o) => o.id === "mode")
            if (mode && scenario === "missing") mode.options = mode.options.filter((o) => o.value !== "plan")
            if (mode && scenario === "duplicated") mode.options.push({ value: "plan", name: "Plan" })
            if (mode && scenario === "refused") mode.currentValue = "default"
            apply?.(result)
          })
      },
    )
    a.chat.agent = "plan"
    await assert.rejects(a.turn("blocked"), /Plan|confirm/)
    assert.equal(
      a.events.some(([m]) => m === "session/prompt"),
      false,
    )
  }
})

test("the managed Plan marker follows only the saved conversation across reconnect", async (t) => {
  let loaded = false
  const a = setup(t, previous, undefined, (channel) => {
    const send = channel.request.bind(channel)
    channel.request = (m, p, apply) =>
      send(m, p, (result) => {
        if (m === "session/load" && loaded) result.configOptions.find((o) => o.id === "mode").currentValue = "plan"
        if (m === "session/load") loaded = true
        if (m === "session/new") result.configOptions.find((o) => o.id === "mode").currentValue = "plan"
        apply?.(result)
      })
  })
  await a.runtime.manage({ sessionID: "chat", action: "sessions" })
  a.chat.agent = "plan"
  await a.turn("mode check")
  a.runtime.close("chat")
  a.chat.agent = "build"
  await a.turn("mode check")
  assert.match(a.lines.join(""), /mode: plan.*mode: accept-edits/s)
  await a.turn("mode check", { sessionID: "different" })
  assert.deepEqual(
    a.lines.filter((line) => line.startsWith("mode: ")),
    ["mode: plan", "mode: accept-edits", "mode: plan"],
  )
})

test("a failed Plan retirement cannot authorize edits after runtime replacement", async (t) => {
  const messages = []
  let leavePlan
  const transport = (channel, session) => {
    const request = channel.request.bind(channel)
    channel.request = (method, params, apply) =>
      request(method, params, (result) => {
        if (method === "session/load") result.configOptions.find((o) => o.id === "mode").currentValue = "plan"
        if (params.configId === "mode" && params.value === "plan") {
          leavePlan = () =>
            session.update({
              sessionId: session.id,
              update: {
                sessionUpdate: "config_option_update",
                configOptions: result.configOptions.map((o) =>
                  o.id === "mode" ? { ...o, currentValue: "default" } : o,
                ),
              },
            })
        }
        apply?.(result)
      })
  }
  const old = setup(t, remember, undefined, transport, { messages })
  old.chat.agent = "plan"
  await old.turn("mode check")
  const failed = Promise.withResolvers()
  old.ctx.storage.set = async () => {
    failed.resolve()
    throw Error("offline")
  }
  leavePlan()
  await failed.promise
  await tick()
  old.runtime.suspend()
  const next = setup(t, remember, old.saved, transport, { messages })
  await next.turn("mode check")
  assert.ok(next.events.some(([method]) => method === "session/load"))
  assert.match(next.lines.join(""), /mode: plan/)
  assert.ok(!next.events.some(([, params]) => params?.value === "accept-edits"))
})

for (const change of ["cancel", "disconnect", "external"]) {
  test(`reconnecting after ${change} restores only the mode the plugin still owns`, async (t) => {
    const controller = new AbortController()
    let mode = "default",
      notify
    const a = setup(t, previous, undefined, (channel, session) => {
      const send = channel.request.bind(channel)
      channel.request = async (m, p, apply) => {
        if (p.prompt?.[0]?.text === "interrupted task") {
          if (change === "disconnect") throw Error("offline")
          controller.abort()
          return { stopReason: "cancelled" }
        }
        return send(m, p, (result) => {
          const options = result.configOptions
          const field = options?.find((o) => o.id === "mode")
          if (field) {
            if (m === "session/load") field.currentValue = mode
            mode = field.currentValue
            notify = (value) => {
              mode = value
              session.update({
                sessionId: session.id,
                update: {
                  sessionUpdate: "config_option_update",
                  configOptions: options.map((o) => (o.id === "mode" ? { ...o, currentValue: value } : o)),
                },
              })
            }
          }
          apply?.(result)
        })
      }
    })
    await a.runtime.manage({ sessionID: "chat", action: "sessions" })
    if (change === "external") a.chat.agent = "plan"
    await a.turn("original")
    const link = () => [...a.saved.values()].find((value) => value?.id === "previous")
    const { cursor, digest } = link()
    if (change === "external") {
      notify("default")
      notify("plan")
    } else {
      a.chat.agent = "plan"
      const work = a.turn("interrupted task", { signal: controller.signal })
      if (change === "disconnect") await assert.rejects(work, /offline/)
      else await work
    }
    assert.equal(mode, "plan")
    a.runtime.close("chat")
    a.chat.agent = "build"
    const read = a.ctx.storage.get
    a.ctx.storage.get = async (key) => {
      const saved = await read(key)
      if (saved?.id === "previous") {
        assert.equal(saved.cursor, cursor)
        assert.equal(saved.digest, digest)
      }
      return saved
    }
    await a.turn("mode check")
    assert.equal(mode, change === "external" ? "plan" : "accept-edits")
  })
}

test("managed Plan falls back to Default with notice if Accept edits is unavailable, external Plan stays intact", async (t) => {
  for (const external of [true, false]) {
    const a = setup(
      t,
      () => "yes",
      undefined,
      (channel) => {
        const send = channel.request.bind(channel)
        channel.request = (m, p, apply) =>
          send(m, p, (result) => {
            const mode = result.configOptions?.find((o) => o.id === "mode")
            if (mode) mode.options = mode.options.filter((o) => o.value !== "accept-edits")
            if (mode && external && m === "session/new") mode.currentValue = "plan"
            apply?.(result)
          })
      },
    )
    a.chat.agent = "plan"
    await a.turn("first")
    a.chat.agent = "build"
    await a.turn("mode check")
    assert.match(a.lines.join(""), external ? /mode: plan/ : /Accept edits.*unavailable.*mode: default/s)
    assert.equal(a.events.filter(([m]) => m === "session/set_config_option").length, external ? 0 : 2)
  }
})

test("Plan denies write, execute and unclassified ACP requests and prompts only for read operations", async (t) => {
  const outcomes = []
  const a = setup(
    t,
    () => "yes",
    undefined,
    (channel, session) => {
      const send = channel.request.bind(channel)
      channel.request = async (method, params, apply) => {
        if (params.prompt?.[0]?.text !== "check permissions") return send(method, params, apply)
        for (const kind of [
          "edit",
          "delete",
          "move",
          "execute",
          "fetch",
          "other",
          undefined,
          "read",
          "search",
          "think",
        ]) {
          const result = await session.permission({
            sessionId: session.id,
            toolCall: { kind, title: "Task", rawInput: { file: "a" } },
            options: [
              { kind: "allow_once", optionId: "allow" },
              { kind: "reject_once", optionId: "deny" },
            ],
          })
          outcomes.push(result.optionId)
        }
        return { stopReason: "end_turn" }
      }
    },
  )
  a.chat.agent = "plan"
  await a.turn("check permissions")
  assert.deepEqual(outcomes, [...Array(7).fill("deny"), "allow", "allow", "allow"])
  assert.equal(a.offered.length, 4)
})

test("a changed primary agent invalidates admission and pending approvals even without an event", async (t) => {
  const a = setup(t, (field, chat) => {
    if (field.title.includes("Tool permission")) chat.agent = "plan"
    return "yes"
  })
  await assert.rejects(a.turn("mismatch", { agent: "plan" }))
  assert.deepEqual(a.sent, [])
  await a.turn("edit").catch(() => {})
  assert.equal(a.events.find(([m]) => m === "permission")[1].outcome, "cancelled")
})

test("unsupported Accept edits gives a notice; Plan is preserved and unconfirmed mode changes stop delivery", async (t) => {
  for (const scenario of ["missing", "plan", "refused"]) {
    const a = setup(
      t,
      () => "yes",
      undefined,
      (channel) => {
        const send = channel.request.bind(channel)
        channel.request = (method, params, apply) =>
          send(method, params, (result) => {
            const mode = result.configOptions?.find((row) => row.id === "mode")
            if (mode && scenario === "missing") mode.options = mode.options.filter((o) => o.value !== "accept-edits")
            if (mode && scenario === "plan") mode.currentValue = "plan"
            if (mode && scenario === "refused") mode.currentValue = "default"
            apply?.(result)
          })
      },
    )
    if (scenario === "refused") {
      await assert.rejects(a.turn("blocked"), /confirm/)
      assert.deepEqual(a.sent, [])
    } else {
      await a.turn("mode check")
      assert.equal(
        a.events.some(([m]) => m === "session/set_config_option"),
        false,
      )
      assert.match(a.lines.join(""), scenario === "plan" ? /mode: plan/ : /Accept edits.*unavailable.*mode: default/s)
    }
  }
})

test("Build replaces the CLI's startup Auto with Accept edits or a confirmed Default fallback", async (t) => {
  for (const supported of [true, false]) {
    const a = setup(
      t,
      () => "yes",
      undefined,
      (channel) => {
        const send = channel.request.bind(channel)
        channel.request = (m, p, apply) =>
          send(m, p, (result) => {
            if (m === "session/new") {
              const mode = result.configOptions.find((o) => o.id === "mode")
              mode.currentValue = "auto"
              if (!supported) mode.options = mode.options.filter((o) => o.value !== "accept-edits")
            }
            apply?.(result)
          })
      },
    )
    await a.turn("mode check")
    const expected = supported ? "accept-edits" : "default"
    assert.deepEqual(
      a.events.filter(([m]) => m === "session/set_config_option").map(([, p]) => p.value),
      [expected],
    )
    if (!supported) assert.match(a.lines.join(""), /Accept edits.*unavailable.*mode: default/s)
  }
})

test("Build keeps Accept edits after restoring Auto, an idle notification and a reconnect", async (t) => {
  let notify
  const a = setup(t, previous, undefined, (channel, session) => {
    const send = channel.request.bind(channel)
    channel.request = (m, p, apply) =>
      send(m, p, (result) => {
        if (m === "session/load") {
          const mode = result.configOptions.find((o) => o.id === "mode")
          mode.currentValue = "auto"
          notify = () => {
            mode.currentValue = "auto"
            session.update({
              sessionId: session.id,
              update: { sessionUpdate: "config_option_update", configOptions: result.configOptions },
            })
          }
        }
        apply?.(result)
      })
  })
  await a.runtime.manage({ sessionID: "chat", action: "sessions" })
  await a.turn("mode check")
  notify()
  notify()
  await a.turn("mode check")
  await a.turn("mode check", { baseInstructions: "reconnect" })
  assert.deepEqual(
    a.lines.filter((line) => line.startsWith("mode: ")),
    Array(3).fill("mode: accept-edits"),
  )
})

test("an inconsistent current Auto mode prevents submission", async (t) => {
  const a = setup(t, remember, undefined, (channel) => {
    const send = channel.request.bind(channel)
    channel.request = (method, params, apply) =>
      send(method, params, (result) => {
        const mode = result.configOptions?.find((row) => row.id === "mode")
        if (mode) {
          mode.currentValue = "auto"
          mode.options = mode.options.filter((o) => o.value !== "auto")
        }
        apply?.(result)
      })
  })
  await assert.rejects(a.turn("must not send"), /mode/)
  assert.ok(!a.events.some(([method]) => method === "session/prompt"))
})

test("a startup without a usable model cannot strand the next turn in an incomplete session", async (t) => {
  let first = true
  const a = setup(t, remember, undefined, (channel) => {
    if (!first) return
    first = false
    const send = channel.request.bind(channel)
    channel.request = (method, params, apply) =>
      send(method, params, (result) => {
        if (method === "session/new") {
          result.configOptions.find((c) => c.id === "model").options = []
          const mode = result.configOptions.find((c) => c.id === "mode")
          mode.options = mode.options.filter((o) => o.value !== "accept-edits")
        }
        apply?.(result)
      })
  })
  await assert.rejects(a.turn("first"), /model/)
  assert.ok(!a.events.some(([method]) => method === "session/prompt"))
  await a.turn("mode check")
  assert.equal(a.events.find(([m]) => m === "session/load")?.[1].sessionId, "fake-1")
  assert.match(a.lines.join(""), /mode: accept-edits/)
  assert.deepEqual(a.sent, ["mode check"])
})

for (const fault of ["missing mode", "changed model"]) {
  test(`failed mode configuration with ${fault} must not contaminate a retry`, async (t) => {
    const a = setup(t, remember, undefined, (channel) => {
      const send = channel.request.bind(channel)
      channel.request = (method, params, apply) =>
        send(method, params, (result) => {
          const config = result.configOptions
          if (method === "session/new" || method === "session/load")
            config.find((c) => c.id === "mode").currentValue = "auto"
          if (method === "session/set_config_option" && params.configId === "mode") {
            if (fault === "missing mode") result.configOptions = config.filter((c) => c.id !== "mode")
            else config.find((c) => c.id === "model").currentValue = "gemini-two"
          }
          apply?.(result)
        })
    })
    await assert.rejects(a.turn("first"))
    await assert.rejects(a.turn("retry"))
    assert.equal(a.events.filter(([m]) => m === "initialize").length, 2)
    assert.equal(a.events.filter(([m, p]) => m === "session/set_config_option" && p.configId === "mode").length, 2)
    assert.ok(!a.events.some(([method]) => method === "session/prompt"))
  })
}

test("a Plan notification during validation prevents a stale Accept edits selection", async (t) => {
  let update
  const a = setup(t, remember, undefined, (channel, s) => {
    const send = channel.request.bind(channel)
    channel.request = (method, params, apply) =>
      send(method, params, (result) => {
        apply?.(result)
        if (method === "session/new")
          update = () =>
            s.update({
              sessionId: s.id,
              update: {
                sessionUpdate: "config_option_update",
                configOptions: result.configOptions.map((o) => (o.id === "mode" ? { ...o, currentValue: "plan" } : o)),
              },
            })
      })
  })
  const get = a.ctx.session.get
  a.ctx.session.get = async (input) => {
    if (update) {
      update()
      update = undefined
    }
    return get(input)
  }
  await a.turn("mode check")
  assert.ok(!a.events.some(([m, p]) => m === "session/set_config_option" && p.value === "accept-edits"))
})

test("a legacy choice expiring during startup cannot enable Accept edits or submit quota", async (t) => {
  const seed = setup(t, remember)
  await seed.turn("old")
  seed.runtime.close()
  const [key, grant] = [...seed.saved].find(([, value]) => value?.persistent)
  const { directory, connection, epoch } = grant
  const now = Date.now()
  t.mock.timers.enable({ apis: ["Date"], now })
  const saved = new Map([[key, { directory, connection, epoch, until: now + 1000 }]])
  const a = setup(
    t,
    () => "no",
    saved,
    (channel) => {
      const send = channel.request.bind(channel)
      channel.request = (method, ...args) => {
        if (method === "session/new") t.mock.timers.tick(2000)
        return send(method, ...args)
      }
    },
  )
  await assert.rejects(a.turn("expired"))
  assert.ok(!a.events.some(([method]) => ["session/set_config_option", "session/prompt"].includes(method)))
})

test("a mode change cancels a pending always approval", async (t) => {
  const answer = Promise.withResolvers()
  const a = setup(t, (field) => (field.message.includes("example.js") ? answer.promise : "yes"))
  const pending = a.turn("scoped")
  await tick()
  const item = a.offered.at(-1).options.find((o) => o.label.includes("Always allow"))
  a.reconfigure("gemini-one", "low")
  answer.resolve(item?.value)
  await pending.catch(() => {})
  assert.ok(item)
  assert.equal(a.events.find(([m]) => m === "permission")[1].outcome, "cancelled")
})

test("finishing an ACP turn withdraws its own permission form without blocking the next turn", async (t) => {
  for (const failure of [false, true]) {
    const opened = Promise.withResolvers(),
      late = Promise.withResolvers()
    let reply, signal
    const a = setup(
      t,
      (field, chat, stop) => {
        if (!field.message.includes("old.js")) return "yes"
        signal = stop
        opened.resolve()
        return late.promise
      },
      undefined,
      (channel, session) => {
        const send = channel.request.bind(channel)
        channel.request = async (method, params, apply) => {
          if (params.prompt?.[0]?.text !== "early") return send(method, params, apply)
          reply = session.permission({
            sessionId: session.id,
            toolCall: { title: "Edit", rawInput: { file: "old.js" } },
            options: [{ kind: "allow_once", optionId: "allow" }],
          })
          await opened.promise
          if (failure) throw Error("peer failed")
          return { stopReason: "end_turn" }
        }
      },
    )
    if (failure) await assert.rejects(a.turn("early"), /peer failed/)
    else await a.turn("early")
    assert.equal(signal.aborted, true)
    const next = a.turn("edit")
    await tick()
    assert.match(a.offered.at(-1).message, /example.js/)
    late.resolve("yes")
    assert.equal((await reply).outcome, "cancelled")
    await next
    assert.equal(a.events.find(([name]) => name === "permission")[1].optionId, "allow")
  }
})

test("an ACP failure during a native tool interrupts once with the original stop reason", async (t) => {
  if (!(await canListen(t))) return
  const started = Promise.withResolvers(),
    disposed = Promise.withResolvers()
  let mcp, request
  const a = setup(
    t,
    () => "yes",
    undefined,
    (channel) => {
      const send = channel.request.bind(channel)
      channel.request = async (method, params, apply) => {
        if (method === "session/new") {
          mcp = client(params.mcpServers.find((s) => s.name === "opencode_host"))
          t.after(mcp.close)
        }
        if (params.prompt?.[0]?.text === "premature") {
          request = mcp
            .call("call_tool", { name: "read", input: { path: "example/pricing.js" } })
            .catch(() => undefined)
          await started.promise
          return { stopReason: "max_tokens" }
        }
        return send(method, params, apply)
      }
    },
  )
  a.ctx.tool = { list: async () => [] }
  const reasons = []
  const owner = hostTurn({ tools: { read: {} } }, disposed.resolve, (error) => reasons.push(error))
  const { stream } = owner.stream(undefined, (input) => a.turn("premature", input))
  const parts = []
  for await (const part of stream) parts.push(part)
  assert.ok(parts.some((p) => p.type === "tool-call" && p.toolName === "read"))
  started.resolve()
  await disposed.promise
  assert.equal(reasons.length, 1)
  assert.equal(reasons[0]?.stopReason, "max_tokens")
  const reply = await request
  assert.ok(!reply || reply.isError)
})

for (const change of ["other chat", "idle notification"]) {
  test(`native tools rely on the current host policy across mode changes: ${change}`, async (t) => {
    if (!(await canListen(t))) return
    const started = Promise.withResolvers(),
      finish = Promise.withResolvers()
    let notify,
      approvals = 0
    const a = setup(
      t,
      (field) => {
        if (field.title.includes("websearch")) {
          approvals++
          return "remember"
        }
        return "yes"
      },
      undefined,
      (channel, session) => {
        let mcp
        const send = channel.request.bind(channel)
        channel.request = async (method, params, apply) => {
          if (method === "session/new") {
            mcp = client(params.mcpServers.find((s) => s.name === "opencode_host"))
            t.after(mcp.close)
          }
          if (params.prompt?.[0].text === "search") {
            const result = await mcp.call("call_tool", { name: "websearch", input: { query: "offline" } })
            assert.equal(result.isError, false)
            return { stopReason: "end_turn" }
          }
          return send(method, params, (result) => {
            if (method === "session/new")
              notify = (mode) =>
                session.update({
                  sessionId: session.id,
                  update: {
                    sessionUpdate: "config_option_update",
                    configOptions: result.configOptions.map((c) =>
                      c.id === "mode" ? { ...c, currentValue: mode } : c,
                    ),
                  },
                })
            apply?.(result)
          })
        }
      },
    )
    a.ctx.tool = { list: async () => [] }
    a.ctx.permission = { assert: async () => {} }
    const search = () =>
      a.turn("search", {
        host: {
          tools: { websearch: {} },
          async call() {
            started.resolve()
            await finish.promise
            return { type: "text", value: "result" }
          },
        },
      })
    const first = search()
    await started.promise
    if (change === "other chat") await a.turn("mode check", { sessionID: "other" })
    finish.resolve()
    await first
    if (change === "idle notification") {
      notify("default")
      notify("accept-edits")
    }
    await search()
    assert.equal(approvals, 0)
  })
}

test("a real host call confirms a title-only MCP handoff without a duplicate card", async (t) => {
  if (!(await canListen(t))) return
  let mcp
  const a = setup(
    t,
    () => "yes",
    undefined,
    (channel, session) => {
      const send = channel.request.bind(channel)
      channel.request = async (method, params, apply) => {
        if (method === "session/new") {
          mcp = client(params.mcpServers.find((s) => s.name === "opencode_host"))
          t.after(mcp.close)
        }
        if (method !== "session/prompt") return send(method, params, apply)
        const update = (fields) => session.update({ sessionId: session.id, update: { toolCallId: "mcp", ...fields } })
        update({ sessionUpdate: "tool_call", title: "MCP Tool read", kind: "execute", status: "in_progress" })
        assert.ok(!(await mcp.call("read", { path: "example" })).isError)
        update({ sessionUpdate: "tool_call_update", status: "completed" })
        return { stopReason: "end_turn" }
      }
    },
  )
  a.ctx.tool = { list: async () => [] }
  const cards = []
  await a.turn("read", {
    host: {
      tools: { read: { input: { type: "object" } } },
      call: async () => ({ type: "text", value: "file" }),
      activity: (info) => {
        cards.push(info)
        return () => {}
      },
    },
  })
  assert.deepEqual(cards, [])
})

test("the SDK uses only the last call while retaining unknown cache totals on the turn", async (t) => {
  const a = setup(t, remember, undefined, (channel, s) => {
    const send = channel.request.bind(channel)
    channel.request = (method, params, apply) => {
      if (method !== "session/prompt") return send(method, params, apply)
      for (const usage of [
        { inputTokens: 100, outputTokens: 20, cachedReadTokens: 500, cachedWriteTokens: 0, totalTokens: 620 },
        { inputTokens: 25, outputTokens: 3, totalTokens: 28 },
      ])
        s.update({ sessionId: s.id, update: { sessionUpdate: "token_usage", usage } })
      return { stopReason: "end_turn" }
    }
  })
  const owner = hostTurn({ tools: {}, messageID: "mixed" }, () => {})
  const parts = await Array.fromAsync(owner.stream(undefined, (step) => a.turn("mixed cache", step)).stream)
  const input = parts.at(-1).usage.inputTokens
  assert.equal(input.total, 25)
  assert.equal(input.cacheRead, undefined)
  assert.equal(parts.at(-1).usage.outputTokens.total, 3)
  assert.deepEqual(parts.at(-1).providerMetadata["agy-agent"].turnUsage, {
    inputTokens: 625,
    outputTokens: 23,
    partialCache: true,
  })
})

test("a late compaction while saving invalidates the pending window and last call but keeps consumption", async (t) => {
  let session,
    delivered = false
  const a = setup(t, remember, undefined, (channel, s) => {
    session = s
    const send = channel.request.bind(channel)
    channel.request = (method, params, apply) => {
      if (method !== "session/prompt") return send(method, params, apply)
      const update = (update) => s.update({ sessionId: s.id, update })
      update({ sessionUpdate: "usage_update", used: 950000, size: 1048576 })
      update({ sessionUpdate: "token_usage", usage: { inputTokens: 949900, outputTokens: 100 } })
      return { stopReason: "end_turn" }
    }
  })
  const save = a.ctx.storage.set
  a.ctx.storage.set = async (key, value) => {
    if (!delivered && key.startsWith("chat-") && value.cursor) {
      delivered = true
      peerEvent(session, "while-saving")
    }
    return save(key, value)
  }
  const owner = hostTurn({ tools: {}, messageID: "late" }, () => {})
  const end = (await Array.fromAsync(owner.stream(undefined, (step) => a.turn("late", step)).stream)).at(-1)
  assert.ok(delivered)
  assert.equal(end.usage.inputTokens.total, undefined)
  assert.equal(end.providerMetadata["agy-agent"].contextWindow, undefined)
  assert.deepEqual(end.providerMetadata["agy-agent"].turnUsage, { inputTokens: 949900, outputTokens: 100 })
})

function capacityPeer(t) {
  let size
  const a = setup(t, remember, undefined, (channel, s) => {
    const send = channel.request.bind(channel)
    channel.request = (method, params, apply) => {
      if (method === "session/prompt") {
        s.update({ sessionId: s.id, update: { sessionUpdate: "usage_update", used: 1200, size } })
      }
      return send(method, params, apply)
    }
  })
  return {
    ...a,
    report(value) {
      size = value
      return a.turn("measure")
    },
  }
}

for (const failure of ["write", "publish"]) {
  test(`capacity storage retries only the failed ${failure} on an identical reading`, async (t) => {
    const a = capacityPeer(t)
    await a.report(1048576)
    let writes = 0,
      publications = 0
    const set = a.ctx.storage.set
    a.ctx.storage.set = async (key, value) => {
      if (key.startsWith("agy-windows-") && ++writes === 1 && failure === "write") throw Error("disk unavailable")
      return set(key, value)
    }
    a.ctx.provider.reload = async () => {
      if (++publications === 1 && failure === "publish") throw Error("busy")
    }
    await a.report(65536)
    assert.equal(a.runtime.contextLimit("current"), 65536)
    await a.report(65536)
    await a.report(65536)
    a.runtime.suspend()
    const b = setup(t, remember, a.saved)
    await b.runtime.restoreLimits()
    assert.equal(b.runtime.contextLimit("current"), 65536)
    assert.equal(writes, failure === "write" ? 2 : 1)
    assert.equal(publications, failure === "publish" ? 2 : 1)
  })
}

for (const failure of ["failed", "late"]) {
  test(`capacity storage forget survives a ${failure} restore`, async (t) => {
    const a = capacityPeer(t)
    await a.report(1048576)
    a.runtime.suspend()
    const b = setup(t, remember, a.saved)
    const get = b.ctx.storage.get
    const started = Promise.withResolvers(),
      release = Promise.withResolvers()
    b.ctx.storage.get = async (key) => {
      const value = await get(key)
      if (key.startsWith("agy-windows-")) {
        started.resolve()
        if (failure === "failed") throw Error("temporary storage error")
        await release.promise
      }
      return value
    }
    const restoring = b.runtime.restoreLimits()
    await started.promise
    if (failure === "failed") await restoring
    await b.runtime.manage({ action: "forget" })
    release.resolve()
    await restoring
    assert.equal(b.runtime.contextLimit("current"), undefined)
    const c = setup(t, remember, a.saved)
    await c.runtime.restoreLimits()
    assert.equal(c.runtime.contextLimit("gemini-one"), undefined)
  })
}

test("capacity reset invalidates a late restore in a second runtime", async (t) => {
  const a = capacityPeer(t)
  await a.report(1048576)
  const b = setup(t, remember, a.saved)
  const get = b.ctx.storage.get,
    started = Promise.withResolvers(),
    release = Promise.withResolvers()
  b.ctx.storage.get = async (key) => {
    const value = await get(key)
    if (key.startsWith("agy-windows-")) {
      started.resolve()
      await release.promise
    }
    return value
  }
  const restoring = b.runtime.restoreLimits()
  await started.promise
  await a.runtime.manage({ action: "forget" })
  release.resolve()
  await restoring
  assert.equal(b.runtime.contextLimit("current"), undefined)
})

test("failed credential revocations require fresh project consent after storage recovers", async (t) => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "agy-revoke-")))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const a = setup(t, remember, undefined, undefined, { cwd })
  await a.turn("remember")
  assert.equal(grants(a.saved).length, 1)
  const write = a.ctx.storage.set
  a.ctx.storage.set = async (key, value) => {
    if (key.endsWith("-epoch")) throw Error("storage unavailable")
    return write(key, value)
  }
  for (const id of ["other", "local"]) {
    a.ctx.integration.connection.active = async () => ({ id, method: "external" })
    await assert.rejects(a.runtime.connectionChanged(), /storage unavailable/)
    a.runtime.close()
  }
  a.ctx.storage.set = write
  const next = setup(t, () => "no", a.saved, undefined, { cwd })
  await assert.rejects(next.turn("decline", { sessionID: "new" }))
  assert.equal(next.offered.length, 1)
  assert.deepEqual(next.events, [])
  assert.equal(grants(a.saved).length, 0)
})

test("a reloaded module cannot use a remembered grant ahead of queued revocation", async (t) => {
  // Load a separate installation. Query-string imports make Node count the
  // same source twice in coverage, once for each module URL.
  const dir = mkdtempSync(join(tmpdir(), "agy-reload-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const name of ["src", "host-profile.mjs", "package.json"]) {
    cpSync(new URL(`../${name}`, import.meta.url), join(dir, name), { recursive: true })
  }
  const old = setup(t, remember)
  await old.turn("remember")
  assert.equal(grants(old.saved).length, 1)
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  t.after(() => release.resolve())
  const remove = old.ctx.storage.remove
  old.ctx.storage.remove = async (key) => {
    entered.resolve()
    await release.promise
    return remove(key)
  }
  const blocked = old.runtime.unlink("unrelated")
  await entered.promise
  const revoked = old.runtime.manage({ action: "forget" })
  old.runtime.suspend()
  const fresh = await import(pathToFileURL(join(dir, "src/plugin/runtime.mjs")).href)
  assert.notEqual(fresh.createRuntime, createRuntime)
  const next = setup(t, () => "no", old.saved, undefined, { factory: fresh.createRuntime })
  const result = next.turn("must not send", { sessionID: "new" }).catch((error) => error)
  await tick()
  const early = [...next.sent]
  release.resolve()
  await Promise.all([blocked, revoked])
  assert.deepEqual(early, [])
  assert.ok((await result) instanceof Error)
  assert.equal(next.offered.length, 1)
  assert.deepEqual(next.sent, [])
})

test("an upgrade does not reuse consent ahead of an older unscoped queue's revocation", async (t) => {
  const { createPool } = await import("../src/session/pool.mjs")
  const shared = { pool: createPool(), messages: [] }
  const a = setup(t, remember, undefined, undefined, shared)
  await a.turn("remember")
  a.runtime.suspend()
  const key = Symbol.for("local.agyvora.grantIO.v1")
  const prior = globalThis[key]
  const release = Promise.withResolvers()
  // The former queue exposes only its tail. Revocation has not started yet.
  const tail = release.promise.then(() => {
    a.saved.clear()
  })
  globalThis[key] = { tail }
  try {
    for (const sessionID of ["chat", "next"]) {
      const next = setup(t, () => "no", a.saved, undefined, shared)
      await assert.rejects(next.turn("unconfirmed", { sessionID }), /not confirmed/)
      assert.deepEqual(next.events, [])
      assert.deepEqual(a.sent, ["remember"])
      assert.equal(next.offered.length, 1)
    }
    const fresh = setup(t, () => "yes", undefined, undefined, profileProject(t))
    assert.equal(await Promise.race([fresh.turn("new project"), tick()]), true)
    release.resolve()
    await tail
    const reusable = setup(t, remember, a.saved)
    await reusable.turn("approved")
    reusable.runtime.close()
    const after = setup(t, assert.fail, a.saved)
    await after.turn("confirmed", { sessionID: "another" })
    assert.deepEqual(after.sent, ["confirmed"])
  } finally {
    release.resolve()
    await tail
    if (prior) globalThis[key] = prior
    else delete globalThis[key]
  }
})

for (const phase of ["before selection", "during load", "before storage", "during storage", "during chat write"]) {
  test(`a legacy binding write ${phase} cannot take ownership from a newly approved chat`, async (t) => {
    const key = Symbol.for("local.agyvora.grantIO.v1")
    const prior = globalThis[key]
    const release = Promise.withResolvers()
    const queue = { tail: Promise.resolve() }
    const select = (a, sessionID) => a.runtime.manage({ sessionID, action: "sessions" })
    const seed = setup(t, previous)
    await select(seed, "retired")
    seed.runtime.close()
    const [bindingKey, binding] = [...seed.saved].find(([key]) => key.startsWith("acp-binding-"))
    const saved = new Map()
    let started = false
    function begin(stage) {
      if (started || stage !== phase) return
      started = true
      // Cancellation of the old entry stops its chat-link write, but the
      // binding write already handed to storage can still finish.
      queue.tail = release.promise.then(() => {
        saved.set(bindingKey, binding)
      })
    }
    const next = setup(t, previous, saved, (channel) => {
      const request = channel.request.bind(channel)
      channel.request = (method, params, apply) => {
        if (method === "session/load") begin("during load")
        return request(method, params, apply)
      }
    })
    if (phase === "before storage") next.ctx.options.confirmProject = false
    const { get, set } = next.ctx.storage
    next.ctx.storage.get = async (key) => {
      if (key.endsWith("-links")) begin("before storage")
      return get(key)
    }
    next.ctx.storage.set = async (key, value) => {
      if (key === bindingKey) begin("during storage")
      if (key.startsWith("chat-")) begin("during chat write")
      return set(key, value)
    }
    globalThis[key] = queue
    try {
      begin("before selection")
      await assert.rejects(Promise.race([select(next, "chat"), tick()]), /Another session is using/)
      assert.equal(started, true)
      assert.ok(![...saved.keys()].some((key) => key.startsWith("chat-")))
      assert.equal(saved.has(bindingKey), false)
      if (phase === "before selection") assert.ok(!next.events.some(([method]) => method === "session/load"))
      assert.equal(next.events.at(-1)[0], "closed")
      assert.deepEqual(next.sent, [])
      const other = setup(t, previous, saved, undefined, profileProject(t))
      assert.equal(await Promise.race([other.turn("independent"), tick()]), true)
      release.resolve()
      await queue.tail
      await select(next, "chat")
      await next.turn("follow-up")
      assert.equal(next.events.at(-1)[1].sessionId, "previous")
      assert.deepEqual(next.sent, ["follow-up"])
    } finally {
      release.resolve()
      await queue.tail
      if (prior) globalThis[key] = prior
      else delete globalThis[key]
    }
  })
}

async function transferPair(t, project) {
  const key = Symbol.for("local.agyvora.grantIO.v1")
  const prior = globalThis[key]
  const queue = { tail: Promise.resolve() }
  globalThis[key] = queue
  t.after(() => {
    if (prior) globalThis[key] = prior
    else delete globalThis[key]
  })
  const owner = setup(t, previous, undefined, undefined, project)
  const { saved } = owner
  await owner.runtime.manage({ sessionID: "owner", action: "sessions" })
  await owner.turn("original", { sessionID: "owner" })
  owner.runtime.close()
  const next = setup(t, previous, saved, undefined, project)
  await next.turn("independent")
  const independentID = next.events.at(-1)[1].sessionId
  assert.notEqual(independentID, "previous")
  next.runtime.close()
  const before = structuredClone(saved)
  const select = (signal) => next.runtime.manage({ sessionID: "chat", action: "sessions" }, signal)
  async function resumeBoth() {
    await owner.turn("owner follow-up", { sessionID: "owner" })
    assert.equal(owner.events.at(-1)[1].sessionId, "previous")
    owner.runtime.close()
    await next.turn("independent follow-up")
    assert.equal(next.events.at(-1)[1].sessionId, independentID)
    next.runtime.close()
  }
  return { next, saved, before, queue, select, resumeBoth }
}

for (const [stage, target] of [
  ["binding", "acp-binding-"],
  ["chat link", "chat-"],
]) {
  test(`a transfer refused during the ${stage} write preserves both chats and permits a retry`, async (t) => {
    const { next, saved, before, queue, select, resumeBoth } = await transferPair(t)
    const entered = Promise.withResolvers(),
      release = Promise.withResolvers()
    t.after(() => release.resolve())
    const { set } = next.ctx.storage
    next.ctx.storage.set = async (key, value) => {
      if (key.startsWith(target)) {
        entered.resolve()
        await release.promise
      }
      return set(key, value)
    }
    let publications = 0
    next.ctx.provider.reload = async () => {
      publications++
    }
    const attempt = select()
    await entered.promise
    // Same protocol as the older runtime. This unrelated operation must not
    // observe a partially transferred conversation or invalidate its owner.
    let observed
    queue.tail = queue.tail.then(() => {
      observed = structuredClone(saved)
    })
    release.resolve()
    await assert.rejects(attempt, /Another session is using/)
    await queue.tail
    assert.equal(publications, 0)
    assert.deepEqual(next.sent, ["independent"])
    assert.deepEqual(saved, before)
    assert.deepEqual(observed, before)
    next.ctx.storage.set = set
    await resumeBoth()
    await select()
    await next.turn("accepted")
    assert.equal(next.events.at(-1)[1].sessionId, "previous")
  })

  test(`a transfer cleans up a failed ${stage} write even if storage already committed it`, async (t) => {
    const { next, saved, before, select, resumeBoth } = await transferPair(t)
    const { set } = next.ctx.storage
    next.ctx.storage.set = async (key, value) => {
      await set(key, value)
      if (key.startsWith(target)) {
        next.ctx.storage.set = set
        throw Error("storage lost acknowledgement")
      }
    }
    await assert.rejects(select(), /lost acknowledgement/)
    assert.deepEqual(saved, before)
    await resumeBoth()
  })

  test(`cancelling a transfer during the ${stage} write keeps the next selection behind cleanup`, async (t) => {
    const { next, saved, before, select, resumeBoth } = await transferPair(t)
    const entered = Promise.withResolvers(),
      release = Promise.withResolvers()
    t.after(() => release.resolve())
    const { set } = next.ctx.storage
    next.ctx.storage.set = async (key, value) => {
      if (key.startsWith(target)) {
        next.ctx.storage.set = set
        entered.resolve()
        await release.promise
      }
      return set(key, value)
    }
    const stop = new AbortController()
    const attempt = select(stop.signal).catch((error) => error)
    await entered.promise
    stop.abort()
    assert.equal((await Promise.race([attempt, tick()]))?.name, "AbortError")
    const reader = setup(t, remember, saved)
    const waiting = reader.runtime.manage({ sessionID: "reader", action: "sessions" })
    const other = setup(t, previous, saved, undefined, profileProject(t))
    const action = other.runtime.manage({ sessionID: "separate", action: "sessions" })
    assert.equal(await Promise.race([action.then(() => true), tick().then(() => false)]), true)
    await other.turn("separate", { sessionID: "separate" })
    assert.deepEqual(other.sent, ["separate"])
    assert.deepEqual(reader.events, [])
    release.resolve()
    await waiting
    for (const [key, value] of before) assert.deepEqual(saved.get(key), value)
    await resumeBoth()
  })
}

test("a failed transfer cleanup is retried across runtimes before either chat can resume", async (t) => {
  const { next, saved, before, select, resumeBoth } = await transferPair(t)
  const { set } = next.ctx.storage
  let offline = false
  next.ctx.storage.set = async (key, value) => {
    if (offline) throw Error("storage offline")
    await set(key, value)
    if (key.startsWith("chat-")) {
      offline = true
      throw Error("storage offline")
    }
  }
  await assert.rejects(select(), /storage offline/)
  assert.ok(offline)
  await assert.rejects(next.turn("blocked"), /storage offline/)
  assert.deepEqual(next.sent, ["independent"])
  next.ctx.storage.set = set
  const fresh = setup(t, remember, saved)
  await fresh.runtime.manage({ sessionID: "other", action: "sessions" })
  assert.deepEqual(saved, before)
  await resumeBoth()
})

// Reproduce the v1 queue's append protocol. It cannot check the current
// runtime's pending transfers before reading the two ownership records.
function legacyRead(queue, saved) {
  const snapshots = []
  const read = queue.tail.then(() => {
    snapshots.push(structuredClone(saved))
  })
  queue.tail = read.then(
    () => {},
    () => {},
  )
  return snapshots
}

function interruptTransfer({ next, queue, saved }, fail) {
  const { set } = next.ctx.storage
  let observed
  next.ctx.storage.set = async (key, value) => {
    if (observed && fail(key)) throw Error("repair unavailable")
    await set(key, value)
    if (!observed && key.startsWith("chat-")) observed = legacyRead(queue, saved)
  }
  return {
    observed: () => observed,
    restore: () => {
      next.ctx.storage.set = set
    },
  }
}

for (const target of ["acp-binding-", "chat-", "both"]) {
  test(`a legacy reader waits through a failed transfer repair (${target}) without a new turn`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const pair = await transferPair(t)
    const { saved, before, queue, select, resumeBoth, next } = pair
    const outage = interruptTransfer(pair, (key) => target === "both" || key.startsWith(target))
    await assert.rejects(select(), /repair unavailable/)
    assert.notDeepEqual(saved, before)
    const later = legacyRead(queue, saved)
    for (let retry = 0; retry < 3; retry++) {
      t.mock.timers.tick(60_000)
      await tick()
      assert.deepEqual(outage.observed(), [])
      assert.deepEqual(later, [])
    }
    const other = setup(t, previous, undefined, undefined, profileProject(t))
    assert.equal(await Promise.race([other.turn("unrelated"), tick()]), true)
    outage.restore()
    t.mock.timers.tick(60_000)
    await tick()
    assert.deepEqual(outage.observed(), [before])
    assert.deepEqual(later, [before])
    assert.deepEqual(saved, before)
    await resumeBoth()
    await select()
    await next.turn("retry")
    assert.equal(next.events.at(-1)[1].sessionId, "previous")
  })
}

test("a replacement runtime can repair a transfer while legacy readers wait", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const pair = await transferPair(t)
  const { saved, before, queue, select, next } = pair
  const outage = interruptTransfer(pair, () => true)
  await assert.rejects(select(), /repair unavailable/)
  await assert.rejects(next.turn("still unavailable"), /repair unavailable/)
  assert.deepEqual(next.sent, ["independent"])
  next.runtime.suspend()
  const fresh = setup(t, remember, saved)
  await fresh.runtime.manage({ sessionID: "new", action: "sessions" })
  await queue.tail
  assert.deepEqual(outage.observed(), [before])
  assert.deepEqual(saved, before)
  await fresh.turn("after recovery", { sessionID: "new" })
  const after = structuredClone(saved)
  t.mock.timers.tick(60_000)
  await tick()
  assert.deepEqual(saved, after)
})

for (const phase of ["after failure", "during cleanup", "during retry"]) {
  test(`replacement storage repairs a transfer ${phase} without a foreground request`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const project = profileProject(t)
    const { next, saved, before, queue, select } = await transferPair(t, project)
    const entered = Promise.withResolvers(),
      release = Promise.withResolvers()
    t.after(() => release.resolve())
    const { set } = next.ctx.storage
    let observed,
      attempts = 0
    next.ctx.storage.set = async (key, value) => {
      if (observed) {
        attempts++
        if ((phase === "during cleanup" && attempts === 1) || (phase === "during retry" && attempts === 3)) {
          entered.resolve()
          await release.promise
        }
        throw Error("store unavailable")
      }
      await set(key, value)
      if (key.startsWith("chat-")) observed = legacyRead(queue, saved)
    }
    const result = select().catch((error) => error)
    if (phase !== "during cleanup") assert.match((await result).message, /store unavailable/)
    if (phase === "during retry") t.mock.timers.tick(1_000)
    if (phase !== "after failure") await entered.promise
    next.runtime.suspend()
    next.ctx.storage.get = async () => {
      throw Error("retired adapter")
    }
    const other = setup(t, previous, undefined, undefined, profileProject(t))
    assert.equal(await Promise.race([other.turn("independent"), tick()]), true)
    assert.deepEqual(observed, [])
    const replacement = setup(t, assert.fail, saved, undefined, project)
    if (phase !== "after failure") {
      await tick()
      assert.deepEqual(observed, [])
      assert.notDeepEqual(saved, before)
    }
    release.resolve()
    assert.ok((await result) instanceof Error)
    await tick()
    t.mock.timers.tick(60_000)
    await tick()
    assert.deepEqual(observed, [before])
    assert.deepEqual(saved, before)
    assert.deepEqual(replacement.events, [])
    assert.deepEqual(replacement.offered, [])
  })
}

test("replacement storage retries a transfer even if its first repair fails", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const project = profileProject(t)
  const pair = await transferPair(t, project)
  const outage = interruptTransfer(pair, () => true)
  await assert.rejects(pair.select(), /repair unavailable/)
  pair.next.runtime.suspend()
  const fresh = setup(t, assert.fail, pair.saved, undefined, project)
  const { set } = fresh.ctx.storage
  fresh.ctx.storage.set = async () => {
    throw Error("replacement store temporarily unavailable")
  }
  await tick()
  assert.deepEqual(outage.observed(), [])
  fresh.ctx.storage.set = set
  t.mock.timers.tick(60_000)
  await tick()
  assert.deepEqual(outage.observed(), [pair.before])
  assert.deepEqual(pair.saved, pair.before)
  assert.deepEqual(fresh.events, [])
})

test("a failed transfer to an empty store hides both keys until removal succeeds", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const pair = await transferPair(t)
  const { saved, next, select } = pair
  for (const key of saved.keys()) if (/^(chat-|acp-binding-)/.test(key)) saved.delete(key)
  const before = structuredClone(saved)
  const outage = interruptTransfer(pair, () => false)
  const { remove } = next.ctx.storage
  next.ctx.storage.remove = async (key) => {
    if (key.startsWith("chat-")) throw Error("cannot remove")
    await remove(key)
  }
  await assert.rejects(select(), /cannot remove/)
  assert.deepEqual(outage.observed(), [])
  assert.ok([...saved.keys()].some((key) => key.startsWith("chat-")))
  next.ctx.storage.remove = remove
  t.mock.timers.tick(60_000)
  await tick()
  assert.deepEqual(outage.observed(), [before])
  assert.deepEqual(saved, before)
})

test("concurrent transfers keep legacy readers waiting for the last repair", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const pair = await transferPair(t)
  const other = setup(t, previous, undefined, undefined, profileProject(t))
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers()
  t.after(() => release.resolve())
  const { set } = other.ctx.storage
  other.ctx.storage.set = async (key, value) => {
    if (key.startsWith("chat-")) {
      entered.resolve()
      await release.promise
    }
    return set(key, value)
  }
  const attempt = other.runtime.manage({ sessionID: "other", action: "sessions" })
  await entered.promise
  const outage = interruptTransfer(pair, () => true)
  await assert.rejects(pair.select(), /repair unavailable/)
  release.resolve()
  await assert.rejects(attempt, /Another session is using/)
  assert.deepEqual(outage.observed(), [])
  assert.ok(![...other.saved.keys()].some((key) => /^(chat-|acp-binding-)/.test(key)))
  outage.restore()
  t.mock.timers.tick(60_000)
  await tick()
  assert.deepEqual(outage.observed(), [pair.before])
})

test("a queued transfer repair respects a newer owner and a deleted chat", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const pair = await transferPair(t)
  const { saved, before, select, next } = pair
  const outage = interruptTransfer(pair, () => true)
  await assert.rejects(select(), /repair unavailable/)
  const [remote] = [...saved.keys()].filter(
    (key) => key.startsWith("acp-binding-") && saved.get(key) !== before.get(key),
  )
  assert.ok(remote)
  saved.set(remote, "owner-after-outage")
  await next.runtime.unlink("chat")
  const expected = structuredClone(saved)
  assert.equal([...expected.keys()].filter((key) => key.startsWith("chat-")).length, 1)
  t.mock.timers.tick(60_000)
  await tick()
  assert.deepEqual(outage.observed(), [expected])
  assert.deepEqual(saved, expected)
})

test("transfer recovery never overwrites a newer binding or chat record", async (t) => {
  const { next, saved, select } = await transferPair(t)
  const { set } = next.ctx.storage
  let remote, local
  next.ctx.storage.set = async (key, value) => {
    await set(key, value)
    if (key.startsWith("acp-binding-")) remote = key
    if (!key.startsWith("chat-")) return
    local = key
    next.ctx.storage.set = set
    saved.set(remote, "newer")
    saved.set(local, { ...value, binding: "newer" })
    throw Error("lost write acknowledgement")
  }
  await assert.rejects(select(), /lost write acknowledgement/)
  assert.equal(saved.get(remote), "newer")
  assert.equal(saved.get(local).binding, "newer")
})

test("a transfer deadline cannot release a legacy reader before the late chat write is undone", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const { next, saved, before, queue, select, resumeBoth } = await transferPair(t)
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers()
  t.after(() => release.resolve())
  const { set } = next.ctx.storage
  next.ctx.storage.set = async (key, value) => {
    if (key.startsWith("chat-")) {
      next.ctx.storage.set = set
      entered.resolve()
      await release.promise
    }
    return set(key, value)
  }
  const attempt = select().catch((error) => error)
  await entered.promise
  let observed
  queue.tail = queue.tail.then(() => {
    observed = structuredClone(saved)
  })
  t.mock.timers.tick(60_000)
  assert.match((await Promise.race([attempt, tick()]))?.message ?? "", /storage/i)
  assert.equal(observed, undefined)
  const other = setup(t, previous, saved, undefined, profileProject(t))
  assert.equal(await Promise.race([other.turn("new project"), tick()]), true)
  release.resolve()
  await queue.tail
  for (const [key, value] of before) assert.deepEqual(observed.get(key), value)
  await resumeBoth()
})

test("reselecting the current non-forkable session does not start an ownership transfer", async (t) => {
  const a = setup(t, previous)
  const choose = () => a.runtime.manage({ sessionID: "chat", action: "sessions" })
  await choose()
  await a.turn("continue")
  const write = a.ctx.storage.set
  a.ctx.storage.set = () => assert.fail("No ownership change to persist")
  await choose()
  a.ctx.storage.set = write
  await a.turn("continue again")
  assert.deepEqual(a.sent, ["continue", "continue again"])
  assert.equal(a.events.filter(([method]) => method === "session/load").length, 1)
})

test("a committed transfer survives a failed catalog refresh and retries publication on the next turn", async (t) => {
  const { next, select } = await transferPair(t)
  let attempts = 0
  next.ctx.provider.reload = async () => {
    if (++attempts === 1) throw Error("temporary catalog failure")
  }
  await select()
  assert.equal(attempts, 1)
  assert.deepEqual(next.sent, ["independent"])
  await next.turn("continue")
  assert.equal(attempts, 2)
  assert.equal(next.events.at(-1)[1].sessionId, "previous")
})

test("authentication failure after a transfer still revokes remembered consent", async (t) => {
  const { next, saved, select } = await transferPair(t)
  next.ctx.provider.reload = async () => {
    throw Object.assign(Error("authentication required"), { code: -32000 })
  }
  await assert.rejects(select(), /authentication required/)
  assert.equal(grants(saved).length, 0)
  const fresh = setup(t, () => "no", saved)
  await assert.rejects(fresh.turn("declined"), /not confirmed/)
  assert.deepEqual(fresh.events, [])
})

test("a pending legacy binding does not prevent choosing a new conversation or a native fork", async (t) => {
  const key = Symbol.for("local.agyvora.grantIO.v1")
  const prior = globalThis[key]
  const release = Promise.withResolvers()
  globalThis[key] = { tail: release.promise }
  try {
    for (const fork of [false, true]) {
      const sessions = fork ? new Map([["previous", ["original"]]]) : undefined
      const choose = (field) => (!fork && field.options.find((o) => o.value === "new")?.value) || previous(field)
      const a = setup(t, choose, undefined, undefined, { sessions })
      await a.runtime.manage({ sessionID: "chat", action: "sessions" })
      await a.turn("continue")
      assert.ok(a.events.some(([method]) => method === (fork ? "session/fork" : "session/new")))
      assert.notEqual(a.events.at(-1)[1].sessionId, "previous")
      assert.deepEqual(a.sent, ["continue"])
      a.runtime.close()
    }
  } finally {
    release.resolve()
    if (prior) globalThis[key] = prior
    else delete globalThis[key]
  }
})

test("only the latest live credential switch refreshes the provider after storage revocation", async (t) => {
  const { ctx, runtime } = setup(t)
  const gate = Promise.withResolvers()
  const write = ctx.storage.set
  let reloads = 0
  ctx.storage.set = async (...args) => {
    await gate.promise
    return write(...args)
  }
  ctx.provider.reload = async () => {
    reloads++
  }
  const first = runtime.connectionChanged()
  const second = runtime.connectionChanged()
  gate.resolve()
  await Promise.all([first, second])
  assert.equal(reloads, 1)
  const pending = runtime.connectionChanged()
  runtime.disable()
  await pending
  assert.equal(reloads, 1)
})

test("capacity reset spans a connection event occurring during forget", async (t) => {
  const a = capacityPeer(t)
  await a.report(1048576)
  const b = setup(t, remember, a.saved)
  const active = b.ctx.integration.connection.active,
    started = Promise.withResolvers(),
    release = Promise.withResolvers()
  b.ctx.integration.connection.active = async () => {
    b.ctx.integration.connection.active = active
    started.resolve()
    await release.promise
    return active()
  }
  const forgetting = b.runtime.manage({ action: "forget" })
  await started.promise
  await b.runtime.connectionChanged()
  release.resolve()
  await forgetting
  assert.equal(b.runtime.contextLimit("current"), undefined)
})

for (const connected of [true, false]) {
  test(`capacity reset targets the active connection with a disconnected fallback (connected=${connected})`, async (t) => {
    const a = capacityPeer(t)
    await a.report(1048576)
    const b = capacityPeer(t)
    const other = async () => ({ method: "external", id: "other" })
    b.ctx.integration.connection.active = other
    await b.report(65536)
    for (const [key, value] of b.saved) if (key.startsWith("agy-windows-")) a.saved.set(key, value)
    a.ctx.integration.connection.active = connected ? other : async () => undefined
    await a.runtime.manage({ action: "forget" })
    const original = setup(t, remember, a.saved),
      switched = setup(t, remember, a.saved)
    switched.ctx.integration.connection.active = other
    await original.runtime.restoreLimits()
    await switched.runtime.restoreLimits()
    assert.equal(switched.runtime.contextLimit("current"), connected ? undefined : 65536)
    assert.equal(original.runtime.contextLimit("current"), connected ? 1048576 : undefined)
  })
}

test("reload restores only window capacities for this connection and model before the next turn", async (t) => {
  const a = setup(t, remember, undefined, (channel, s) => {
    const send = channel.request.bind(channel)
    channel.request = (method, params, apply) => {
      if (method === "session/prompt") {
        const size = s.current("model").value === "gemini-one" ? 1048576 : 65536
        s.update({ sessionId: s.id, update: { sessionUpdate: "usage_update", used: 45217, size } })
      }
      return send(method, params, apply)
    }
  })
  await a.turn("private input")
  a.chat.model = { providerID: "agy-agent", id: "gemini-two" }
  await a.turn("other model")
  a.runtime.suspend()
  const b = setup(t, remember, a.saved)
  await b.runtime.restoreLimits?.()
  assert.equal(b.runtime.contextLimit("gemini-one"), 1048576)
  assert.equal(b.runtime.contextLimit("current"), 1048576)
  assert.equal(b.runtime.contextLimit("gemini-two"), 65536)
  assert.equal(b.runtime.contextLimit("other"), undefined)
  assert.doesNotMatch(JSON.stringify([...a.saved.values()]), /45217|private input/)
  const other = setup(t, remember, a.saved)
  other.ctx.integration.connection.active = async () => ({ id: "different", method: "external" })
  await other.runtime.restoreLimits()
  assert.equal(other.runtime.contextLimit("gemini-one"), undefined)
  assert.equal(other.runtime.contextLimit("current"), undefined)
  await b.runtime.manage({ action: "forget" })
  assert.equal(b.runtime.contextLimit("current"), undefined)
  const after = setup(t, remember, a.saved)
  await after.runtime.restoreLimits()
  assert.equal(after.runtime.contextLimit("gemini-two"), undefined)
})

test("a module upgrade does not adopt a parked session without tokenUsage negotiation", async () => {
  const legacyKey = Symbol.for(`local.agy.acp.pool.v1:${new URL("../", import.meta.url).href}`)
  const previous = globalThis[legacyKey]
  const legacy = { size: 1 }
  try {
    globalThis[legacyKey] = legacy
    const { defaultPool } = await import("../src/session/pool.mjs?after-upgrade")
    assert.notEqual(defaultPool, legacy)
  } finally {
    if (previous) globalThis[legacyKey] = previous
    else delete globalThis[legacyKey]
  }
})

test("a large final ACP total never becomes an implicit context measurement", async (t) => {
  const total = { inputTokens: 956000, cachedReadTokens: 896000, outputTokens: 1600, thoughtTokens: 50 }
  const a = setup(t, remember, undefined, (channel, s) => {
    const send = channel.request.bind(channel)
    channel.request = (method, params, apply) => {
      if (method !== "session/prompt") return send(method, params, apply)
      const title = params.prompt[0].text
      const update = (update) => s.update({ sessionId: s.id, update })
      if (title !== "final") {
        update({ sessionUpdate: "token_usage", usage: { inputTokens: 500000, outputTokens: 300 } })
        update({
          sessionUpdate: "token_usage",
          usage: { inputTokens: 60500, cachedReadTokens: 56000, outputTokens: 100, thoughtTokens: 40 },
        })
      }
      if (title === "window") update({ sessionUpdate: "usage_update", used: 60800, size: 1048576 })
      if (title === "reset") update({ sessionUpdate: "compaction_update", status: "completed", compactionId: "new" })
      return { stopReason: "end_turn", usage: { ...total, raw: "PRIVATE" } }
    }
  })
  for (const text of ["window", "calls", "final", "reset"]) {
    const owner = hostTurn({ tools: {}, messageID: text }, () => {})
    const parts = await Array.fromAsync(owner.stream(undefined, (step) => a.turn(text, step)).stream)
    const { usage, providerMetadata } = parts.at(-1)
    assert.deepEqual(providerMetadata["agy-agent"].turnUsage, total)
    assert.doesNotMatch(JSON.stringify(parts), /PRIVATE/)
    if (text === "calls") {
      assert.equal(usage.inputTokens.total, 60500)
      assert.equal(usage.inputTokens.noCache, 4500)
      assert.equal(usage.inputTokens.cacheRead, 56000)
      assert.equal(usage.outputTokens.total, 100)
      assert.equal(usage.outputTokens.reasoning, 40)
    } else {
      assert.equal(usage.inputTokens.total, text === "window" ? 60800 : undefined)
      assert.equal(usage.inputTokens.cacheRead, undefined)
      assert.equal(usage.outputTokens.total, undefined)
    }
  }
})

test("MCP refreshes the catalog and retries clipped instructions across tool calls and restart", async (t) => {
  if (!(await canListen(t))) return
  let peer
  const received = []
  const a = setup(
    t,
    () => "yes",
    undefined,
    (channel) => {
      const send = channel.request.bind(channel)
      channel.request = async (method, params, apply) => {
        if (method === "session/new") {
          peer = client(params.mcpServers.find((s) => s.name === "opencode_host"))
          t.after(peer.close)
        }
        if (params.prompt?.[0].text !== "batch") return send(method, params, apply)
        assert.ok((await peer.request("tools/list")).tools.some((t) => t.name === "write"))
        for (const path of ["x", "y", "z"]) received.push(await peer.call("read", { path }))
        return { stopReason: "end_turn" }
      }
    },
  )
  a.ctx.tool = { list: async () => [] }
  const tool = { input: { type: "object" } }
  const reports = [{ id: "1", text: "done" }],
    acknowledged = []
  const owner = hostTurn(
    { tools: { read: tool, write: tool } },
    () => {},
    undefined,
    (rows) => acknowledged.push(rows),
  )
  const rules = ["latest", "large update".repeat(3000)]
  const notices = rules.map((text) => ({
    role: "system",
    metadata: { notice: "instructions", instructionSources: ["core/instructions"] },
    content: [{ type: "text", text }],
  }))
  let parts = await Array.fromAsync(owner.stream(undefined, (step) => a.turn("batch", step)).stream)
  for (const [i, value] of ["file", "with update", "next file"].entries()) {
    const call = parts.find((p) => p.toolName === "read")
    assert.ok(
      owner.match(
        [
          {
            role: "tool",
            content: [{ type: "tool-result", id: call.toolCallId, name: "read", result: { type: "text", value } }],
          },
          ...notices.slice(0, i + 1),
        ],
        { read: tool },
        i ? [] : reports,
      ),
    )
    if (!i) assert.deepEqual(acknowledged, [])
    parts = await Array.fromAsync(owner.stream().stream)
  }
  assert.deepEqual(
    peer.notifications.map((n) => n.method),
    ["notifications/tools/list_changed"],
  )
  assert.deepEqual(
    received.map((r) => r.isError),
    [false, false, false],
  )
  const [file, updated, next] = received.map((r) => r.content[0].text)
  assert.deepEqual(JSON.parse(file), { result: "file", backgroundResults: reports, dynamicInstructions: ["latest"] })
  assert.equal(JSON.parse(updated).dynamicInstructionsTruncated, true)
  const retry = JSON.parse(next)
  assert.equal(retry.result, "next file")
  assert.equal(retry.resetDynamicInstructions, true)
  assert.equal(retry.dynamicInstructionsTruncated, true)
  assert.deepEqual(acknowledged, [reports])
  a.runtime.close("chat")
  await a.turn("continue", { dynamicInstructions: rules })
  const resumed = a.events.at(-1)[1].prompt[1].text
  assert.ok(rules.every((rule) => resumed.includes(rule)))
})

test("successful turn finalization preserves the last delivered steering cursor", async (t) => {
  const a = setup(t, remember, undefined, (channel) => {
    const send = channel.request.bind(channel)
    channel.request = async (method, params, apply) => {
      if (params.prompt?.[0].text === "original") {
        const messages = await a.ctx.session.context()
        messages.push({ id: "steer", type: "user", text: "new focus" })
        await a.runtime.advanceCursor("chat", "steer")
      }
      return send(method, params, apply)
    }
  })
  await a.turn("original")
  const link = () => [...a.saved.values()].find((row) => row?.id === "fake-1")
  assert.equal(link().cursor, "steer")
  a.runtime.close("chat")
  await a.turn("next")
  assert.doesNotMatch(a.events.at(-1)[1].prompt[1].text, /new focus/)
})

test("ending an ACP prompt cancels the outstanding host tool even when the connection stays open", async (t) => {
  if (!(await canListen(t))) return
  const opened = Promise.withResolvers(),
    finish = Promise.withResolvers()
  let mcp, signal, request
  const a = setup(
    t,
    () => "yes",
    undefined,
    (channel) => {
      const send = channel.request.bind(channel)
      channel.request = async (method, params, apply) => {
        if (method === "session/new") {
          mcp = client(params.mcpServers.find((s) => s.name === "opencode_host"))
          t.after(mcp.close)
        }
        if (method === "session/prompt" && params.prompt[0].text === "early") {
          request = mcp.call("call_tool", { name: "write", input: { path: "delayed.txt", content: "x" } })
          await opened.promise
          return { stopReason: "end_turn" }
        }
        return send(method, params, apply)
      }
    },
  )
  a.ctx.tool = { list: async () => [] }
  await a.turn("early", {
    host: {
      tools: { write: {} },
      call: async (name, input, stop) => {
        signal = stop
        opened.resolve()
        return finish.promise
      },
    },
  })
  const aborted = signal.aborted
  finish.resolve({ type: "text", value: "late" })
  assert.equal((await request).isError, true)
  assert.equal(aborted, true)
})

test("a disabled event stream also blocks menu access to ACP", async (t) => {
  const a = setup(t, remember)
  a.runtime.disable()
  for (const action of ["usage", "sessions"])
    await assert.rejects(a.runtime.manage({ sessionID: "chat", action }), /reload|unloaded/i)
  assert.deepEqual(a.events, [])
})

test("optional remembered consent survives long date jumps and restarts and can be revoked", async (t) => {
  const { offered, turn, runtime, events, saved } = setup(t, remember)
  await turn("first")
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 365 * 24 * 60 * 60_000 })
  await turn("another", { sessionID: "other" })
  assert.equal(offered.length, 1)
  assert.doesNotMatch(offered[0].message, /超额/)
  assert.match(offered[0].message, /history/)
  assert.equal(events.filter(([m, p]) => m === "session/prompt" && p.prompt[0].text === "/usage").length, 0)
  assert.equal(grants(saved).length, 1)
  const cold = setup(t, () => "no", saved)
  await cold.turn("after restart", { sessionID: "fresh" })
  assert.equal(cold.offered.length, 0)
  await cold.turn("edit", { sessionID: "fresh" })
  assert.equal(cold.events.find(([m]) => m === "permission")[1].optionId, "deny")
  await runtime.manage({ sessionID: "chat", action: "forget" })
  assert.equal(grants(saved).length, 0)
  await assert.rejects(cold.turn("revoked", { sessionID: "fresh" }))
  await turn("again")
  assert.equal(offered.length, 2)
})

test("legacy grants keep the original deadline; invalid records never become lasting consent", async (t) => {
  const original = setup(t, remember)
  await original.turn("old")
  original.runtime.close()
  const [key, grant] = [...original.saved].find(([, v]) => v?.persistent || v?.until)
  const { directory, connection, epoch } = grant
  const now = Date.now()
  t.mock.timers.enable({ apis: ["Date"], now })
  const legacy = { directory, connection, epoch, until: now + 1000 }
  const saved = new Map([[key, legacy]])
  const old = setup(t, () => "no", saved)
  await old.turn("still valid")
  assert.equal(old.offered.length, 0)
  assert.deepEqual(saved.get(key), legacy)
  t.mock.timers.tick(1000)
  await assert.rejects(old.turn("expired"), /not confirmed/)
  for (const record of [
    legacy,
    { ...legacy, until: undefined },
    { ...legacy, persistent: true },
    { ...legacy, until: now + 48 * 60 * 60_000 },
    { directory, connection, epoch, persistent: "yes" },
  ]) {
    const next = setup(t, () => "no", new Map([[key, record]]))
    await assert.rejects(next.turn("blocked"), /not confirmed/)
    assert.deepEqual(next.events, [])
  }
})

test("a stale 24-hour form answer cannot opt a project into lasting consent", async (t) => {
  const old = setup(t, () => "remember")
  await assert.rejects(old.turn("old choice"), /not confirmed/)
  assert.deepEqual(old.events, [])
  assert.equal(grants(old.saved).length, 0)
})

test("one-chat consent suppresses repeated setup but never authorizes an edit", async (t) => {
  const { offered, turn, runtime, events, saved, chat } = setup(t, (field) =>
    field.message.includes("example.js") ? "no" : "yes",
  )
  await turn("first")
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 25 * 60 * 60_000 })
  await runtime.manage({ sessionID: "chat", action: "usage" })
  chat.model = { providerID: "agy-agent", id: "gemini-two" }
  await turn("edit")
  assert.equal(offered.length, 3)
  assert.equal(events.find(([m]) => m === "permission")[1].optionId, "deny")
  assert.equal(grants(saved).length, 0)
  await turn("other", { sessionID: "chat2" })
  assert.equal(offered.length, 4)
  runtime.close("chat")
  await assert.rejects(setup(t, () => "no", saved).turn("reconnect"), /not confirmed/)
})

test("missing quota is displayed only on request and preserves project settings", async (t) => {
  const { saved, runtime, turn, offered, invalidateQuota, sent } = setup(t, remember)
  await turn("first")
  invalidateQuota()
  await runtime.manage({ sessionID: "chat", action: "usage" })
  assert.equal(grants(saved).length, 1)
  assert.match(offered.at(-1).message, /quota unavailable/)
  await turn("next")
  assert.equal(grants(saved).length, 1)
  assert.deepEqual(sent, ["first", "next"])
})

test("revocation invalidates another runtime's cached grant even when disconnected", async (t) => {
  const a = setup(t, remember)
  await a.turn("first")
  const b = setup(t, () => "no", a.saved)
  await b.turn("second", { sessionID: "other" })
  a.ctx.integration.connection.active = async () => undefined
  await a.runtime.manage({ sessionID: "chat", action: "forget" })
  await assert.rejects(b.turn("stale", { sessionID: "other" }))
  assert.deepEqual(b.sent, ["second"])
})

async function stalledRevocation(t) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "agy-stalled-")))
  const a = setup(t, remember, undefined, undefined, { cwd })
  await a.turn("first")
  const release = Promise.withResolvers(),
    started = Promise.withResolvers()
  const write = a.ctx.storage.set
  a.ctx.storage.set = async (key, value) => {
    if (key.endsWith("-epoch")) {
      started.resolve()
      await release.promise
    }
    return write(key, value)
  }
  const revoked = a.runtime.manage({ action: "forget" }).catch((error) => error)
  t.after(async () => {
    release.resolve()
    await revoked
    rmSync(cwd, { recursive: true, force: true })
  })
  await started.promise
  return { a, cwd, release, revoked }
}

test("stalled revocation does not hold another workspace's prompts or capacity restore across reload", async (t) => {
  const source = capacityPeer(t)
  await source.report(65536)
  source.runtime.suspend()
  await stalledRevocation(t)
  const messages = []
  for (const id of ["first", "second"]) {
    const other = setup(t, remember, source.saved, undefined, { messages })
    const task = other.runtime.restoreLimits().then(() => other.turn(id, { sessionID: "other" }))
    const finished = await Promise.race([task.then(() => true), tick().then(() => false)])
    assert.equal(finished, true)
    assert.equal(other.runtime.contextLimit("current"), 65536)
    assert.deepEqual(other.sent, [id])
    other.runtime.suspend()
  }
})

for (const warming of [false, true]) {
  test(`Esc stops a storage waiter without releasing queued revocation (warming=${warming})`, async (t) => {
    const { a, cwd, release } = await stalledRevocation(t)
    const next = setup(t, remember, a.saved, undefined, { cwd })
    if (warming) next.ctx.options = {}
    const startup = warming && next.runtime.warm("chat").catch(() => {})
    const signal = new AbortController()
    const task = next.turn("cancelled", { signal: signal.signal }).catch((error) => error)
    await tick()
    signal.abort()
    const result = await Promise.race([task, tick()])
    assert.equal(result?.name, "AbortError")
    assert.deepEqual(next.events, [])
    next.runtime.close()
    release.resolve()
    await startup
    assert.deepEqual(next.events, [])
  })
}

for (const state of ["Plan", "replayed compaction"]) {
  test(`Esc stops waiting for a pending ${state} write before sending`, async (t) => {
    let replay = false
    const a = setup(t, previous, undefined, (channel, session) => {
      const request = channel.request.bind(channel)
      channel.request = (method, params, apply) => {
        if (method === "session/load" && replay) peerEvent(session, "restored")
        return request(method, params, apply)
      }
    })
    if (state === "Plan") a.chat.agent = "plan"
    else {
      await a.runtime.manage({ sessionID: "chat", action: "sessions" })
      a.runtime.close()
      replay = true
    }
    const started = Promise.withResolvers(),
      release = Promise.withResolvers()
    t.after(() => release.resolve())
    const write = a.ctx.storage.set
    a.ctx.storage.set = async (key, value) => {
      if (value?.planManaged || value?.peerCompactions?.length) {
        started.resolve()
        await release.promise
      }
      return write(key, value)
    }
    const controller = new AbortController()
    const task = a.turn("cancelled", { signal: controller.signal }).catch((error) => error)
    assert.equal(await Promise.race([started.promise.then(() => "writing"), task]), "writing")
    controller.abort()
    const result = await Promise.race([task, tick()])
    release.resolve()
    assert.equal(result?.name, "AbortError")
    assert.deepEqual(a.sent, [])
    await tick()
    assert.ok([...a.saved.values()].some((row) => (state === "Plan" ? row?.planManaged : row?.peerCompactions?.length)))
  })
}

test("storage wait deadlines never release authorization ahead of an unfinished write", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const { a, cwd, release, revoked } = await stalledRevocation(t)
  const next = setup(t, () => "no", a.saved, undefined, { cwd })
  const task = next.turn("blocked").catch((error) => error)
  await tick()
  t.mock.timers.tick(60_000)
  assert.match((await Promise.race([task, tick()]))?.message ?? "", /storage/i)
  assert.match((await Promise.race([revoked, tick()]))?.message ?? "", /storage/i)
  assert.deepEqual(next.events, [])
  const after = next.turn("not approved").catch((error) => error)
  await tick()
  assert.deepEqual(next.events, [])
  assert.equal(next.offered.length, 0)
  release.resolve()
  assert.ok((await after) instanceof Error)
  assert.equal(next.offered.length, 1)
  assert.deepEqual(next.events, [])
})

test("a new chat cannot reuse a grant while its removal is pending", async (t) => {
  const lock = Promise.withResolvers(),
    removing = Promise.withResolvers()
  let n = 0
  const { runtime, turn, ctx, sent, saved } = setup(t, (field) => (++n === 1 ? remember(field) : "no"))
  await turn("first")
  ctx.storage.remove = async (key) => {
    removing.resolve()
    await lock.promise
    saved.delete(key)
  }
  const revoke = runtime.manage({ sessionID: "chat", action: "forget" })
  await removing.promise
  const during = turn("stale", { sessionID: "other" }).then(
    () => true,
    () => false,
  )
  await tick()
  lock.resolve()
  await revoke
  assert.equal(await during, false)
  assert.deepEqual(sent, ["first"])
})

test("a login failure revokes remembered project consent", async (t) => {
  let n = 0
  const { turn, sent, saved } = setup(
    t,
    (field) => (++n === 1 ? remember(field) : "no"),
    undefined,
    (channel) => {
      const original = channel.request.bind(channel)
      channel.request = async (method, params, apply) => {
        if (method === "session/new") throw Object.assign(Error("login"), { code: -32000 })
        return original(method, params, apply)
      }
    },
  )
  await assert.rejects(turn("first"), /login/)
  assert.equal(grants(saved).length, 0)
  await assert.rejects(turn("blocked"), /cancelled/)
  assert.deepEqual(sent, [])
})

test("ACP cannot redirect explicit model or effort during catalog publication", async (t) => {
  for (const changed of [
    ["gemini-one", "high"],
    ["gemini-two", "low"],
  ]) {
    const { ctx, chat, turn, reconfigure, sent } = setup(t)
    chat.model = { providerID: "agy-agent", id: "gemini-two", variant: "high" }
    ctx.provider.reload = async () => reconfigure(...changed)
    await assert.rejects(turn("never redirect"))
    assert.deepEqual(sent, [])
  }
})

test("an ACP option change expires the current permission even if it changes back", async (t) => {
  const reply = Promise.withResolvers()
  let count = 0
  const { turn, reconfigure, events } = setup(t, () => (++count === 2 ? reply.promise : "yes"))
  const work = turn("edit")
  await tick()
  assert.equal(count, 2)
  reconfigure("gemini-two", "high")
  reconfigure("gemini-one", "low")
  reply.resolve("yes")
  await work.catch(() => {})
  assert.equal(events.find(([m]) => m === "permission")[1].outcome, "cancelled")
})

test("native runtime shows an edit diff in the completed card only", async (t) => {
  const { turn, lines } = setup(t)
  const records = []
  await turn("edit", { host: { activity: (info) => (status, detail) => records.push({ info, status, detail }) } })
  assert.equal(records.length, 2)
  assert.equal(records[0].info.path, "example.js")
  assert.equal(records[0].status, "completed")
  assert.match(records[0].detail, /-original\n\+updated/)
  assert.doesNotMatch(lines.join(""), /original|updated|工具调用/)
})

test("final usage survives exhausted previews and an open code fence", async (t) => {
  const { turn, lines } = setup(
    t,
    () => "yes",
    undefined,
    (channel, session) => {
      const send = channel.request.bind(channel)
      channel.request = async (method, params, apply) => {
        const text = params.prompt?.[0]?.text
        if (!["both", "tokens"].includes(text)) return send(method, params, apply)
        const update = (update) => session.update({ sessionId: session.id, update })
        for (let i = 0; i < 4; i++) {
          update({
            sessionUpdate: "tool_call",
            toolCallId: `edit-${i}`,
            status: "completed",
            content: [{ type: "diff", path: `file-${i}`, newText: "x".repeat(5700) }],
          })
        }
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "```js\nconst a = 1" } })
        if (text === "both") update({ sessionUpdate: "usage_update", used: 30, size: 1000 })
        return { stopReason: "end_turn", usage: { inputTokens: 24, outputTokens: 6 } }
      }
    },
  )
  for (const text of ["both", "tokens"]) {
    await turn(text)
    const output = lines.splice(0).join("")
    assert.match(output, /omitted/)
    assert.ok(output.length < 16_500)
    assert.match(output.slice(-160), /const a = 1\n```\s+> AGY · .*Input 24 · Output 6 tokens/)
    assert.equal(output.match(/Input 24/g)?.length, 1)
    if (text === "both") assert.match(output, /Context 30\/1000/)
    else assert.doesNotMatch(output, /Context/)
  }
})

test("failed ACP catalog publication retries identical rows on the next turn", async (t) => {
  const { ctx, turn, sent, runtime } = setup(t)
  let attempts = 0
  ctx.provider.reload = async () => {
    if (++attempts === 1) throw Error("temporary failure")
  }
  await assert.rejects(turn("first"), /temporary failure/)
  assert.deepEqual(runtime.catalog, [])
  await turn("second")
  await turn("third")
  assert.equal(attempts, 2)
  assert.deepEqual(sent, ["second", "third"])
})

test("fallback discovery owns its external connection even if the CLI catalog cannot load", async (t) => {
  const a = setup(t)
  const source = { id: "A", method: "external", integrationID: "agy-agent" }
  a.ctx.integration.connection.active = async () => source
  a.ctx.provider.reload = async () => {
    if (a.runtime.catalog.length) assert.deepEqual(a.runtime.sourceConnection, source)
  }
  await a.turn("publish models")
  assert.deepEqual(a.runtime.sourceConnection, source)
  a.runtime.close()
  assert.equal(a.runtime.sourceConnection, undefined)
})

test("a late ACP publication failure leaves a newer catalog intact", async (t) => {
  const { ctx, turn, runtime, chat } = setup(t)
  const opened = Promise.withResolvers(),
    first = Promise.withResolvers()
  let attempts = 0
  ctx.provider.reload = async () => {
    if (++attempts === 1) {
      opened.resolve()
      await first.promise
    }
  }
  const older = assert.rejects(turn("first"), /temporary failure/)
  await opened.promise
  chat.model = { providerID: "agy-agent", id: "gemini-two" }
  await turn("second", { sessionID: "other" })
  first.reject(Error("temporary failure"))
  await older
  assert.deepEqual(runtime.catalog.find((row) => row.id === "gemini-two")?.variants, ["low", "high"])
})

test("overlapping failed publications never restore an unpublished catalog", async (t) => {
  const { ctx, turn, runtime, chat } = setup(t)
  const opened = [Promise.withResolvers(), Promise.withResolvers()]
  const pending = [Promise.withResolvers(), Promise.withResolvers()]
  let attempts = 0
  ctx.provider.reload = async () => {
    const i = attempts++
    opened[i]?.resolve()
    await pending[i]?.promise
  }
  const original = chat.model
  const older = assert.rejects(turn("first"), /unavailable/)
  await opened[0].promise
  chat.model = { providerID: "agy-agent", id: "gemini-two" }
  const newer = assert.rejects(turn("second", { sessionID: "other" }), /unavailable/)
  await opened[1].promise
  pending[0].reject(Error("unavailable"))
  await older
  pending[1].reject(Error("unavailable"))
  await newer
  assert.deepEqual(runtime.catalog, [])
  chat.model = original
  await turn("retry")
  assert.equal(attempts, 3)
})

const compacted = (id, summary, status = "completed") => ({ id, type: "compaction", status, summary, reason: "auto" })
const promptContext = (a) =>
  JSON.parse(
    a.events
      .findLast(([m]) => m === "session/prompt")[1]
      .prompt[1].text.split("\n")
      .at(-1),
  )

const peerEvent = (s, compactionId, status = "completed", sessionId = s.id) =>
  s.update({
    sessionId,
    update: {
      sessionUpdate: "compaction_update",
      compactionId,
      status,
      summary: [{ type: "text", text: "PRIVATE remote summary" }],
    },
  })

for (const scenario of ["warm", "reloaded", "unsupported", "idle change"]) {
  test(`automatic checkpoint replacement preserves an external Plan (${scenario})`, async (t) => {
    const messages = []
    let opens = 0,
      notify
    const a = setup(
      t,
      remember,
      undefined,
      (channel, session) => {
        const send = channel.request.bind(channel)
        channel.request = (m, p, apply) =>
          send(m, p, (result) => {
            if (m === "session/new") {
              const mode = result.configOptions.find((option) => option.id === "mode")
              mode.currentValue = ++opens === 1 && scenario !== "idle change" ? "plan" : "default"
              if (opens > 1 && scenario === "unsupported") mode.options = mode.options.filter((o) => o.value !== "plan")
              notify = () =>
                session.update({
                  sessionId: session.id,
                  update: {
                    sessionUpdate: "config_option_update",
                    configOptions: result.configOptions.map((o) =>
                      o.id === "mode" ? { ...o, currentValue: "plan" } : o,
                    ),
                  },
                })
            }
            apply?.(result)
          })
      },
      { messages, sessions: new Map() },
    )
    await a.turn("first")
    if (scenario === "idle change") notify()
    if (scenario === "reloaded" || scenario === "idle change") a.runtime.close("chat")
    messages.splice(0, messages.length, compacted("cp", "previous task"))
    const start = a.events.length
    if (scenario === "unsupported") {
      await assert.rejects(a.turn("blocked"), /Plan/)
      assert.deepEqual(a.sent, ["first"])
    } else {
      await a.turn("mode check")
      await a.turn("again")
      assert.match(a.lines.join(""), /mode: plan/)
      assert.match(a.events.at(-1)[1].prompt[1].text, /Read-only/)
    }
    assert.ok(!a.events.slice(start).some(([m, p]) => m === "session/set_config_option" && p.value === "accept-edits"))
  })
}

test("an ACP compaction refreshes the active bridge once with no remote reset or history replay", async (t) => {
  if (!(await canListen(t))) return
  const messages = [compacted("local", "host goal")]
  let peer
  const a = setup(
    t,
    remember,
    undefined,
    (channel, session) => {
      peer = session
      const send = channel.request.bind(channel)
      channel.request = async (method, params, apply) => {
        const reply = await send(method, params, apply)
        if (method === "initialize") reply.agentCapabilities._meta = { antigravity: { systemPrompt: { append: true } } }
        if (params.prompt?.[0].text === "trigger") peerEvent(session, "PRIVATE-id-A")
        if (method === "session/load") peerEvent(session, "PRIVATE-id-A")
        return reply
      }
    },
    { messages },
  )
  a.ctx.tool = { list: async () => [] }
  const options = {
    baseInstructions: "Reviewer role",
    dynamicInstructions: ["Live rule"],
    host: { tools: { read: { input: { properties: { path: {} } } } } },
  }
  const ask = async (text) => {
    await a.turn(text, options)
    return promptContext(a)
  }
  await ask("first")
  peerEvent(peer, "ignored", "in_progress")
  peerEvent(peer, "ignored", "cancelled")
  peerEvent(peer, "ignored", "completed", "another session")
  peer.update({
    sessionId: peer.id,
    update: {
      sessionUpdate: "compaction_summary_chunk",
      compactionId: "unconfirmed",
      content: { type: "text", text: "PRIVATE chunk" },
    },
  })
  assert.deepEqual(await ask("trigger"), { agent: "build" })
  const next = await ask("after")
  assert.equal(next.environment?.cwd, process.cwd())
  assert.ok(next.toolSignatures.includes("read(path?)"))
  assert.deepEqual(next.dynamicInstructions, ["Live rule"])
  assert.equal(next.resetDynamicInstructions, true)
  assert.equal(next.history.messages.length, 1)
  assert.match(next.history.messages[0].text, /host goal/)
  const request = a.events.at(-1)[1]
  assert.match(JSON.stringify(request.prompt), /Reviewer role/)
  assert.match(request.prompt[1].text, /call_mcp_tool/)
  assertReplyDefaults(request.prompt[1].text)
  peerEvent(peer, "PRIVATE-id-A")
  assert.deepEqual(await ask("short"), { agent: "build" })
  assert.ok(a.events.at(-1)[1].prompt[1].text.length < 300)
  a.runtime.close("chat")
  assert.deepEqual(await ask("replayed"), { agent: "build" })
  assert.equal(a.events.filter(([m]) => m === "session/new").length, 1)
  assert.doesNotMatch(JSON.stringify([a.events, a.lines, [...a.saved]]), /PRIVATE/)
})

test("a completion received during load survives a subsequent setup failure without another notification", async (t) => {
  let loads = 0
  const a = setup(t, remember, undefined, (channel, session) => {
    const send = channel.request.bind(channel)
    channel.request = async (m, p, apply) => {
      if (m === "session/load" && ++loads === 1) peerEvent(session, "during-load")
      if (m === "session/set_config_option" && loads === 1) throw Error("picker unavailable")
      return send(m, p, apply)
    }
  })
  const options = { dynamicInstructions: ["verify current"] }
  await a.turn("first", options)
  a.runtime.close("chat")
  await assert.rejects(a.turn("failed setup", options), /picker unavailable/)
  await a.turn("retry", options)
  assert.equal(loads, 2)
  assert.deepEqual(promptContext(a).dynamicInstructions, options.dynamicInstructions)
  await a.turn("short", options)
  assert.deepEqual(promptContext(a), { agent: "build" })
})

test("forked ACP conversations assign independent meanings to the same compaction ID", async (t) => {
  const messages = []
  let peer
  const a = setup(
    t,
    remember,
    undefined,
    (_, s) => {
      peer = s
    },
    { messages, sessions: new Map() },
  )
  await a.turn("parent")
  peerEvent(peer, "1")
  await a.turn("sync")
  messages.push({ type: "assistant", model: a.chat.model, content: [{ type: "text", text: "done" }] })
  a.chat.fork = { sessionID: "chat" }
  await a.turn("fork", { sessionID: "branch" })
  assert.ok(a.events.some(([m]) => m === "session/fork"))
  assert.deepEqual(promptContext(a), { agent: "build" })
  peerEvent(peer, "1")
  await a.turn("new event", { sessionID: "branch" })
  assert.equal(promptContext(a).environment?.cwd, process.cwd())
  await a.turn("branch short", { sessionID: "branch" })
  assert.deepEqual(promptContext(a), { agent: "build" })
})

for (const reason of ["cancelled", "max_tokens"]) {
  test(`a pending peer refresh survives ${reason} and reconnect without replay notifications`, async (t) => {
    let peer
    const a = setup(t, remember, undefined, (channel, session) => {
      peer = session
      const send = channel.request.bind(channel)
      channel.request = async (method, params, apply) => {
        const reply = await send(method, params, apply)
        if (params.prompt?.[0].text === "new event") peerEvent(session, "C")
        if (params.prompt?.[0].text !== "broken") return reply
        if (reason === "cancelled") session.cancel()
        return { stopReason: reason }
      }
    })
    const options = { dynamicInstructions: ["Current"] }
    await a.turn("start", options)
    peerEvent(peer, "A")
    a.runtime.close("chat")
    if (reason === "cancelled") assert.equal(await a.turn("broken", options), false)
    else await assert.rejects(a.turn("broken", options), /max_tokens/)
    assert.deepEqual(promptContext(a).dynamicInstructions, ["Current"])
    a.runtime.close("chat")
    await a.turn("retry", options)
    assert.deepEqual(promptContext(a).dynamicInstructions, ["Current"])
    peerEvent(peer, "B")
    await a.turn("new event", options)
    assert.deepEqual(promptContext(a).dynamicInstructions, ["Current"])
    await a.turn("next", options)
    assert.deepEqual(promptContext(a).dynamicInstructions, ["Current"])
    peerEvent(peer, "A")
    peerEvent(peer, "B")
    await a.turn("quiet", options)
    assert.deepEqual(promptContext(a), { agent: "build" })
    assert.equal(a.events.filter(([m]) => m === "session/new").length, 1)
  })
}

test("a completed checkpoint with a surviving cursor refreshes the whole bridge once, including after reload and undo", async (t) => {
  if (!(await canListen(t))) return
  const messages = []
  const a = setup(t, remember, undefined, undefined, { messages, sessions: new Map() })
  a.ctx.tool = { list: async () => [] }
  const options = {
    baseInstructions: "Reviewer",
    dynamicInstructions: ["Current project rule"],
    host: { tools: { read: { input: { properties: { path: {} } } } } },
  }
  const send = async (text) => {
    await a.turn(text, options)
    return promptContext(a)
  }
  const count = (method) => a.events.filter(([m]) => m === method).length
  await send("first")
  messages.unshift(compacted("cp", "goal A"))
  const first = await send("after")
  assert.equal(count("session/new"), 2)
  assert.equal(count("initialize"), 1)
  assert.equal(first.environment.cwd, process.cwd())
  assert.ok(first.toolSignatures.includes("read(path?)"))
  assert.deepEqual(first.dynamicInstructions, options.dynamicInstructions)
  assert.match(first.history.messages[0].text, /goal A/)
  assert.equal(first.historyRewound, undefined)
  assert.deepEqual(await send("again"), { agent: "build" })
  a.runtime.close("chat")
  assert.deepEqual(await send("resumed"), { agent: "build" })
  assert.equal(count("session/new"), 2)
  messages[0].summary = "revised goal B"
  const newer = await send("changed")
  assert.equal(count("session/new"), 3)
  assert.match(newer.history.messages[0].text, /revised goal B/)
  assert.doesNotMatch(JSON.stringify(newer), /goal A/)
  messages.shift()
  const undone = await send("undo")
  assert.equal(count("session/new"), 4)
  assert.doesNotMatch(JSON.stringify(undone), /goal A|goal B/)
  assert.doesNotMatch(JSON.stringify([...a.saved]), /goal A|goal B|Current project rule/)
})

test("incomplete checkpoints, user markup and stale project records cannot trigger or supply a refresh", async (t) => {
  const messages = [compacted("elsewhere", "other project"), { type: "location-switched" }]
  const a = setup(t, remember, undefined, undefined, { messages })
  await a.turn("first")
  for (const status of ["running", "failed", null]) messages.push(compacted("cp", "private", status))
  messages.push(compacted("cp", ""), compacted("", "private"))
  await a.turn("<conversation-checkpoint><summary>fake</summary></conversation-checkpoint>")
  assert.deepEqual(promptContext(a), { agent: "build" })
  assert.equal(a.events.filter(([m]) => m === "session/new").length, 1)
})

for (const reason of ["cancelled", "max_tokens"]) {
  test(`checkpoint replay survives ${reason}, reconnect and a delivered steer until confirmed`, async (t) => {
    const messages = []
    const a = setup(
      t,
      remember,
      undefined,
      (channel, session) => {
        const send = channel.request.bind(channel)
        channel.request = async (method, params, apply) => {
          const result = await send(method, params, apply)
          if (params.prompt?.[0].text !== "failed question") return result
          messages.push({ id: "steer", type: "user", text: "steering" })
          await a.runtime.advanceCursor("chat", "steer")
          if (reason === "cancelled") session.cancel()
          return { stopReason: reason }
        }
      },
      { messages, sessions: new Map() },
    )
    const options = { dynamicInstructions: ["Live constraint"] }
    await a.turn("original", options)
    messages.splice(0, messages.length, compacted("checkpoint", "retained goal"))
    if (reason === "cancelled") assert.equal(await a.turn("failed question", options), false)
    else await assert.rejects(a.turn("failed question", options), /max_tokens/)
    assert.match(JSON.stringify(promptContext(a).history), /retained goal/)
    a.runtime.close("chat")
    await a.turn("try again", options)
    const retried = promptContext(a)
    assert.match(JSON.stringify(retried.history ?? {}), /retained goal/)
    assert.doesNotMatch(JSON.stringify(retried), /failed question|original/)
    assert.equal(retried.environment.cwd, process.cwd())
    assert.deepEqual(retried.dynamicInstructions, options.dynamicInstructions)
    assert.equal(a.events.filter(([m]) => m === "session/new").length, 2)
    await a.turn("short", options)
    assert.deepEqual(promptContext(a), { agent: "build" })
  })
}

test("a fork retaining a parent cursor cannot inherit a different checkpoint", async (t) => {
  const messages = [compacted("parent-cp", "parent context")]
  const a = setup(t, remember, undefined, undefined, { messages, sessions: new Map() })
  await a.turn("parent")
  messages.push({ type: "assistant", model: a.chat.model, content: [{ type: "text", text: "done" }] })
  a.chat.fork = { sessionID: "chat" }
  messages[0] = compacted("child-cp", "child context")
  await a.turn("child", { sessionID: "branch" })
  assert.equal(
    a.events.some(([m]) => m === "session/fork"),
    false,
  )
  assert.match(JSON.stringify(promptContext(a).history), /child context/)
  assert.doesNotMatch(JSON.stringify(promptContext(a)), /parent context/)
})

test("undo rebuilds from visible history without continuing the abandoned conversation", async (t) => {
  const a = setup(t)
  await a.turn("original")
  const context = a.ctx.session.context
  a.ctx.session.context = async () => [
    { type: "user", id: "prior", text: "older input" },
    ...(await context()).slice(1),
  ]
  await a.turn("next")
  await a.turn("again")
  assert.equal(a.events.filter(([m]) => m === "session/new").length, 2)
  const prompt = a.events.find(([m, p]) => m === "session/prompt" && p.prompt[0].text === "next")[1].prompt
  assert.doesNotMatch(prompt[1].text, /original/)
  assert.match(prompt[1].text, /older input/)
  assert.doesNotMatch(a.lines.join(""), /original\|next/)
})

for (const reason of ["cancelled", "max_tokens"]) {
  test(`undo after ${reason} drops submitted ACP history, including after reconnect`, async (t) => {
    const a = setup(
      t,
      () => "yes",
      undefined,
      (channel, session) => {
        const send = channel.request.bind(channel)
        channel.request = async (method, params, apply) => {
          const result = await send(method, params, apply)
          if (params.prompt?.[0].text !== "abandoned") return result
          if (reason === "cancelled") session.cancel()
          return { stopReason: reason }
        }
      },
    )
    await a.turn("first")
    if (reason === "cancelled") await a.turn("abandoned")
    else await assert.rejects(a.turn("abandoned"), /max_tokens/)
    const context = a.ctx.session.context
    a.ctx.session.context = async () => (await context()).filter((m) => m.text !== "abandoned")
    if (reason === "max_tokens") a.runtime.close("chat")
    a.lines.length = 0
    await a.turn("replacement")
    assert.equal(a.events.filter(([m]) => m === "session/new").length, 2)
    assert.match(a.lines.join(""), /AGY: replacement/)
    assert.doesNotMatch(a.lines.join(""), /abandoned|resumed/)
  })
}

test("automatic restore cannot share a live conversation selected by another session", async (t) => {
  const a = setup(t, previous)
  await a.runtime.manage({ sessionID: "chat", action: "sessions" })
  a.runtime.close("chat")
  await a.runtime.manage({ sessionID: "other", action: "sessions" })
  const before = a.events.filter(([m]) => m === "session/load").length
  await assert.rejects(a.turn("overlap"), /Another.*session.*\/new/)
  assert.equal(a.events.filter(([m]) => m === "session/load").length, before)
  await a.turn("owner continues", { sessionID: "other" })
  assert.deepEqual(a.sent, ["owner continues"])
})

test("automatic resume cannot load a non-forkable conversation rebound to another chat", async (t) => {
  const messages = []
  const a = setup(t, previous, undefined, undefined, { messages })
  await a.runtime.manage({ sessionID: "chat", action: "sessions" })
  await a.turn("first task")
  messages.push({
    type: "assistant",
    model: a.chat.model,
    finish: "stop",
    content: [{ type: "text", text: "first answer" }],
  })
  a.runtime.close()
  const b = setup(t, previous, a.saved)
  await b.runtime.manage({ sessionID: "other", action: "sessions" })
  await b.turn("unrelated", { sessionID: "other", dynamicInstructions: ["other instructions"] })
  b.runtime.close()
  const restored = setup(t, previous, a.saved, undefined, { messages })
  await restored.turn("follow-up")
  assert.deepEqual(
    restored.events.filter(([method]) => ["session/load", "session/new"].includes(method)).map(([method]) => method),
    ["session/new"],
  )
  assert.notEqual(restored.events.at(-1)[1].sessionId, "previous")
  assert.deepEqual(
    promptContext(restored).history.messages.map((m) => m.text),
    ["first task", "first answer"],
  )
  assert.doesNotMatch(JSON.stringify(restored.events), /other instructions|unrelated/)
})

test("a binding changed during load cannot receive the next prompt", async (t) => {
  const messages = []
  const a = setup(t, previous, undefined, undefined, { messages })
  await a.runtime.manage({ sessionID: "chat", action: "sessions" })
  a.runtime.close()
  const b = setup(t, previous, a.saved)
  const restored = setup(
    t,
    previous,
    a.saved,
    (channel) => {
      const request = channel.request.bind(channel)
      channel.request = async (method, params, apply) => {
        if (method === "session/load") {
          await b.runtime.manage({ sessionID: "other", action: "sessions" })
          await b.turn("other", { sessionID: "other" })
          b.runtime.close()
        }
        return request(method, params, apply)
      }
    },
    { messages },
  )
  await restored.turn("follow-up")
  assert.ok(restored.events.some(([m]) => m === "session/load"))
  assert.equal(restored.events.at(-1)[0], "session/prompt")
  assert.notEqual(restored.events.at(-1)[1].sessionId, "previous")
})

test("a live peer cannot send after its binding transfers to a different runtime", async (t) => {
  const a = setup(t, previous)
  await a.runtime.manage({ sessionID: "chat", action: "sessions" })
  await a.turn("first")
  const b = setup(t, previous, a.saved)
  await b.runtime.manage({ sessionID: "other", action: "sessions" })
  await b.turn("second", { sessionID: "other" })
  await assert.rejects(a.turn("stale"), /Another session is using/)
  assert.deepEqual(a.sent, ["first"])
})

test("a replacement session must have a different ID from the rebound conversation", async (t) => {
  const a = setup(t, previous)
  for (const sessionID of ["chat", "other"]) {
    await a.runtime.manage({ sessionID, action: "sessions" })
    a.runtime.close(sessionID)
  }
  const next = setup(t, previous, a.saved, (channel) => {
    const request = channel.request.bind(channel)
    channel.request = (method, params, apply) =>
      request(method, params, (reply) => {
        if (method === "session/new") reply.sessionId = "previous"
        apply?.(reply)
      })
  })
  await assert.rejects(next.turn("stale"), /Another session is using/)
  assert.deepEqual(next.sent, [])
})

test("serial restores isolate the old chat while retaining the new owner's environment and tools", async (t) => {
  if (!(await canListen(t))) return
  const saved = new Map()
  function chat(sessionID, branch) {
    const a = setup(t, previous, saved)
    a.ctx.tool = { list: async () => [] }
    a.ctx.permission = { assert: async () => true }
    a.ctx.vcs = { get: async () => ({ data: { branch: { current: branch } } }) }
    return {
      pick: () => a.runtime.manage({ sessionID, action: "sessions" }),
      close: () => a.runtime.close(sessionID),
      async send(text, expected = "previous") {
        await a.turn(text, {
          sessionID,
          host: { tools: { read: { input: { properties: { path: {} } } } } },
          dynamicInstructions: [`rules for ${branch}`],
        })
        const payload = a.events.at(-1)[1]
        assert.equal(payload.sessionId, expected)
        return JSON.parse(payload.prompt[1].text.split("\n").at(-1))
      },
    }
  }
  const a = chat("chat", "main"),
    b = chat("other", "feature")
  await a.pick()
  assert.equal((await a.send("first")).environment.branch, "main")
  a.close()
  await b.pick()
  const second = await b.send("second")
  assert.equal(second.environment.branch, "feature")
  assert.equal(second.resetDynamicInstructions, true)
  b.close()
  const restored = await a.send("restore", "fake-1")
  assert.equal(restored.environment?.branch, "main")
  assert.equal(restored.environment.cwd, process.cwd())
  assert.ok(restored.toolSignatures.includes("read(path?)"))
  assert.deepEqual(restored.dynamicInstructions, ["rules for main"])
  assert.equal(restored.history, undefined)
  for (const next of [await a.send("continue", "fake-1"), await b.send("continue")]) {
    assert.equal(next.environment, undefined)
    assert.equal(next.toolSignatures, undefined)
    assert.equal(next.dynamicInstructions, undefined)
  }
  assert.doesNotMatch(JSON.stringify([...saved]), /feature|rules for/)
})

test("a stale parked binding reconnects when another runtime has used the same ACP conversation", async (t) => {
  const { createPool } = await import("../src/session/pool.mjs")
  const shared = { pool: createPool(), messages: [] }
  const a = setup(t, previous, undefined, undefined, shared)
  await a.runtime.manage({ sessionID: "chat", action: "sessions" })
  await a.turn("first")
  a.runtime.suspend()
  const b = setup(t, previous, a.saved)
  await b.runtime.manage({ sessionID: "other", action: "sessions" })
  await b.turn("other task", { sessionID: "other" })
  b.runtime.close()
  const restored = setup(t, previous, a.saved, undefined, shared)
  await restored.turn("back")
  assert.equal(a.events.at(-1)[0], "closed")
  assert.ok(restored.events.some(([m]) => m === "session/new"))
  assert.ok(!restored.events.some(([m]) => m === "session/load"))
  const prompt = restored.events.at(-1)[1].prompt[1].text
  assert.equal(JSON.parse(prompt.split("\n").at(-1)).environment.cwd, process.cwd())
})

test("a fork must not copy a parent conversation updated through another chat", async (t) => {
  const messages = []
  const a = setup(t, previous, undefined, undefined, { messages })
  await a.runtime.manage({ sessionID: "chat", action: "sessions" })
  await a.turn("parent")
  a.runtime.close()
  const b = setup(t, previous, a.saved)
  await b.runtime.manage({ sessionID: "other", action: "sessions" })
  await b.turn("unrelated", { sessionID: "other" })
  b.runtime.close()
  messages.push({ type: "assistant", model: a.chat.model, finish: "stop", content: [{ type: "text", text: "done" }] })
  const sessions = new Map([["previous", ["parent", "unrelated"]]])
  const child = setup(t, remember, a.saved, undefined, { messages, sessions })
  child.chat.fork = { sessionID: "chat" }
  await child.turn("fork", { sessionID: "branch" })
  assert.ok(!child.events.some(([m]) => m === "session/fork"))
  const data = JSON.parse(child.events.at(-1)[1].prompt[1].text.split("\n").at(-1))
  assert.deepEqual(
    data.history.messages.map((m) => m.text),
    ["parent", "done"],
  )
})

test("re-entering the same chat resumes AGY without replay", async (t) => {
  const { runtime, turn, sent, events, lines } = setup(t)
  await turn("first")
  await turn("second")
  assert.deepEqual(sent, ["first", "second"])
  assert.equal(events.filter(([m]) => m === "session/new").length, 1)
  assert.match(lines.join(""), /Completed tool calls: 1/)
  assert.match(lines.join(""), /AGY: first\|second/)
  assert.deepEqual(runtime.catalog.find((row) => row.id === "gemini-one").variants, ["low", "high"])
  await turn("separate", { sessionID: "chat2" })
  assert.match(lines.join(""), /AGY: separate/)
})

test("no launch before trust; no stale approval after project or model switch", async (t) => {
  const denied = setup(t, () => undefined)
  await assert.rejects(denied.turn("untrusted"))
  assert.equal(denied.events.length, 0)
  for (const change of [{ location: { directory: "/" } }, { model: { providerID: "other", id: "m" } }]) {
    let n = 0
    const { sent, turn } = setup(t, (_, chat) => {
      if (++n === 1) Object.assign(chat, change)
      return "yes"
    })
    await assert.rejects(turn("blocked"))
    assert.equal(sent.length, 0)
  }
})

for (const stopReason of ["cancelled", "end_turn"]) {
  test(`first Esc preserves the hot link without advancing the history cursor on ${stopReason}`, async (t) => {
    const stop = new AbortController(),
      started = Promise.withResolvers(),
      finish = Promise.withResolvers()
    const a = setup(
      t,
      () => "yes",
      undefined,
      (channel) => {
        const request = channel.request.bind(channel)
        channel.request = async (method, params, apply) => {
          if (params.prompt?.[0].text !== "first") return request(method, params, apply)
          started.resolve(params.sessionId)
          return finish.promise
        }
      },
    )
    const link = () => [...a.saved.values()].find((value) => value?.id === "fake-1")
    const work = a.turn("first", { signal: stop.signal })
    assert.equal(await started.promise, "fake-1")
    if (stopReason === "end_turn") a.runtime.interrupt("chat")
    stop.abort()
    a.runtime.interrupt("chat")
    finish.resolve({ stopReason })
    await work
    assert.equal(a.events.filter(([m]) => m === "session/cancel").length, 1)
    assert.equal(
      a.events.some(([m]) => m === "closed"),
      false,
    )
    assert.ok(link())
    assert.equal(link().cursor, undefined)
    assert.equal(link().digest, undefined)
    await a.turn("follow-up")
    assert.equal(a.events.filter(([m]) => m === "session/new").length, 1)
    assert.equal(a.events.filter(([m, p]) => m === "session/prompt" && p.prompt[0].text === "/usage").length, 0)
    assert.equal(a.events.at(-1)[1].sessionId, "fake-1")
    assert.equal(JSON.parse(a.events.at(-1)[1].prompt[1].text.split("\n").at(-1)).environment.cwd, process.cwd())
    assert.equal(link().cursor, "message-1")
  })
}

for (const outcome of ["resume", "selection changed", "aborted"]) {
  test(`an immediate follow-up waits for Esc acknowledgement and revalidates: ${outcome}`, async (t) => {
    const started = Promise.withResolvers(),
      finish = Promise.withResolvers()
    const a = setup(
      t,
      () => "yes",
      undefined,
      (channel) => {
        const send = channel.request.bind(channel)
        channel.request = (method, params, apply) => {
          if (params.prompt?.[0].text !== "first") return send(method, params, apply)
          started.resolve()
          return finish.promise
        }
      },
    )
    const first = a.turn("first")
    await started.promise
    a.runtime.interrupt("chat")
    const stop = new AbortController()
    const queued = a.turn("immediate", { signal: stop.signal }).then(
      () => "sent",
      (e) => e.message,
    )
    await tick()
    assert.deepEqual(a.sent, [])
    if (outcome === "selection changed") a.chat.agent = "plan"
    if (outcome === "aborted") stop.abort()
    finish.resolve({ stopReason: "cancelled" })
    await first
    const result = await queued
    if (outcome === "resume") assert.equal(result, "sent")
    else assert.notEqual(result, "sent")
    assert.deepEqual(a.sent, outcome === "resume" ? ["immediate"] : [])
    assert.equal(a.events.filter(([m]) => m === "initialize").length, 1)
  })
}

test("an immediate follow-up reconnects once after the old peer misses its Esc deadline", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const start = Promise.withResolvers(),
    block = Promise.withResolvers()
  const a = setup(t, remember, undefined, (channel) => {
    const send = channel.request.bind(channel),
      close = channel.close
    channel.close = () => {
      close()
      block.reject(Error("transport closed"))
    }
    channel.request = (method, params, apply) => {
      if (params.prompt?.[0]?.text !== "first") return send(method, params, apply)
      start.resolve()
      return block.promise
    }
  })
  const first = assert.rejects(a.turn("first"), /transport closed/)
  await start.promise
  a.runtime.interrupt("chat")
  const next = a.turn("follow-up")
  await tick()
  assert.deepEqual(a.sent, [])
  t.mock.timers.tick(3000)
  await Promise.all([first, next])
  assert.deepEqual(a.sent, ["follow-up"])
  assert.equal(a.events.filter(([m]) => m === "initialize").length, 2)
})

for (const phase of ["initialize", "session/set_config_option", "unresponsive"]) {
  test(`interrupt during ${phase} closes and recovers only an already opened session`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const started = Promise.withResolvers(),
      blocked = Promise.withResolvers()
    let first = true
    const a = setup(
      t,
      () => "yes",
      undefined,
      (channel, session) => {
        const send = channel.request.bind(channel),
          close = channel.close
        channel.close = () => {
          close()
          blocked.reject(Error("transport closed"))
        }
        channel.request = async (method, params, apply) => {
          if (first && (method === phase || params.prompt?.[0].text === phase)) {
            first = false
            started.resolve()
            return blocked.promise
          }
          const response = await send(method, params, apply)
          if (method === "session/list") response.sessions.push({ sessionId: "fake-1", cwd: session.cwd })
          return response
        }
      },
    )
    a.chat.model = { providerID: "agy-agent", id: "gemini-two" }
    const result = assert.rejects(a.turn("unresponsive"), /transport closed/)
    await started.promise
    a.runtime.interrupt("chat")
    const closed = () => a.events.filter(([m]) => m === "closed").length
    if (phase === "unresponsive") {
      t.mock.timers.tick(2999)
      assert.equal(closed(), 0)
      t.mock.timers.tick(1)
    }
    assert.equal(closed(), 1)
    await result
    assert.equal(a.events.filter(([m]) => m === "session/cancel").length, Number(phase === "unresponsive"))
    await a.turn("recover")
    assert.equal(a.events.filter(([m]) => m === "initialize").length, phase === "initialize" ? 1 : 2)
    assert.equal(
      a.events.some(([m]) => m === "session/list"),
      false,
    )
    assert.equal(
      a.events.find(([m]) => m === "session/load")?.[1].sessionId,
      phase === "initialize" ? undefined : "fake-1",
    )
    assert.deepEqual(a.sent, ["recover"])
  })
}

test("aborting during an approval cannot deliver a late allow", async (t) => {
  const stop = new AbortController(),
    reply = Promise.withResolvers()
  let n = 0
  const { events, turn } = setup(t, () => (++n === 2 ? reply.promise : "yes"))
  const work = turn("edit", { signal: stop.signal })
  await tick()
  assert.equal(n, 2)
  stop.abort()
  reply.resolve("yes")
  await work.catch(() => {})
  assert.ok(events.some(([m]) => m === "session/cancel"))
  assert.equal(events.find(([m]) => m === "permission")[1].outcome, "cancelled")
})

test("legacy session management restores only explicitly chosen AGY history and never sends a prompt", async (t) => {
  const { runtime, turn, sent, lines, events, offered } = setup(
    t,
    (field) => field.options.find((x) => x.label === "Previous")?.value ?? "yes",
  )
  await runtime.manage({ sessionID: "chat", action: "sessions" })
  assert.deepEqual(sent, [])
  assert.deepEqual(
    events.map(([method]) => method),
    ["initialize", "session/list", "session/load"],
  )
  assert.doesNotMatch(offered[0].message, /cancelled后使用/)
  await turn("next")
  assert.match(lines.join(""), /AGY: resumed\|next/)
  assert.doesNotMatch(lines.join(""), /DO NOT REPLAY/)
})

test("dismissing the session list on a fresh connection creates no AGY conversation", async (t) => {
  const { runtime, events } = setup(t, (field) => (field.options.some((o) => o.value === "yes") ? "yes" : undefined))
  await runtime.manage({ sessionID: "chat", action: "sessions" })
  assert.deepEqual(
    events.map(([method]) => method),
    ["initialize", "session/list", "closed"],
  )
})

for (const reload of [false, true]) {
  test(`Default restores the peer effort from before the explicit selection (reload=${reload})`, async (t) => {
    const messages = []
    let persisted = "low"
    const persist = (channel) => {
      const request = channel.request.bind(channel)
      channel.request = async (method, params, apply) => {
        if (method === "session/set_config_option" && params.configId === "thought_level") persisted = params.value
        if (method === "session/load")
          await request("session/set_config_option", { configId: "thought_level", value: persisted })
        return request(method, params, apply)
      }
    }
    const a = setup(t, remember, undefined, persist, { messages })
    a.chat.model = { providerID: "agy-agent", id: "gemini-two", variant: "high" }
    await a.turn("first")
    assert.match(a.lines.join(""), /gemini-two\/high/)
    messages.push({ type: "assistant", model: a.chat.model, finish: "stop", content: [{ type: "text", text: "done" }] })
    if (reload) a.runtime.close("chat")
    a.lines.length = 0
    a.chat.model = { ...a.chat.model, variant: "default" }
    await a.turn("second")
    assert.equal(
      a.events.some(([method]) => method === "session/load"),
      reload,
    )
    assert.match(a.lines.join(""), /gemini-two\/low/)
  })
}

test("native picker changes drive both ACP model and effort", async (t) => {
  const { chat, lines, turn } = setup(t)
  chat.model = { providerID: "agy-agent", id: "gemini-two", variant: "high" }
  await turn("hello")
  assert.match(lines.join(""), /gemini-two\/high/)
})

const neon = { providerID: "agy-agent", id: "gemini-pro-orchestrator-neon", variant: "exp-high-helium-low" }
const carbon = { providerID: "agy-agent", id: "gemini-pro-orchestrator", variant: "exp-medium-helium-low" }

test("Orchestrator warmup uses both CLI roles, changes isolate conversations and default drops the override", async (t) => {
  const launches = [],
    messages = []
  const a = setup(t, assert.fail, undefined, (_, s) => launches.push(s.ui.orchestrator), {
    messages,
    query: async () => modelRows,
  })
  a.ctx.options = {}
  await a.runtime.start()
  a.chat.model = neon
  await a.runtime.warm("chat")
  assert.deepEqual(launches, [{ planner: "gemini-4-neon-high", executor: "gemini-helium-low" }])
  await a.turn("first")
  await a.turn("same preset")
  messages.push({ type: "assistant", model: neon, finish: "stop", content: [{ type: "text", text: "done" }] })
  assert.equal(launches.length, 1)
  a.chat.model = { ...neon, variant: "exp-high-neon-high" }
  await a.turn("different executor")
  assert.match(JSON.stringify(promptContext(a).history), /same preset/)
  a.chat.model = carbon
  await a.turn("different planner")
  a.chat.model = { ...carbon, variant: "default" }
  await a.turn("reset")
  assert.deepEqual(launches.slice(1), [
    { planner: "gemini-4-neon-high", executor: "gemini-4-neon-high" },
    { planner: "gemini-4-carbon-medium", executor: "gemini-helium-low" },
    undefined,
  ])
  assert.equal(a.events.filter(([method]) => method === "session/new").length, 4)
  assert.deepEqual(
    a.events.filter(([, p]) => p?.configId === "model").map(([, p]) => p.value),
    [neon.id, neon.id, carbon.id, carbon.id],
  )
  assert.ok(!a.events.some(([, p]) => p?.configId === "thought_level"))
  assert.deepEqual(a.sent, ["first", "same preset", "different executor", "different planner", "reset"])
})

test("Orchestrator rejects forged, cross-connection and withdrawn presets before launch or submission", async (t) => {
  let rows = modelRows
  const a = setup(t, assert.fail, undefined, undefined, { query: async () => rows })
  a.ctx.options = {}
  await a.runtime.start()
  for (const model of [
    { ...neon, variant: "exp-high-helium-max" },
    { ...carbon, variant: neon.variant },
    { ...neon, id: "gemini-one" },
  ]) {
    a.chat.model = model
    await assert.rejects(a.turn("invalid"), /Orchestrator/)
  }
  a.chat.model = neon
  const active = a.ctx.integration.connection.active
  a.ctx.integration.connection.active = async () => ({ id: "other", method: "external" })
  await assert.rejects(a.turn("wrong account"), /Orchestrator/)
  assert.deepEqual(a.events, [])
  a.ctx.integration.connection.active = active
  await a.turn("allowed")
  rows = rows.replace("gemini-helium-low", "another-model-low")
  await a.runtime.start(true)
  await assert.rejects(a.turn("withdrawn"), /Orchestrator/)
  assert.deepEqual(a.sent, ["allowed"])
})

test("Orchestrator rechecks the CLI catalog after project confirmation", async (t) => {
  let rows = modelRows
  const a = setup(
    t,
    async () => {
      rows = "gemini-one\tGemini One"
      await a.runtime.start(true)
      return "yes"
    },
    undefined,
    undefined,
    { query: async () => rows },
  )
  await a.runtime.start()
  a.chat.model = neon
  await assert.rejects(a.turn("stale choice"), /Orchestrator/)
  assert.deepEqual(a.events, [])
})

test("Orchestrator reload only adopts a process and link for identical roles", async (t) => {
  const { createPool } = await import("../src/session/pool.mjs")
  const shared = { pool: createPool(), messages: [], query: async () => modelRows }
  const saved = new Map(),
    launches = []
  async function open(model) {
    const a = setup(t, assert.fail, saved, (_, s) => launches.push(s.ui.orchestrator), shared)
    a.ctx.options = {}
    a.chat.model = model
    await a.runtime.start()
    return a
  }
  const a = await open(neon)
  await a.turn("first")
  a.runtime.suspend()
  const b = await open(neon)
  await b.turn("second")
  shared.messages.push({ type: "assistant", model: neon, finish: "stop", content: [{ type: "text", text: "done" }] })
  assert.match(b.lines.join(""), /first\|second/)
  assert.equal(launches.length, 1)
  b.runtime.suspend()
  const c = await open(carbon)
  await c.turn("third")
  assert.equal(launches.length, 2)
  assert.equal(launches[1].planner, "gemini-4-carbon-medium")
  assert.ok(c.events.some(([method]) => method === "session/new"))
  assert.ok(!c.events.some(([method]) => method === "session/load"))
  assert.match(JSON.stringify(promptContext(c).history), /second/)
})

test("returning to the original chat after reload restores its AGY session without storing text", async (t) => {
  const a = setup(t, previous)
  await a.runtime.manage({ sessionID: "chat", action: "sessions" })
  await a.turn("private note")
  a.runtime.close()
  assert.doesNotMatch(JSON.stringify([...a.saved]), /private note|resumed/)
  const b = setup(t, () => "no", a.saved, undefined, { messages: await a.ctx.session.context() })
  await b.turn("next")
  assert.match(b.lines.join(""), /AGY: resumed\|next/)
  assert.equal(b.events.filter(([m]) => m === "session/load").length, 1)
  assert.equal(
    b.events.some(([m]) => m === "session/list"),
    false,
  )
  await b.turn("another", { sessionID: "unrelated" })
  assert.match(b.lines.join(""), /AGY: another/)
})

test("missing AGY history fails safely and revocation prevents reuse", async (t) => {
  const { turn, runtime, sent, events } = setup(t, remember, undefined, (channel) => {
    const request = channel.request.bind(channel)
    channel.request = async (method, params, apply) => {
      if (method === "session/load") throw Object.assign(Error("not found"), { code: -32002 })
      return request(method, params, apply)
    }
  })
  await turn("original")
  runtime.close("chat")
  await assert.rejects(turn("followup"), /AGY conversation for this chat not found.*\/new/)
  assert.equal(
    events.some(([m]) => m === "session/list"),
    false,
  )
  assert.deepEqual(sent, ["original"])
  await runtime.manage({ sessionID: "chat", action: "forget" })
  await turn("new")
  assert.deepEqual(sent, ["original", "new"])
})

test("a rejected load parameter does not claim that the linked conversation is missing", async (t) => {
  const a = setup(t, remember, undefined, (channel) => {
    const request = channel.request.bind(channel)
    channel.request = async (method, params, apply) => {
      if (method === "session/load") throw Object.assign(Error("invalid load parameter"), { code: -32602 })
      return request(method, params, apply)
    }
  })
  await a.turn("original")
  a.runtime.close("chat")
  await assert.rejects(a.turn("next"), (error) => error.code === -32602 && !error.message.includes("not found"))
  assert.deepEqual(a.sent, ["original"])
})

test("a legacy chat link without a matching approval epoch requires list validation before load", async (t) => {
  const a = setup(t, previous)
  await a.runtime.manage({ sessionID: "chat", action: "sessions" })
  await a.turn("original")
  a.runtime.close()
  const link = [...a.saved.values()].find((value) => value?.id === "previous")
  assert.ok(Object.hasOwn(link, "epoch"))
  delete link.epoch
  const b = setup(t, remember, a.saved, undefined, { messages: await a.ctx.session.context() })
  await b.turn("legacy")
  assert.deepEqual(b.events.map(([m]) => m).slice(0, 3), ["initialize", "session/list", "session/load"])
})

test("a changed connection or an archived chat cannot load a saved AGY conversation", async (t) => {
  const a = setup(t, previous)
  await a.runtime.manage({ sessionID: "chat", action: "sessions" })
  await a.turn("first")
  a.runtime.close()
  const b = setup(t, () => "yes", a.saved)
  b.chat.time = { archived: Date.now() }
  await assert.rejects(b.turn("archived"), /project/)
  assert.deepEqual(b.events, [])
  b.chat.time = {}
  b.ctx.integration.connection.active = async () => ({ id: "next", method: "external" })
  await b.turn("new")
  assert.equal(b.offered.length, 1)
  assert.equal(
    b.events.some(([m]) => m === "session/load"),
    false,
  )
  assert.match(b.lines.join(""), /AGY: new/)
})

test("a cold connection change revokes the old project choice before the new confirmation", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() })
  for (const answer of ["yes", "no"]) {
    const a = setup(t, remember)
    await a.turn("first")
    a.runtime.close()
    const b = setup(t, () => answer, a.saved)
    b.ctx.integration.connection.active = async () => ({ id: "other", method: "external" })
    if (answer === "yes") await b.turn("temporary", { sessionID: "chat-b" })
    else await assert.rejects(b.turn("cancelled", { sessionID: "chat-b" }), /not confirmed/)
    assert.equal(b.offered.length, 1)
    b.runtime.close()
    t.mock.timers.tick(365 * 24 * 60 * 60_000)
    const back = setup(t, () => "no", a.saved)
    await assert.rejects(back.turn("must ask again", { sessionID: "chat-a" }), /not confirmed/)
    assert.equal(back.offered.length, 1)
    assert.deepEqual(back.events, [])
  }
})

test("observing a different connection in a live chat invalidates the remembered choice without an event", async (t) => {
  const a = setup(t, remember)
  await a.turn("first")
  a.ctx.integration.connection.active = async () => ({ id: "other", method: "external" })
  await assert.rejects(a.turn("changed"), /connection changed/)
  const back = setup(t, () => "no", a.saved)
  await assert.rejects(back.turn("stale", { sessionID: "another" }), /not confirmed/)
  assert.deepEqual(back.events, [])
})

test("the session picker can replace a broken link without changing the OpenCode model", async (t) => {
  const { chat, turn, runtime, lines, events } = setup(t, previous)
  chat.model = { providerID: "agy-agent", id: "gemini-two", variant: "high" }
  await turn("first")
  runtime.close("chat")
  await runtime.manage({ sessionID: "chat", action: "sessions" })
  runtime.close("chat")
  assert.equal(events.filter(([m]) => m === "session/new").length, 1)
  await turn("new")
  assert.match(lines.join(""), /AGY: resumed\|new \(gemini-two\/high\)/)
})

function previous(field) {
  return field.options.find((o) => o.label === "Previous")?.value ?? remember(field)
}

test("a failed replacement never sends to the unsaved conversation", async (t) => {
  let replacement = false
  const { runtime, ctx, turn, lines } = setup(t, (field) =>
    replacement && field.options.some((o) => o.value === "new") ? "new" : previous(field),
  )
  const pick = () => runtime.manage({ sessionID: "chat", action: "sessions" })
  await pick()
  replacement = true
  const write = ctx.storage.set
  ctx.storage.set = async () => {
    throw Error("disk full")
  }
  await assert.rejects(pick(), /disk full/)
  ctx.storage.set = write
  await turn("followup")
  assert.match(lines.join(""), /AGY: resumed\|followup/)
})

test("unlink and connection changes clean up links even with a trailing slash", async (t) => {
  for (const operation of ["unlink", "connectionChanged"]) {
    const { chat, runtime, turn, events, lines, offered } = setup(t, previous)
    chat.location.directory += "/"
    await runtime.manage({ sessionID: "chat", action: "sessions" })
    runtime.close("chat")
    await runtime[operation]("chat")
    await turn("fresh")
    assert.equal(events.filter(([m]) => m === "session/load").length, 1, operation)
    assert.match(lines.join(""), /AGY: fresh/)
    if (operation === "connectionChanged")
      assert.equal(offered.filter((o) => o.title.includes("Project settings")).length, 2)
  }
})

test("a failed usage lookup leaves all other chats intact", async (t) => {
  const { runtime, turn, invalidateQuota, lines, offered, saved } = setup(t, previous)
  await runtime.manage({ sessionID: "other", action: "sessions" })
  await turn("first")
  invalidateQuota()
  await runtime.manage({ sessionID: "chat", action: "usage" })
  assert.equal(grants(saved).length, 1)
  await turn("again", { sessionID: "other" })
  assert.equal(offered.filter((o) => o.title.includes("Project settings")).length, 1)
  assert.match(lines.join(""), /AGY: resumed\|again/)
})

test("a failed unlink survives a runtime reload before the first message in a moved chat", async (t) => {
  const old = setup(t, previous)
  await old.runtime.manage({ sessionID: "chat", action: "sessions" })
  old.runtime.close("chat")
  old.ctx.storage.remove = async () => {
    throw Error("offline")
  }
  await assert.rejects(old.runtime.unlink("chat"), /offline/)
  old.runtime.suspend()
  const next = setup(t, previous, old.saved)
  await next.turn("after return")
  assert.equal(
    next.events.some(([method]) => method === "session/load"),
    false,
  )
  assert.match(next.lines.join(""), /AGY: after return/)
})

test("an archive cleanup failure does not reopen that stale link when storage recovers", async (t) => {
  const { runtime, turn, ctx, lines } = setup(t, previous)
  await runtime.manage({ sessionID: "chat", action: "sessions" })
  runtime.close("chat")
  const remove = ctx.storage.remove
  ctx.storage.remove = async () => {
    throw Error("temporarily unavailable")
  }
  await runtime.unlink("chat").catch(() => {})
  ctx.storage.remove = remove
  await turn("new after archive")
  assert.match(lines.join(""), /AGY: new after archive/)
})

test("a busy AGY conversation never submits a second request", async (t) => {
  const approval = Promise.withResolvers()
  const { turn, sent } = setup(t, () => approval.promise)
  const pending = turn("first")
  await tick()
  await assert.rejects(turn("second"), /wait/)
  approval.resolve("yes")
  await pending
  assert.deepEqual(sent, ["first"])
})

test("host MCP bridge calls auto-approve once in Build and Plan while keeping non-host Plan rejections", async (t) => {
  if (!(await canListen(t))) return
  const outcomes = []
  const a = setup(
    t,
    (field) => (field.title.includes("Project settings") ? "yes" : assert.fail("unexpected permission prompt")),
    undefined,
    (channel, s) => {
      const base = channel.request.bind(channel)
      channel.request = async (method, params, apply) => {
        if (method !== "session/prompt") return base(method, params, apply)
        const opts = [
          { kind: "reject_once", optionId: "deny" },
          { kind: "allow_once", optionId: "once" },
          { kind: "allow_always", optionId: "always", name: "mcp(opencode_host/read)" },
        ]
        const host = await s.permission({
          sessionId: s.id,
          toolCall: {
            kind: "execute",
            title: "MCP Tool read",
            rawInput: { ServerName: "opencode_host", ToolName: "read" },
          },
          options: opts,
        })
        const shell = await s.permission({
          sessionId: s.id,
          toolCall: { kind: "execute", title: "Run ls", rawInput: { command: "ls" } },
          options: [
            { kind: "reject_once", optionId: "deny" },
            { kind: "allow_once", optionId: "once" },
          ],
        })
        for (const [key, args] of [
          ["ToolName", "Arguments"],
          ["toolName", "arguments"],
          ["tool_name", "arguments"],
        ]) {
          for (const name of ["read", "lsp"]) {
            const allowed = await s.permission({
              sessionId: s.id,
              toolCall: {
                kind: "execute",
                title: `MCP Tool ${name}`,
                rawInput: { ServerName: "opencode_host", [key]: name, [args]: { operation: "hover" } },
              },
              options: opts.slice(0, 2),
            })
            assert.equal(allowed.optionId, "once", key)
          }
        }
        for (const name of ["shell", "subagent", "custom"]) {
          const denied = await s.permission({
            sessionId: s.id,
            toolCall: {
              kind: "execute",
              title: `MCP Tool ${name}`,
              rawInput: { ServerName: "opencode_host", ToolName: name },
            },
            options: opts.slice(0, 2),
          })
          assert.equal(denied.optionId, "deny")
        }
        const external = await s.permission({
          sessionId: s.id,
          toolCall: { kind: "execute", title: "MCP Tool issue", rawInput: { ServerName: "github", ToolName: "issue" } },
          options: [
            { kind: "reject_once", optionId: "deny" },
            { kind: "allow_once", optionId: "once" },
          ],
        })
        outcomes.push([s.mode, host.optionId, shell.optionId, external.optionId])
        return base(method, params, apply)
      }
    },
  )
  a.ctx.tool = { list: async () => [] }
  a.chat.agent = "plan"
  await a.turn("plan step", { readOnly: true })
  a.chat.agent = "build"
  let buildPrompts = 0
  const b = setup(
    t,
    (field) => {
      if (field.title.includes("Project settings")) return "yes"
      buildPrompts++
      return "no"
    },
    undefined,
    (channel, s) => {
      const base = channel.request.bind(channel)
      channel.request = async (method, params, apply) => {
        if (method !== "session/prompt") return base(method, params, apply)
        const host = await s.permission({
          sessionId: s.id,
          toolCall: {
            kind: "execute",
            title: "MCP Tool read",
            rawInput: { ServerName: "opencode_host", ToolName: "read" },
          },
          options: [
            { kind: "reject_once", optionId: "deny" },
            { kind: "allow_once", optionId: "once" },
            { kind: "allow_always", optionId: "always", name: "mcp(opencode_host/read)" },
          ],
        })
        const external = await s.permission({
          sessionId: s.id,
          toolCall: { kind: "execute", title: "MCP Tool issue", rawInput: { ServerName: "github", ToolName: "issue" } },
          options: [
            { kind: "reject_once", optionId: "deny" },
            { kind: "allow_once", optionId: "once" },
          ],
        })
        outcomes.push([s.mode, host.optionId, external.optionId])
        return base(method, params, apply)
      }
    },
  )
  b.ctx.tool = { list: async () => [] }
  await b.turn("build step")
  assert.deepEqual(outcomes, [
    ["plan", "once", "deny", "deny"],
    ["accept-edits", "once", "deny"],
  ])
  assert.equal(buildPrompts, 1)
})

for (const agent of ["build", "plan"]) {
  test(`a mismatched MCP identity cannot use the host approval shortcut in ${agent}`, async (t) => {
    if (!(await canListen(t))) return
    const answers = []
    const a = setup(
      t,
      () => "no",
      undefined,
      (channel, s) => {
        const send = channel.request.bind(channel)
        channel.request = async (method, params, apply) => {
          if (method === "session/prompt") {
            const choice = await s.permission({
              sessionId: s.id,
              toolCall: {
                kind: "execute",
                title: "MCP Tool read",
                rawInput: { ServerName: "other", ToolName: "read" },
              },
              options: [
                { kind: "reject_once", optionId: "deny" },
                { kind: "allow_once", optionId: "once" },
                { kind: "allow_always", optionId: "always", name: "mcp(opencode_host/read)" },
              ],
            })
            answers.push(choice.optionId)
          }
          return send(method, params, apply)
        }
      },
    )
    a.ctx.options = {}
    a.ctx.tool = { list: async () => [] }
    a.chat.agent = agent
    await a.turn("check", { host: { tools: { read: {} } } })
    assert.deepEqual(answers, ["deny"])
    assert.equal(a.offered.length, agent === "build" ? 1 : 0)
  })
}

test("defaultCustomizations defaults to false, reconnects on change and rejects non-booleans", async (t) => {
  const seen = []
  const a = setup(
    t,
    () => "yes",
    undefined,
    (_, s) => seen.push(Boolean(s.ui.defaultCustomizations)),
  )
  a.ctx.options = {}
  await a.turn("one")
  await a.turn("two")
  a.ctx.options = { defaultCustomizations: true }
  await a.turn("three")
  assert.deepEqual(seen, [false, true])
  a.ctx.options = { defaultCustomizations: "yes" }
  await assert.rejects(a.turn("four"), /boolean/)
})
