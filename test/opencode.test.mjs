import { test } from "node:test"
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { crc32, deflateSync } from "node:zlib"
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, realpathSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, isAbsolute, join } from "node:path"
import { once } from "node:events"
import { fileURLToPath, pathToFileURL } from "node:url"
import { createServer } from "node:http"
import { setTimeout as delay } from "node:timers/promises"
import { canListen, stopHost } from "../fixtures/listeners.mjs"
import { visibleText } from "../fixtures/terminal.mjs"
import { contextLabel } from "../src/plugin/tui.mjs"
import { modelRows } from "../fixtures/fake-acp.mjs"

// Even --version creates OpenCode state. Only launch in the isolated HOME.
const cli = (process.env.PATH ?? "")
  .split(delimiter)
  .filter(isAbsolute)
  .map((dir) => join(dir, process.platform === "win32" ? "opencode.exe" : "opencode"))
  .find((path) => existsSync(path))
if (process.env.AGYVORA_REQUIRE_HOST === "1") assert.ok(cli, "The native OpenCode CLI is required")
const id = "agy-agent"
const concrete = { providerID: id, id: "gemini-one" }

async function connectAgy(api) {
  await until(async () => (await api("integration")).some((row) => row.id === id), "missing AGY")
  await api(`integration/${id}/connect/external`, { methodID: "agy-login" })
  return until(async () => {
    const models = (await api("model")).filter((m) => m.providerID === id)
    if (models.some((m) => m.id === concrete.id)) return models
  }, "missing AGY catalog")
}

async function until(check, why) {
  const end = Date.now() + 12_000
  while (Date.now() < end) {
    const value = await check()
    if (value) return value
    await delay(50)
  }
  throw new Error(why)
}

async function isolated(
  t,
  received,
  {
    confirmProject = false,
    canFork = false,
    reload = false,
    autoCompact = false,
    personal = false,
    terminal = false,
    preview = false,
  } = {},
) {
  const requests = []
  const pairs = []
  const together = Promise.withResolvers()
  const release = Promise.withResolvers()
  t.after(release.resolve)
  const example = createServer(async (req, res) => {
    let body = ""
    for await (const chunk of req) body += chunk
    const { messages, tools, model } = JSON.parse(body)
    requests.push(body)
    const last = messages.filter((m) => m.role === "user").at(-1)
    received.push(JSON.stringify(last.content))
    if (received.at(-1).includes("other chat")) received.switchedHistory = JSON.stringify(messages)
    let content = "example answer"
    if (/inspect (alpha|beta)/.test(received.at(-1))) {
      pairs.push({ model, messages, tools: (tools ?? []).map((tool) => tool.function.name) })
      if (pairs.length === 2) together.resolve()
      await together.promise // Both provider requests must arrive before either can finish.
      await release.promise
      content = `answer by ${model}`
    }
    if (received.at(-1).includes("review isolated sample")) {
      received.childTools = (tools ?? []).map((t) => t.function.name)
      received.childHistory = JSON.stringify(messages)
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" })
    const chunk = {
      id: "chatcmpl-test",
      model: "offline",
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }],
    }
    const spawnWorker = received.at(-1).includes("request AGY worker") && !messages.some((m) => m.role === "tool")
    if (spawnWorker)
      chunk.choices[0].delta = {
        role: "assistant",
        tool_calls: [
          {
            index: 0,
            type: "function",
            id: "call_child",
            function: {
              name: "subagent",
              arguments: JSON.stringify({
                agent: "worker",
                description: "Ask AGY worker",
                prompt: "check from other provider",
              }),
            },
          },
        ],
      }
    res.write(`data: ${JSON.stringify(chunk)}\n\n`)
    if (received.at(-1).includes("pause here")) return
    chunk.choices = [{ index: 0, delta: {}, finish_reason: spawnWorker ? "tool_calls" : "stop" }]
    res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`)
  })
  example.listen(0, "127.0.0.1")
  await once(example, "listening")
  t.after(() => {
    example.close()
    example.closeAllConnections()
  })
  const baseURL = `http://127.0.0.1:${example.address().port}/v1`
  const temp = join(tmpdir(), "opencode")
  // The automatic check adds an isolated parent HOME. Leave space for
  // /opencode and /oc-XXXXXX/s inside macOS's 104-byte socket path.
  const home = realpathSync(mkdtempSync(join(existsSync(temp) ? temp : tmpdir(), "ag-")))
  const cwd = join(home, "project"),
    config = join(home, "config"),
    plugin = join(home, "plugin")
  mkdirSync(cwd)
  if (personal) {
    const role = spawnSync(process.execPath, [fileURLToPath(new URL("../host-profile.mjs", import.meta.url))], {
      env: { HOME: home },
      timeout: 5000,
    })
    assert.equal(role.status, 0)
    mkdirSync(join(home, ".gemini/config/agents"), { recursive: true })
    writeFileSync(join(home, ".gemini/config/agents/opencode-host-v1.md"), role.stdout)
  }
  for (const args of [
    ["init", "-b", "main"],
    [
      "-c",
      "user.name=test",
      "-c",
      "user.email=test@example.org",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--allow-empty",
      "-m",
      "empty fixture",
    ],
  ]) {
    assert.equal(
      spawnSync("git", args, {
        cwd,
        env: {
          PATH: process.env.PATH,
          HOME: home,
          USERPROFILE: home,
          SystemRoot: process.env.SystemRoot,
          GIT_CONFIG_NOSYSTEM: "1",
        },
      }).status,
      0,
    )
  }
  writeFileSync(join(cwd, "AGENTS.md"), "LOCAL_PROJECT_RULE: prefer native tests.")
  writeFileSync(join(cwd, "blocked.txt"), "DENIED_CONTENT")
  writeFileSync(
    join(cwd, "where.mjs"),
    `
    import { basename } from "node:path"
    console.log("fixture cwd: " + basename(process.cwd()))
  `,
  )
  writeFileSync(
    join(cwd, "hold.mjs"),
    `
    import { writeFileSync, renameSync } from "node:fs"
    writeFileSync("start.pid", String(process.pid))
    renameSync("start.pid", "running.pid")
    setTimeout(() => {}, 15_000)
  `,
  )
  mkdirSync(plugin)
  const exports = { ".": "./index.mjs" }
  if (terminal) {
    exports["./tui"] = "./tui.tsx"
    mkdirSync(join(plugin, "src/plugin"), { recursive: true })
    mkdirSync(join(plugin, "src/shared"), { recursive: true })
    mkdirSync(join(plugin, "src/config"), { recursive: true })
    for (const name of [
      "src/config/compatibility.mjs",
      "src/plugin/menu.mjs",
      "src/shared/messages.mjs",
      "src/plugin/tui.mjs",
      "tui.tsx",
    ]) {
      writeFileSync(join(plugin, name), readFileSync(new URL(`../${name}`, import.meta.url)))
    }
  }
  writeFileSync(join(plugin, "package.json"), JSON.stringify({ name: "test-agy", type: "module", exports }))
  mkdirSync(join(config, "opencode"), { recursive: true })
  writeFileSync(join(config, "opencode/AGENTS.md"), "LOCAL_GLOBAL_RULE")
  mkdirSync(join(config, "opencode/skills/check"), { recursive: true })
  writeFileSync(
    join(config, "opencode/skills/check/SKILL.md"),
    "---\nname: check\ndescription: Check this project\n---\nCHECK_SKILL_BODY\n",
  )
  writeFileSync(
    join(plugin, "index.mjs"),
    `
    import { registerNative } from ${JSON.stringify(new URL("../src/plugin/native.mjs", import.meta.url).href)}
    import { createRuntime } from ${JSON.stringify(new URL("../src/plugin/runtime.mjs", import.meta.url).href)}
    import { registerMenu } from ${JSON.stringify(new URL("../src/plugin/menu.mjs", import.meta.url).href)}
    import { checkHost } from ${JSON.stringify(new URL("../src/config/compatibility.mjs", import.meta.url).href)}
    import { hostPeer } from ${JSON.stringify(new URL("../fixtures/host-peer.mjs", import.meta.url).href)}
    import { defaultPool } from ${JSON.stringify(new URL("../src/session/pool.mjs", import.meta.url).href)}
    import { appendFileSync } from "node:fs"
    import { createHash } from "node:crypto"
    export default { id: "test.agy", async setup(ctx) {
      checkHost(ctx)
      if (${preview}) await ctx.tool.transform(editor => editor.add({
        name: "generate_image", description: "Offline image fixture", options: { codemode: false },
        input: { type: "object", properties: { prompt: { type: "string" } } },
        execute: async (_, { sessionID }) => ({
          content: "Image job image_offline started in the background",
          metadata: { jobID: "image_offline", model: "example/offline",
            path: ${JSON.stringify(home)} + "/opencode/images/" + sessionID + "/image_example" },
        }),
      }))
      // 2.6.7 does not always publish lsp. Exercise the real native tool
      // continuation protocol with an offline read-only implementation.
      await ctx.tool.transform(editor => editor.add({
        name: "lsp", description: "Offline document symbols", options: { codemode: false },
        input: { type: "object", additionalProperties: false, required: ["operation", "path"],
          properties: { operation: { type: "string" }, path: { type: "string" } } },
        execute: async input => ({ content: input.operation + ":" + input.path }),
      }))
      await ctx.websearch.transform(editor => {
        editor.add({ id: "test-search", name: "Offline", execute: async ({query}) =>
          [{ title: "Offline search", content: "local result: " + query, url: "https://example.invalid", time: {} }] })
        editor.default.set("test-search")
      })
      const sessions = ${canFork} ? new Map() : undefined
      const runtime = createRuntime(ctx, {
        pool: ${reload} ? defaultPool : undefined,
        query: async kind => {
          if (kind === "models") return ${JSON.stringify(modelRows)}
          if (${terminal}) appendFileSync(${JSON.stringify(join(home, "cli-queries"))}, kind + "\\n")
          return JSON.stringify({status:"SUCCESS",num_turns:0,usage:{total_tokens:0},command:{name:"usage",data:{
            groups:[{name:"Gemini Models",buckets:[{window:"weekly",remaining_fraction:0.81},{window:"5h",remaining_fraction:0.72}]}]}}})
        },
        transport: s => hostPeer(s, (m,p) => {
        if (m === "session/prompt" && ["check pasted PNG", "swap pasted PNG"].includes(p.prompt[0].text)) {
          const images = p.prompt.filter(b => b.type === "image").map(b => ({
            mime: b.mimeType, digest: createHash("sha256").update(b.data, "base64").digest("hex"),
          }))
          appendFileSync(${JSON.stringify(join(cwd, "received-images"))}, JSON.stringify(images))
        }
        if (m === "session/prompt" && p.prompt[0].text === "check orchestrator" &&
            (s.ui.orchestrator?.planner !== "gemini-4-neon-high" || s.ui.orchestrator?.executor !== "gemini-helium-low")) {
          throw Error("missing Orchestrator roles")
        }
        if (${personal} && m === "session/prompt" && (s.ui.agent !== "opencode-host-v1" || !s.ui.processPerSession)) {
          throw Error("Missing personal host agent or worker isolation")
        }
        if (${Boolean(autoCompact)}) {
          const prompt = p?.prompt
          appendFileSync(${JSON.stringify(join(cwd, "compaction-events"))}, JSON.stringify({
            method: m, id: p?.sessionId, text: prompt?.[0]?.text, context: prompt?.[1]?.text,
            role: p?._meta?.antigravity?.systemPrompt?.append?.includes("LEAD_ROLE")
          }) + "\\n")
          if (prompt?.[0]?.text === "fill window") s.update({ sessionId: s.id, update: {
            sessionUpdate: "token_usage", usage: { inputTokens: 198999, outputTokens: 1, totalTokens: 199000 } } })
          // A separate model contributes to the turn but supplies no window for the active model.
          if (prompt?.[0]?.text === "turn totals only") s.update({ sessionId: s.id, update: {
            sessionUpdate: "token_usage", model: "gemini-two",
            usage: { inputTokens: 1000, cachedReadTokens: 800, outputTokens: 50 } } })
          if (["warm turn", "hot turn"].includes(prompt?.[0]?.text)) {
            const hot = prompt[0].text === "hot turn"
            s.update({ sessionId: s.id, update: { sessionUpdate: "usage_update", used: hot ? 212000 : 14600, size: 1048576 } })
            s.update({ sessionId: s.id, update: { sessionUpdate: "token_usage",
              usage: { inputTokens: 300000, cachedReadTokens: hot ? 299130 : 198000, outputTokens: 100 } } })
          }
          if (prompt?.[0]?.text.startsWith("many calls ")) {
            const update = update => s.update({ sessionId: s.id, update })
            if (prompt[0].text.includes("measured")) {
              update({ sessionUpdate: "usage_update", used: 60800, size: 1048576 })
            }
            for (let i = 0; i < 16; i++) update({ sessionUpdate: "token_usage",
              usage: { inputTokens: 3000 + 100 * i, cachedReadTokens: 56000, outputTokens: 100,
                totalTokens: 59100 + 100 * i } })
          }
          if (prompt?.[0]?.text.startsWith("window at ")) {
            const used = Number(prompt[0].text.slice("window at ".length))
            s.update({ sessionId: s.id, update: { sessionUpdate: "usage_update", used, size: 1048576 } })
          }
        }
        if (${reload}) appendFileSync(${JSON.stringify(join(cwd, "acp-events"))}, m + "\\n")
        if (${reload} && m === "session/prompt" && p.prompt[0].text === "again") {
          const block = p.prompt[1].text
          if (block.length >= 300 || /call_mcp_tool|toolSignatures|"environment"/.test(block)) {
            throw Error("Repeated unchanged OpenCode context after reload")
          }
        }
        if (m === "session/prompt" && p.prompt[0].text === "exhausted") throw Error("AGY quota exhausted")
        if (m === "session/prompt" && p.prompt[0].text === "/usage" && p.prompt.length !== 1) {
          throw Error("Usage request included other data")
        }
        if (m === "session/prompt" && p.prompt[0].text === "second") {
          const body = JSON.stringify(p.prompt.slice(1))
          const update = JSON.parse(p.prompt[1].text.split("\\n").at(-1))
          if (update.environment?.project !== undefined) throw Error("Repeated unchanged project after model switch")
          for (const word of ["example answer","other chat","test attachment","CHECK_SKILL_BODY"]) {
            if (!body.includes(word)) throw Error("Missing context: " + word)
          }
          if (!p.prompt.some(b => b.type === "image" && b.mimeType === "image/png")) throw Error("Missing image")
          if (!p.prompt.some(b => b.type === "resource" && b.resource.mimeType === "application/pdf")) throw Error("Missing PDF")
        }
        if (m === "session/new") {
          const instructions = p._meta?.antigravity?.systemPrompt?.append ?? ""
          if (!instructions.includes("LOCAL_PROJECT_RULE") || !instructions.includes("LOCAL_GLOBAL_RULE")) throw Error("Missing project instructions")
          if (instructions.includes("CHECK_SKILL_BODY")) throw Error("Unrequested skill contents in system prompt")
        }
        if (m === "session/prompt" && p.prompt[0].text === "hello") {
          const { environment } = JSON.parse(p.prompt[1].text.split("\\n").at(-1))
          if (environment?.project !== s.cwd || environment.cwd !== s.cwd) throw Error("Missing initial project directory")
          s.update({ sessionId: s.id, update: { sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "AGY_THOUGHT_FIXTURE" } } })
          for (const status of ["in_progress", "completed"]) {
            s.update({ sessionId: s.id, update: { sessionUpdate: "plan", entries: [{ status, content: "AGY_PLAN_FIXTURE" }] } })
          }
          s.update({ sessionId: s.id, update: { sessionUpdate: "usage_update", used: ${reload ? 300000 : 7}, size: 1048576 } })
          const body = JSON.stringify(p.prompt)
          if (body.includes("CHECK_SKILL_BODY")) throw Error("Invalid on-demand skills")
        }
        if (m === "session/prompt" && p.prompt[0].text === "Expanded prompt") {
          if (!p.prompt[1].text.includes('"requestedAgents":["explore"]')) throw Error("Missing requested agent")
          if (p.prompt[2]?.resource?.uri !== "opencode-attachment://workspace/src/app.ts#L10-L25") throw Error("Invalid file reference")
        }
        if (m === "session/prompt" && p.prompt[0].text === "continue native fork") {
          if (JSON.parse(p.prompt[1].text.split("\\n").at(-1)).history) throw Error("Replayed history on ACP fork")
        }
        if (m === "session/prompt" && p.prompt[0].text === "after steering") {
          if (JSON.parse(p.prompt[1].text.split("\\n").at(-1)).history) throw Error("Replayed delivered steering")
        }
        if (m === "session/prompt" && p.prompt[0].text === "after compact") {
          const data = JSON.parse(p.prompt[1].text.split("\\n").at(-1))
          const summary = data.history?.messages.find(row => row.role === "compaction")
          if (!summary?.text.includes("initial task") || data.environment?.cwd !== s.cwd || !data.toolSignatures?.length) {
            throw Error("Missing post-compaction context")
          }
        }
        if (m === "session/prompt" && p.prompt[0].text === "compact follow-up") {
          const block = p.prompt[1].text
          if (block.length >= 300 || /"history"|"environment"|toolSignatures/.test(block)) {
            throw Error("Repeated compaction context")
          }
        }
        if (m === "session/prompt" && p.prompt[0].text === "fork after steering") {
          const rows = JSON.parse(p.prompt[1].text.split("\\n").at(-1)).history?.messages ?? []
          const users = rows.filter(r => r.role === "user").map(r => r.text)
          if (JSON.stringify(users) !== JSON.stringify(["bridge steer", "Template: sample", "check rounding"])) {
            throw Error("Missing or duplicate inputs in fork: " + JSON.stringify(users))
          }
        }
        if (m === "session/prompt" && p.prompt[0].text === "continue fork") {
          const body = JSON.parse(p.prompt[1].text.split("\\n").at(-1))
          const rows = body.history?.messages ?? []
          if (!rows.some(r => r.role === "user" && r.text === "hello") ||
              !rows.some(r => r.role === "assistant" && r.text.includes("AGY: hello")) ||
              /AGY_PLAN_FIXTURE|AGY_THOUGHT_FIXTURE|fork-notice|agy_view_|agy_usage/.test(JSON.stringify(rows))) {
            throw Error("Unexpected fork history")
          }
        }
        if (m === "session/prompt" && p.prompt[0].text === "edit") {
          s.update({ sessionId: s.id, update: { sessionUpdate: "tool_call", toolCallId: "edit",
            status: "in_progress", kind: "edit", title: "Edit example", locations: [{ path: "example.js" }] } })
        }
        if (m === "session/prompt" && p.prompt[0].text === "separate" && JSON.stringify(p.prompt).includes("other chat")) {
          throw Error("History crossed chats")
        }
      }, sessions) })
      const reportToolError = await registerMenu(ctx, runtime)
      const cleanup = await registerNative(ctx, runtime, reportToolError)
      await ctx.session.hook("context", event => {
        if (event.model.providerID !== "agy-agent" && JSON.stringify(event.messages).includes("AGY_THOUGHT_FIXTURE")) {
          throw Error("AGY reasoning reached a different provider")
        }
      })
      await ctx.session.hook("prompt", event => {
        if (event.prompt.text === "sample") event.prompt.text = "Template: sample"
        if (event.prompt.text === "/expand-me") event.prompt.text = "Expanded prompt"
        if (event.prompt.text === "swap pasted PNG") event.prompt.files.reverse()
      })
      return cleanup
    } }
  `,
  )
  writeFileSync(
    join(config, "opencode/opencode.json"),
    JSON.stringify({
      plugins: [
        {
          package: process.env.AGYVORA_PACKAGE_ROOT || plugin,
          options: {
            confirmProject,
            append: "PROJECT_APPEND",
            agents: { worker: "specialist" },
            ...(personal && { compactHost: true, compactHostScope: "user" }),
          },
        },
      ],
      ...(autoCompact === "foreground" && { compaction: { auto: true, background: false, keep: { tokens: 0 } } }),
      ...(["accounting", "no-background"].includes(autoCompact) && {
        compaction: { auto: true, background: autoCompact === "accounting", buffer: "10%" },
      }),
      permissions: [
        { action: "read", resource: "blocked.txt", effect: "deny" },
        { action: "read", resource: "blocked.png", effect: "deny" },
        { action: "edit", resource: "denied-host.txt", effect: "deny" },
        { action: "edit", resource: "ask-host.txt", effect: "ask" },
        { action: "edit", resource: "sample.txt", effect: "ask" },
      ],
      mcp: {
        servers: {
          docs: {
            type: "local",
            codemode: false,
            command: [process.execPath, fileURLToPath(new URL("../fixtures/docs-mcp.mjs", import.meta.url))],
          },
        },
      },
      providers: {
        example: {
          package: "@opencode/ai/providers/openai-compatible",
          settings: { baseURL, apiKey: "offline" },
          models: { offline: {}, second: {} },
        },
      },
      agents: {
        title: { model: "example/offline" },
        lead: {
          mode: "primary",
          system: "LEAD_ROLE",
          permissions: [{ action: "subagent", resource: "blocked", effect: "deny" }],
        },
        worker: { mode: "all", system: "WORKER_ROLE", model: "agy-agent/gemini-one#high" },
        blocked: { mode: "subagent", model: "example/offline" },
      },
    }),
  )
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    USERPROFILE: home,
    AGYVORA_NODE: process.execPath,
    AGYVORA_PATH: join(home, "no-live-cli"),
    ...(process.platform === "win32" && {
      SystemRoot: process.env.SystemRoot,
      APPDATA: config,
      LOCALAPPDATA: join(home, "data"),
      ComSpec: join(process.env.SystemRoot, "System32", "cmd.exe"),
      PATHEXT: ".COM;.EXE;.BAT;.CMD",
      TEMP: home,
      TMP: home,
    }),
    XDG_CONFIG_HOME: config,
    XDG_DATA_HOME: join(home, "data"),
    XDG_STATE_HOME: join(home, "state"),
    XDG_CACHE_HOME: join(home, "cache"),
    TMPDIR: home,
    OPENCODE_DISABLE_MODELS_FETCH: "1",
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_PASSWORD: crypto.randomUUID(),
  }
  const child = spawn(cli, ["serve", "--hostname", "127.0.0.1", "--port", "0", "--print-logs"], { cwd, env })
  let logs = ""
  child.stdout.on("data", (buf) => {
    logs += buf
  })
  child.stderr.on("data", (buf) => {
    logs += buf
  })
  t.after(async () => {
    if (t.passed === false)
      t.diagnostic(
        logs
          .replaceAll(env.OPENCODE_PASSWORD, "***")
          .split("\n")
          .filter((s) => /error|plugin|warn/i.test(s))
          .join("\n")
          .slice(-1400),
      )
    try {
      await stopHost(child)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
  const url = await until(() => logs.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0], "server startup").catch((e) => {
    throw Error(e.message + ": " + logs.replaceAll(env.OPENCODE_PASSWORD, "***").slice(-600))
  })
  async function api(path, body) {
    const res = await fetch(url + "/api/" + path, {
      method: body ? "POST" : "GET",
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
      headers: {
        "Content-Type": "application/json",
        authorization: "Basic " + Buffer.from(`opencode:${env.OPENCODE_PASSWORD}`).toString("base64"),
      },
    })
    const text = await res.text()
    assert.ok(res.ok, `${path} ${res.status}: ${text.slice(0, 600)}`)
    if (!text) return
    const result = JSON.parse(text)
    return result.data ?? result
  }
  return { api, cwd, pairs, release, requests, url, env }
}

if (process.env.AGYVORA_PACKAGE_ROOT)
  test("Packaged plugin registers its external provider with native OpenCode", async (t) => {
    const { api } = await isolated(t, [])
    await until(async () => (await api("integration")).some((row) => row.id === "agy-agent"), "missing packed provider")
  })

test(
  "OpenCode lists concrete AGY models and selectable Orchestrator pairs without a current alias",
  { skip: !cli },
  async (t) => {
    if (!(await canListen(t)) || !(await canListen(t, true))) return
    const { api } = await isolated(t, [])
    const models = await connectAgy(api)
    assert.ok(!models.some((m) => m.id === "current"))
    const neon = models.find((m) => m.id === "gemini-pro-orchestrator-neon")
    const carbon = models.find((m) => m.id === "gemini-pro-orchestrator")
    assert.equal(neon.name, "Orchestrator (Neon)")
    assert.equal(carbon.name, "Orchestrator (Carbon)")
    assert.equal(models.find((m) => m.id === "gemini-4-neon").name, "Gemini Neon")
    assert.deepEqual(
      neon.variants.map((v) => v.id),
      ["exp-high-helium-low", "exp-high-neon-high"],
    )
    assert.deepEqual(
      carbon.variants.map((v) => v.id),
      ["exp-medium-helium-low", "exp-medium-neon-high"],
    )
    assert.equal(neon.variants[0].settings?.effort, undefined)
    const chat = await api("session", {
      agent: "build",
      model: {
        providerID: id,
        id: neon.id,
        variant: "exp-high-helium-low",
      },
    })
    assert.equal(chat.model.variant, "exp-high-helium-low")
    const path = "session/" + chat.id
    await api(path + "/prompt", { text: "check orchestrator" })
    await until(async () => {
      const answer = (await api(path + "/message")).find((m) => m.type === "assistant" && m.time.completed)
      assert.ok(!answer?.error, answer?.error?.message)
      return answer?.content.some((p) => p.text?.includes("gemini-pro-orchestrator-neon"))
    }, "missing Orchestrator response")
  },
)

test(
  "other providers receive clean generation and compaction requests after switching from AGY",
  { skip: cli ? false : "OpenCode CLI unavailable" },
  async (t) => {
    if (!(await canListen(t)) || !(await canListen(t, true))) return
    const { api, requests } = await isolated(t, [])
    await connectAgy(api)
    for (const text of ["bridge reasoning", "hello"]) {
      await t.test(text, async () => {
        const chat = await api("session", { agent: "build", model: concrete })
        const path = "session/" + chat.id
        await api(path + "/prompt", { text })
        const saved = await until(
          async () => (await api(path + "/message")).find((m) => m.type === "assistant" && m.time.completed),
          "missing AGY reply",
        )
        assert.ok(saved.content.some((p) => p.type === "reasoning" && p.text === "AGY_THOUGHT_FIXTURE"))
        assert.equal(
          saved.content.some((p) => p.name === "Activity"),
          text === "hello",
        )
        await api(path + "/model", { model: { providerID: "example", id: "offline" } })
        const start = requests.length
        await api(path + "/generate", { prompt: "transient question" })
        await api(path + "/compact", {})
        await until(() => requests.length >= start + 2, "missing compact request")
        const [generation, compaction] = requests.slice(start)
        assert.match(generation, /transient question/)
        for (const request of [generation, compaction]) {
          assert.match(request, text === "hello" ? /AGY: hello/ : /public reasoning answer/)
          assert.doesNotMatch(
            request,
            /AGY_THOUGHT_FIXTURE|agy_view_|agy_tool|agy_plan|agy_usage|AGY_PLAN_FIXTURE|> AGY ·|Context 7\//,
          )
        }
      })
    }
  },
)

test(
  "OpenCode surfaces a CLI quota refusal once without contacting other models",
  { skip: cli ? false : "OpenCode CLI unavailable" },
  async (t) => {
    if (!(await canListen(t)) || !(await canListen(t, true))) return
    const received = []
    const { api } = await isolated(t, received)
    await connectAgy(api)
    const chat = await api("session", { agent: "build", model: concrete })
    const path = "session/" + chat.id
    await api(path + "/prompt", { text: "exhausted" })
    const outcome = await until(async () => (await api(path)).outcome, "missing outcome")
    const replies = (await api(path + "/message")).filter((m) => m.type === "assistant")
    assert.equal(outcome, "failed")
    assert.equal(replies.length, 1)
    assert.match(replies[0].error?.message ?? "", /quota exhausted/)
    assert.ok(!replies[0].content.some((p) => p.type === "text" && p.text.includes("额度")))
    assert.deepEqual(received, [])
  },
)

test(
  "a fork notice is handled locally and the first queued question reaches a new AGY conversation",
  {
    skip: cli ? false : "OpenCode CLI unavailable",
  },
  async (t) => {
    if (!(await canListen(t)) || !(await canListen(t, true))) return
    const { api, requests } = await isolated(t, [])
    await connectAgy(api)
    const chat = await api("session", { agent: "build", model: concrete })
    const path = "session/" + chat.id
    await api(path + "/prompt", { text: "hello" })
    await until(async () => (await api(path)).outcome === "succeeded", "missing first reply")
    const fork = await api(path + "/fork", {})
    const target = "session/" + fork.id
    await api(target + "/prompt", { text: "continue fork" })
    const answer = await until(async () => {
      const messages = await api(target + "/message")
      const failed = messages.find((m) => m.type === "assistant" && m.error)
      assert.ok(!failed, failed?.error?.message)
      return messages.find(
        (m) =>
          m.type === "assistant" &&
          m.time.completed &&
          m.content.some((p) => p.type === "text" && p.text.includes("AGY: continue fork")),
      )
    }, "first input lost after fork")
    assert.doesNotMatch(JSON.stringify(answer.content), /fork-notice/)
    assert.deepEqual(requests, [])
  },
)

test(
  "a native fork clones the ACP parent without replaying text, then keeps both conversations independent",
  {
    skip: cli ? false : "OpenCode CLI unavailable",
  },
  async (t) => {
    if (!(await canListen(t)) || !(await canListen(t, true))) return
    const { api } = await isolated(t, [], { canFork: true })
    await connectAgy(api)
    const chat = await api("session", { agent: "build", model: concrete })
    const path = "session/" + chat.id
    async function send(path, text, expected) {
      await api(path + "/prompt", { text })
      await until(async () => {
        const rows = await api(path + "/message")
        const failure = rows.find((m) => m.type === "assistant" && m.error)
        assert.ok(!failure, failure?.error?.message)
        return rows.some(
          (m) =>
            m.type === "assistant" &&
            m.time.completed &&
            m.content.some((p) => p.type === "text" && p.text.includes(expected)),
        )
      }, expected)
    }
    await send(path, "hello", "AGY: hello")
    const fork = await api(path + "/fork", {})
    await send("session/" + fork.id, "continue native fork", "AGY: hello|continue native fork")
    await send(path, "original", "AGY: hello|original")
  },
)

for (const confirmProject of [false, true])
  test(`location reload retains the ACP session (confirmProject=${confirmProject})`, { skip: !cli }, async (t) => {
    if (!(await canListen(t)) || !(await canListen(t, true))) return
    const { api, cwd } = await isolated(t, [], { reload: true, confirmProject })
    const file = join(cwd, "acp-events")
    const events = () => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : [])
    await connectAgy(api)
    const chat = await api("session", { agent: "build", model: { providerID: "example", id: "offline" } })
    const path = `session/${chat.id}`
    await api(path + "/model", { model: concrete })
    if (!confirmProject) {
      await until(() => events().includes("initialize"), "no warmup")
      assert.deepEqual(events(), ["initialize"])
    }
    await api(path + "/prompt", { text: "hello" })
    if (confirmProject) {
      const ask = await until(async () => (await api(path + "/form"))[0], "missing project confirmation")
      assert.deepEqual(events(), [])
      await api(`${path}/form/${ask.id}/reply`, { answer: { choice: "yes" } })
    }
    await until(async () => (await api(path)).outcome === "succeeded", "first prompt")
    await api("location/reload", {})
    await api(path + "/prompt", { text: "again" })
    const second = await until(async () => {
      assert.equal((await api(path + "/form")).length, 0, "the same ACP conversation was already confirmed")
      const rows = await api(path + "/message")
      const failed = rows.find((m) => m.type === "assistant" && m.error)
      assert.ok(!failed, failed?.error.message)
      return rows.flatMap((m) => m.content ?? []).find((p) => p.type === "text" && p.text.includes("again"))
    }, "second prompt")
    const rows = await api(path + "/message")
    assert.equal(
      rows.filter((m) => m.type === "compaction").length,
      0,
      "300K is still far below the 1M window after reload",
    )
    const models = (await api("model")).filter((m) => m.providerID === id)
    assert.ok(!models.some((m) => m.id === "current"))
    assert.equal(models.find((m) => m.id === concrete.id)?.limit.context, 1048576)
    assert.equal(events().filter((m) => m === "initialize").length, 1)
    assert.ok(!events().includes("session/load"))
    assert.match(second.text, /AGY: hello\|again/)
    await api(path + "/prompt", { text: "bridge after reload" })
    await until(async () => {
      const rows = await api(path + "/message")
      const failed = rows.find((m) => m.type === "assistant" && m.error)
      assert.ok(!failed, failed?.error.message)
      return rows.some((m) => m.type === "assistant" && m.content.some((p) => p.text?.includes("tools resumed")))
    }, "host bridge after reload")
    assert.equal(events().filter((m) => m === "initialize").length, 1)
  })

test(
  "interrupting an ACP write withdraws its native permission without changing the target",
  {
    skip: process.platform !== "darwin" ? "Direct ACP writes require macOS" : cli ? false : "OpenCode CLI unavailable",
  },
  async (t) => {
    if (!(await canListen(t)) || !(await canListen(t, true))) return
    const { api, cwd } = await isolated(t, [])
    await connectAgy(api)
    const chat = await api("session", { agent: "build", model: concrete })
    const path = "session/" + chat.id
    await api(path + "/prompt", { text: "bridge wait for write" })
    const request = await until(async () => (await api(path + "/permission"))[0], "missing write prompt")
    assert.deepEqual(request.resources, ["ask-host.txt"])
    await api(path + "/interrupt", { resume: false })
    await until(
      async () => !(await api(path + "/permission")).some((p) => p.id === request.id),
      "stale native permission",
    )
    assert.equal(existsSync(join(cwd, "ask-host.txt")), false)
  },
)

async function team(t, model = concrete, options) {
  const received = []
  const server = await isolated(t, received, options)
  const { api } = server
  await connectAgy(api)
  const chat = await api("session", { agent: "lead", model })
  const path = "session/" + chat.id
  const messages = () => api(path + "/message")
  const answer = (expected) =>
    until(async () => {
      const rows = await messages()
      const failed = rows.find((m) => m.type === "assistant" && m.error)
      assert.ok(!failed, failed?.error.message)
      return rows
        .filter((m) => m.type === "assistant" && m.time.completed)
        .flatMap((m) => m.content.filter((p) => p.type === "text"))
        .find((p) => p.text.includes(expected))?.text
    }, `missing parent reply: ${expected}`).catch(async (e) => {
      throw Error(
        `${e.message}: ` +
          JSON.stringify(
            (await messages()).map((m) => [
              m.type,
              m.text?.slice(0, 130),
              m.content?.map((p) => [p.name, p.text?.slice(0, 130), p.state?.status, p.state?.error]),
            ]),
          ).slice(0, 1600),
      )
    })
  return { ...server, chat, received, messages, answer, send: (text) => api(path + "/prompt", { text }) }
}

// Uncompressed scanlines exercise the host's PNG size policy with synthetic pixels.
function png(width, height, alpha = false) {
  const word = (n) => {
    const bytes = Buffer.alloc(4)
    bytes.writeUInt32BE(n)
    return bytes
  }
  const chunk = (tag, bytes) => {
    const body = Buffer.concat([Buffer.from(tag), bytes])
    return Buffer.concat([word(bytes.length), body, word(crc32(body))])
  }
  const header = Buffer.concat([word(width), word(height), Buffer.from([8, alpha ? 6 : 2, 0, 0, 0])])
  const pixels = Buffer.alloc((width * (alpha ? 4 : 3) + 1) * height)
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(pixels, { level: 0 })),
    chunk("IEND", Buffer.alloc(0)),
  ])
}

test("pasted PNG in a new chat reaches ACP exactly as OpenCode normalized it", { skip: !cli }, async (t) => {
  if (!(await canListen(t)) || !(await canListen(t, true))) return
  const { api, cwd, chat, answer, messages, requests } = await team(t, concrete, { personal: true })
  const path = `session/${chat.id}`
  await api(path + "/agent", { agent: "build" })
  const files = [png(600, 400), png(2100, 64, true), png(1, 1)].map((bytes, i) => ({
    name: `pasted-image-${i}.png`,
    uri: `data:image/png;base64,${bytes.toString("base64")}`,
    ...(i === 0 && { source: { type: "uri", uri: pathToFileURL(join(cwd, "never-opened.png")).href } }),
  }))
  await api(path + "/prompt", { text: "check pasted PNG", files })
  await answer("AGY: check pasted PNG")
  const saved = (await messages()).find((m) => m.type === "user").files
  assert.deepEqual(
    saved.map((file) => file.mime),
    ["image/jpeg", "image/png", "image/png"],
  )
  assert.equal(Buffer.from(saved[1].data, "base64").readUInt32BE(16), 2000, "transparent PNG was resized")
  assert.equal(saved[2].data, files[2].uri.split(",")[1])
  const received = () => readFileSync(join(cwd, "received-images"), "utf8")
  const before = received()
  assert.deepEqual(
    JSON.parse(before),
    saved.map((file) => ({
      mime: file.mime,
      digest: createHash("sha256").update(file.data, "base64").digest("hex"),
    })),
  )
  // Both files have the same name and source. A later hook swapping them
  // before the host resizes either one must still invalidate the request.
  const sameName = files.slice(0, 2).map(({ uri }) => ({ uri, name: "clipboard" }))
  await api(path + "/prompt", { text: "swap pasted PNG", files: sameName })
  const failure = await until(
    async () => (await messages()).find((m) => m.type === "assistant" && m.error)?.error,
    "swapped images must be rejected",
  )
  assert.match(failure.message, /Attachment source or content changed/)
  assert.equal(received(), before, "the second prompt never reached ACP")
  assert.deepEqual(requests, [])
})

test("personal compactHost supports Build and Plan without a project role", { skip: !cli }, async (t) => {
  if (!(await canListen(t)) || !(await canListen(t, true))) return
  const { api, chat, cwd, send, answer } = await team(t, undefined, { personal: true })
  await api(`session/${chat.id}/agent`, { agent: "build" })
  await send("bridge read")
  await answer("native read and glob finished")
  await api(`session/${chat.id}/agent`, { agent: "plan" })
  await send("bridge plan fs")
  await answer("bridge plan fs verified")
  assert.equal(existsSync(join(cwd, "must-not-exist")), false)
  assert.equal(existsSync(join(cwd, ".agents/agents/opencode-host-v1.md")), false)
})

test(
  "OpenCode receives a single Markdown answer, separate reasoning and no synthetic usage tool",
  { skip: !cli },
  async (t) => {
    if (!(await canListen(t)) || !(await canListen(t, true))) return
    const { send, answer, messages } = await team(t)
    await send("bridge markdown")
    await answer("|1|2|")
    const reply = (await messages()).find((m) => m.type === "assistant" && m.time.completed)
    assert.deepEqual(
      reply.content.map((p) => p.type),
      ["reasoning", "text"],
    )
    assert.equal(
      reply.content[1].text,
      "## 结果\n\n**确认** `a` 和 [文档](https://example.org)\n\n```js\nconst a = 42\n```\n\n|a|b|\n|-|-|\n|1|2|",
    )
    assert.equal(contextLabel([reply], reply.model.id), "", "the native footer already has a window reading")
    assert.equal(reply.tokens.input, 777)
    assert.equal(reply.native.turnUsage, undefined, "occupancy alone is not a measured turn cost")
  },
)

function openTerminal({ chat, cwd, env, url }, columns = 160) {
  // macOS script rejects Node's socket-backed stdin. Supply a real pipe
  // and exec script so cleanup still targets the terminal owner.
  const tty = spawn(
    "/bin/bash",
    [
      "-c",
      'exec "$@" < <(/bin/cat)',
      "input",
      "/usr/bin/script",
      "-q",
      "/dev/null",
      "/bin/sh",
      "-c",
      'stty rows 52 cols "$1" && shift && exec "$@"',
      "tui",
      String(columns),
      cli,
      "--server",
      url,
      "--session",
      chat.id,
    ],
    {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...env, TERM: "xterm-256color", LANG: "en_US.UTF-8", COLORTERM: "truecolor" },
    },
  )
  let raw = ""
  tty.stdout.setEncoding("utf8")
  tty.stdout.on("data", (chunk) => {
    if (raw.length < 4_000_000) raw += chunk
  })
  tty.stderr.resume()
  async function screenWith(required) {
    let stable, previous
    return until(
      () => {
        assert.ok(tty.exitCode === null && tty.signalCode === null, "terminal exited before the final frame")
        assert.ok(raw.length < 4_000_000, "terminal exceeded capture limit")
        const current = visibleText(raw)
        if (previous !== current) {
          previous = current
          stable = Date.now()
        }
        return Date.now() - stable >= 350 && required.every((s) => current.includes(s)) && current
      },
      `missing stable terminal output: ${required.join(", ")}`,
    )
  }
  return {
    screenWith,
    keys: (text) => tty.stdin.write(text),
    // The TUI writes state on exit. Close it before the server's after
    // hook removes the temporary HOME, including on assertion failure.
    async close() {
      tty.stdin.end()
      await stopHost(tty)
    },
  }
}

test(
  "macOS terminal renders Markdown and native context and cache without quota polling",
  { skip: !cli || process.platform !== "darwin" },
  async (t) => {
    if (!(await canListen(t)) || !(await canListen(t, true))) return
    const server = await team(t, concrete, { personal: true, terminal: true, autoCompact: "accounting" })
    const { api, chat, send, answer } = server
    await api(`session/${chat.id}/agent`, { agent: "build" })
    await send("bridge markdown")
    await answer("|1|2|")
    const terminal = openTerminal(server)
    try {
      const { screenWith } = terminal
      const quota = /AGY (Edit|Plan|·)|agy_usage|Remaining 5h|周 \d+%|Quota unavailable/
      const initial = await screenWith(["结果", "确认", "777 (9%)"])
      assert.doesNotMatch(initial, quota)
      assert.doesNotMatch(initial, /% cache|本轮缓存/)
      for (const [prompt, window, rate] of [
        ["warm turn", "14.6K (1%)", "66"],
        ["hot turn", "212.0K (20%)", "99.7"],
      ]) {
        await send(prompt)
        await answer(prompt)
        const frame = await screenWith([window])
        const line = frame.split("\n").find((row) => row.includes(window))
        assert.ok(line.includes(`${window} · ${rate}% cache  ctrl+p commands`), line)
        assert.equal(frame.match(/% cache\b/g)?.length, 1)
        assert.doesNotMatch(frame, /本轮缓存/)
      }
      await send("many calls measured footer")
      await answer("many calls measured footer")
      const screen = await screenWith(["60.8K (6%)"])
      assert.doesNotMatch(screen, quota)
      assert.equal(screen.split("60.8K (6%)").length, 2)
      assert.match(screen, /60\.8K \(6%\) · 94% cache/)
      assert.equal(screen.match(/% cache\b/g)?.length, 1)
      assert.doesNotMatch(screen, /957\.6K|957600|777 \(9%\)|本轮缓存/)
      await send("many calls fallback footer")
      await answer("many calls fallback footer")
      // The sidebar also has a separate "93% cached" label.
      const cached = await screenWith(["60.6K (6%) · 93% cache"])
      assert.equal(cached.match(/% cache\b/g)?.length, 1)
      assert.doesNotMatch(cached, /本轮缓存/)
      assert.doesNotMatch(cached, quota)
      await send("turn totals only")
      await answer("turn totals only")
      const totals = await screenWith(["80% cache"])
      assert.doesNotMatch(totals, /93% cache\b|本轮缓存/)
      await send("bridge read")
      await answer("native read and glob finished")
      const final = await screenWith(["345 (8%) · 61% cache"])
      assert.equal(final.match(/% cache\b/g)?.length, 1)
      for (const columns of [64, 80]) {
        const reopened = openTerminal(server, columns)
        try {
          const frame = await reopened.screenWith(["345 (8%)", "ctrl+p commands"])
          if (columns === 64) assert.doesNotMatch(frame, /% cache\b|本轮缓存/)
          else assert.match(frame, /345 \(8%\) · 61% cache  ctrl\+p commands/)
        } finally {
          await reopened.close()
        }
      }
      assert.equal(existsSync(join(server.env.HOME, "cli-queries")), false)
    } finally {
      await terminal.close()
    }
  },
)

test(
  "macOS terminal uses the native palette and /variants for Orchestrator",
  { skip: !cli || process.platform !== "darwin" },
  async (t) => {
    if (!(await canListen(t)) || !(await canListen(t, true))) return
    const server = await team(t, { providerID: id, id: "gemini-pro-orchestrator-neon" }, { terminal: true })
    const { chat, api } = server
    const terminal = openTerminal(server)
    try {
      const { screenWith, keys } = terminal
      await screenWith(["Orchestrator (Neon)"])
      keys("\x10")
      await screenWith(["Open settings"])
      keys("agy")
      const palette = await screenWith(["Agyvora · Help"])
      assert.doesNotMatch(palette, /新建或恢复对话|清除项目关联与确认|配置 Orchestrator/)
      keys("\x1b")
      await screenWith(["Orchestrator (Neon)"])
      keys("/agy")
      await screenWith(["/agy"])
      keys("\r")
      await screenWith(["/agy-doctor", "/agy-usage"])
      keys("\x1b")
      await screenWith(["Orchestrator (Neon)"])
      assert.equal(existsSync(join(server.env.HOME, "cli-queries")), false)
      keys("/agy-usage")
      await screenWith(["/agy-usage"])
      keys("\r")
      await screenWith(["72%", "81%"])
      assert.equal(readFileSync(join(server.env.HOME, "cli-queries"), "utf8"), "usage\n")
      keys("\x1b")
      await screenWith(["Orchestrator (Neon)"])
      keys("/variants")
      await screenWith(["/variants"])
      keys("\r")
      await screenWith(["Select variant", "Default", "exp-high-helium-low", "exp-high-neon-high"])
      // The native variant dialog can be a list without a search field.
      keys("\x1b[B")
      await screenWith(["Select variant", "exp-high-helium-low"])
      keys("\r")
      const chosen = await screenWith(["Orchestrator (Neon)", "exp-high-helium-low"])
      assert.doesNotMatch(chosen, /Select variant/)
      assert.ok(!(await server.messages()).some((m) => m.type === "user" || m.type === "assistant"))
      keys("check orchestrator")
      await screenWith(["check orchestrator"])
      keys("\r")
      await server.answer("AGY: check orchestrator")
      assert.equal((await api(`session/${chat.id}`)).model.variant, "exp-high-helium-low")
    } finally {
      await terminal.close()
    }
  },
)

test(
  "OpenCode compaction refreshes the AGY context once before returning to short follow-ups",
  { skip: !cli },
  async (t) => {
    if (!(await canListen(t)) || !(await canListen(t, true))) return
    const { api, chat, answer, messages, send, requests } = await team(t)
    await send("initial task")
    await answer("AGY: initial task")
    await api(`session/${chat.id}/compact`, {})
    await until(
      async () => (await messages()).some((m) => m.type === "compaction" && m.status === "completed"),
      "missing compaction",
    )
    await send("after compact")
    await answer("AGY: after compact")
    await send("compact follow-up")
    await answer("AGY: after compact|compact follow-up")
    assert.deepEqual(requests, [])
  },
)

test("three real OpenCode checkpoints merge without wrappers or leaking AGY activity", { skip: !cli }, async (t) => {
  if (!(await canListen(t)) || !(await canListen(t, true))) return
  const { api, chat, answer, messages, send, requests } = await team(t)
  const prompts = ["initial task", "Correction: keep offline", "hello"]
  for (const [index, prompt] of prompts.entries()) {
    await send(prompt)
    await answer(`AGY: ${prompt}`)
    await api(`session/${chat.id}/compact`, {})
    const checkpoint = await until(async () => {
      const rows = (await messages()).filter((m) => m.type === "compaction" && m.status === "completed")
      return rows.length === index + 1 && rows[0]
    }, "missing completed checkpoint")
    assert.equal(checkpoint.reason, "manual")
    assert.doesNotMatch(checkpoint.summary, /conversation-checkpoint|<summary>|AGY_.*_FIXTURE|agy_view_|agy_tool/)
    assert.ok(checkpoint.summary.length <= 32_000)
    for (const text of prompts.slice(0, index + 1)) {
      assert.equal(
        checkpoint.summary.split("\n").filter((line) => line.includes("user") && line.includes(text)).length,
        1,
      )
    }
  }
  await send("after compact")
  await answer("AGY: after compact")
  await send("compact follow-up")
  await answer("AGY: after compact|compact follow-up")
  assert.deepEqual(requests, [])
})

test("OpenCode does not repeatedly compact a small AGY context after many model calls", { skip: !cli }, async (t) => {
  if (!(await canListen(t)) || !(await canListen(t, true))) return
  for (const source of ["measured", "fallback"])
    await t.test(source, async (t) => {
      const { cwd, api, chat, send, answer, messages, requests } = await team(
        t,
        { providerID: id, id: "gemini-one" },
        { personal: true, autoCompact: "accounting" },
      )
      await api(`session/${chat.id}/agent`, { agent: "build" })
      const checkpoints = [],
        responses = []
      for (const text of [`many calls ${source} one`, `many calls ${source} two`, "next prompt"]) {
        await send(text)
        await answer(text)
        const rows = await messages()
        checkpoints.push(rows.filter((m) => m.type === "compaction" && m.status === "completed").length)
        responses.push(rows.find((m) => m.type === "assistant" && m.time.completed))
      }
      assert.deepEqual(checkpoints, [0, 0, 0])
      for (const reply of responses.slice(0, 2)) {
        const { input, output, cache, reasoning } = reply.tokens
        assert.equal(input + output + cache.read + cache.write + reasoning, source === "measured" ? 60800 : 60600)
        assert.deepEqual(reply.native.turnUsage, { inputTokens: 956000, cachedReadTokens: 896000, outputTokens: 1600 })
        assert.deepEqual(reply.native.contextWindow, source === "measured" ? { used: 60800, size: 1048576 } : undefined)
      }
      const events = readFileSync(join(cwd, "compaction-events"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
      assert.equal(events.filter((e) => e.method === "session/new").length, 1)
      assert.equal(events.filter((e) => e.method === "session/prompt").length, 3)
      assert.deepEqual(requests, [])
    })
})

test("OpenCode still compacts at the configured AGY context threshold", { skip: !cli }, async (t) => {
  if (!(await canListen(t)) || !(await canListen(t, true))) return
  for (const autoCompact of ["accounting", "no-background"])
    await t.test(autoCompact, async (t) => {
      const { api, chat, send, answer, messages, requests } = await team(
        t,
        { providerID: id, id: "gemini-one" },
        { autoCompact },
      )
      const count = async () =>
        (await messages()).filter((m) => m.type === "compaction" && m.status === "completed").length
      const prompt = async (text) => {
        await send(text)
        await answer(text)
        await until(async () => (await api(`session/${chat.id}`)).outcome === "succeeded", "unfinished prompt")
      }
      await prompt("window at 930000")
      await until(
        async () =>
          (await api("model")).some((m) => m.providerID === id && m.id === "gemini-one" && m.limit.context === 1048576),
        "wrong AGY window",
      )
      await prompt("window at 943718")
      assert.equal(await count(), 0, "the 10% buffer still allows 930,000 tokens")
      await prompt("window at 4000")
      assert.equal(await count(), 1, "a full window without per-call totals still triggers compaction")
      await prompt("after refresh")
      assert.equal(await count(), 1, "the previous high reading must not be reused")
      assert.deepEqual(requests, [])
    })
})

for (const autoCompact of ["default", "foreground"])
  test(
    `OpenCode automatic compaction (${autoCompact}) delivers the admitted rewritten prompt once and resumes short turns`,
    { skip: !cli },
    async (t) => {
      if (!(await canListen(t)) || !(await canListen(t, true))) return
      const { cwd, send, answer, messages, requests } = await team(t, undefined, { autoCompact })
      await send("initial task")
      await answer("AGY: initial task")
      await send("fill window")
      await answer("AGY: initial task|fill window")
      await send("sample")
      await answer("AGY: Template: sample")
      const cp = (await messages()).find((m) => m.type === "compaction" && m.status === "completed")
      assert.equal(cp.reason, "auto")
      await send("compact follow-up")
      await answer("AGY: Template: sample|compact follow-up")
      const events = readFileSync(join(cwd, "compaction-events"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
      const calls = (method) => events.filter((e) => e.method === method)
      assert.equal(calls("initialize").length, 1)
      assert.deepEqual(
        calls("session/new").map((e) => e.role),
        [true, true],
      )
      const prompts = calls("session/prompt")
      assert.deepEqual(
        prompts.map((p) => p.text),
        ["initial task", "fill window", "Template: sample", "compact follow-up"],
      )
      assert.notEqual(prompts[1].id, prompts[2].id)
      assert.equal(prompts[2].id, prompts[3].id)
      const fresh = JSON.parse(prompts[2].context.split("\n").at(-1))
      assert.equal(fresh.environment.cwd, cwd)
      assert.ok(fresh.toolSignatures.length && fresh.agent === "lead")
      assert.match(fresh.history.messages[0].text, /initial task/)
      assert.match(fresh.history.messages[0].text, /AGY: initial task\|fill window/)
      assert.doesNotMatch(prompts[2].context, /Template: sample|historyRewound|agy_tool|Tool result/)
      assert.ok(prompts[3].context.length < 300)
      assert.deepEqual(requests, [])
    },
  )

test(
  "OpenCode retries the checkpoint after an unsuccessful ACP prompt and acknowledges only the successful retry",
  { skip: !cli },
  async (t) => {
    if (!(await canListen(t)) || !(await canListen(t, true))) return
    const { cwd, api, chat, messages, answer, send, requests } = await team(t, undefined, { autoCompact: "default" })
    await send("initial task")
    await answer("AGY: initial task")
    await api(`session/${chat.id}/compact`, {})
    await until(
      async () => (await messages()).some((m) => m.type === "compaction" && m.status === "completed"),
      "missing checkpoint",
    )
    await send("exhausted")
    await until(
      async () => (await messages()).some((m) => m.error?.message?.includes("quota exhausted")),
      "missing failed prompt",
    )
    for (const text of ["after compact", "compact follow-up"]) {
      await send(text)
      await until(
        async () =>
          (await messages()).some(
            (m) =>
              m.type === "assistant" &&
              m.time.completed &&
              m.content.some((p) => p.type === "text" && p.text.includes(text)),
          ),
        `missing ${text}`,
      )
    }
    const events = readFileSync(join(cwd, "compaction-events"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
    const prompts = events.filter((e) => e.method === "session/prompt")
    assert.deepEqual(
      prompts.map((p) => p.text),
      ["initial task", "exhausted", "after compact", "compact follow-up"],
    )
    for (const p of prompts.slice(1, 3)) {
      const data = JSON.parse(p.context.split("\n").at(-1))
      assert.match(data.history.messages[0].text, /initial task/)
      assert.doesNotMatch(p.context, /exhausted|historyRewound/)
      assert.equal(data.environment.cwd, cwd)
      assert.ok(data.toolSignatures.length)
    }
    assert.ok(prompts[3].context.length < 300)
    assert.deepEqual(requests, [])
  },
)

test(
  "OpenCode does not project an unfiltered recent-context after AGY auto compaction and a provider switch",
  { skip: !cli },
  async (t) => {
    if (!(await canListen(t)) || !(await canListen(t, true))) return
    const { api, chat, send, answer, messages, requests } = await team(t, undefined, { autoCompact: "default" })
    const path = `session/${chat.id}`
    await send("initial task")
    await answer("AGY: initial task")
    await send("fill window")
    await answer("AGY: initial task|fill window")
    await send("exhausted")
    await until(
      async () => (await messages()).some((m) => m.error?.message?.includes("quota exhausted")),
      "missing failed prompt",
    )
    const cp = (await messages()).find((m) => m.type === "compaction" && m.status === "completed")
    assert.equal(cp.reason, "auto")
    await api(path + "/model", { model: { providerID: "example", id: "offline" } })
    await api(path + "/generate", { prompt: "transient question" })
    await send("other chat")
    await until(() => requests.length >= 2, "no provider prompt")
    for (const request of requests) {
      assert.match(request, /initial task/)
      assert.doesNotMatch(request, /agy_tool|recent-context|exhausted|Read example|Tool result/)
    }
    assert.equal(cp.metadata?.keepID ?? null, null)
  },
)

test(
  "a confirmed auto-compacted correction remains historical data on fallback fork and the next compaction",
  { skip: !cli },
  async (t) => {
    if (!(await canListen(t)) || !(await canListen(t, true))) return
    const { cwd, api, chat, send, answer, messages } = await team(t, undefined, { autoCompact: "default" })
    const path = `session/${chat.id}`
    await send("initial task")
    await answer("AGY: initial task")
    await send("fill window")
    await answer("AGY: initial task|fill window")
    await send("Correction: use local pricing")
    await answer("Correction noted")
    const child = await api(path + "/fork", {})
    const branch = `session/${child.id}`
    await api(branch + "/prompt", { text: "first on branch" })
    await until(async () => (await api(branch)).outcome === "succeeded", "missing fork answer")
    const events = readFileSync(join(cwd, "compaction-events"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
    const fork = events.find((e) => e.text === "first on branch")
    const prior = JSON.parse(fork.context.split("\n").at(-1)).history.messages
    assert.match(prior.map((m) => m.text).join(" "), /initial task.*use local pricing.*Correction noted/s)
    await api(path + "/compact", {})
    const summary = await until(async () => {
      const checkpoints = (await messages()).filter((m) => m.type === "compaction" && m.status === "completed")
      return checkpoints.length === 2 && checkpoints[0].summary
    }, "missing second checkpoint")
    assert.match(summary, /user.*corrections.*use local pricing[\s\S]*assistant.*Correction noted/)
    assert.equal(summary.split("use local pricing").length, 2)
  },
)

for (const folded of [false, true])
  test(`undoing only an answer discards stale AGY history (folded=${folded})`, { skip: !cli }, async (t) => {
    if (!(await canListen(t)) || !(await canListen(t, true))) return
    const { api, chat, cwd, send, answer, messages } = await team(t, undefined, { autoCompact: "default" })
    const path = `session/${chat.id}`
    if (folded) {
      await send("initial task")
      await answer("AGY: initial task")
      await send("fill window")
      await answer("AGY: initial task|fill window")
    }
    await send("discard this")
    await answer("AGY: discard this")
    const reply = (await messages()).find(
      (m) => m.type === "assistant" && m.content.some((p) => p.text?.includes("discard this")),
    )
    await api(path + "/revert/stage", { messageID: reply.id, files: false })
    await api(path + "/revert/commit", {})
    assert.ok(!(await messages()).some((m) => m.id === reply.id))
    await send("replacement")
    await answer("replacement")
    const events = readFileSync(join(cwd, "compaction-events"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
    const original = events.find((e) => e.text === "discard this"),
      next = events.find((e) => e.text === "replacement")
    assert.notEqual(next.id, original.id)
    assert.doesNotMatch(next.context, /discard this/)
    if (folded) assert.match(next.context, /initial task/)
  })

test("plain steering reaches the same ACP task once and survives a fallback fork", { skip: !cli }, async (t) => {
  if (!(await canListen(t)) || !(await canListen(t, true))) return
  const { api, chat, answer, messages, send } = await team(t)
  const path = "session/" + chat.id
  await send("bridge steer")
  const write = await until(async () => (await api(path + "/permission"))[0], "host approval")
  await api(path + "/prompt", { text: "sample", delivery: "steer" })
  await api(path + "/prompt", { text: "check rounding", delivery: "steer" })
  await api(`${path}/permission/${write.id}/reply`, { decision: "once" })
  await answer("AGY received: steered: Template: sample|check rounding")
  const fork = await api(path + "/fork", {})
  await send("after steering")
  await answer("AGY: after steering")
  assert.equal((await messages()).filter((m) => m.type === "user" && m.text === "Template: sample").length, 1)
  await api(`session/${fork.id}/prompt`, { text: "fork after steering" })
  await until(async () => {
    const rows = await api(`session/${fork.id}/message`)
    const failed = rows.find((m) => m.type === "assistant" && m.error)
    assert.ok(!failed, failed?.error.message)
    return rows.some(
      (m) => m.type === "assistant" && m.content.some((p) => p.text?.includes("AGY: fork after steering")),
    )
  }, "missing reply to fork after steering")
})

test("five simultaneous MCP reads share one native step and return individual errors", { skip: !cli }, async (t) => {
  if (!(await canListen(t)) || !(await canListen(t, true))) return
  const { cwd, send, answer, messages } = await team(t)
  for (const path of ["one.txt", "two.txt", "three.txt", "four.txt"]) writeFileSync(join(cwd, path), "fixture:" + path)
  await send("bridge five reads")
  await answer("four reads and one failure")
  const steps = (await messages()).filter((m) => m.content?.some((p) => p.type === "tool" && p.name === "read"))
  assert.equal(steps.length, 1)
  const calls = steps[0].content.filter((p) => p.name === "read" && !p.executed)
  assert.equal(new Set(calls.map((p) => p.id)).size, 5)
  assert.equal(calls.filter((p) => p.state.status === "completed").length, 4)
})

test("an image generation notice wakes an idle AGY chat with the saved filename", { skip: !cli }, async (t) => {
  if (!(await canListen(t)) || !(await canListen(t, true))) return
  const { api, chat, send, answer, messages, requests } = await team(t, concrete, { personal: true })
  const path = `session/${chat.id}`
  await api(path + "/agent", { agent: "build" })
  await send("initial task")
  await answer("AGY: initial task")
  await until(async () => (await api(path)).outcome === "succeeded", "first turn did not finish")
  // Send the host's completion event directly. No image model or real file is needed.
  await api(path + "/synthetic", {
    description: "Image generation",
    text: '<background-result kind="image" id="image_test" state="completed">\nSaved image: example.png\n</background-result>',
    metadata: { source: "generate_image", jobID: "image_test", state: "completed", path: "example" },
  })
  await answer("Saved image: example.png")
  await send("follow up")
  await answer("follow up")
  const replies = (await messages()).filter((m) => m.type === "assistant")
  assert.equal(replies.flatMap((m) => m.content).filter((p) => p.text?.includes("Saved image: example.png")).length, 1)
  assert.deepEqual(requests, [])
})

test(
  "image preview opens in the native terminal viewer and stays out of subsequent model requests",
  {
    skip: !cli || process.platform !== "darwin",
  },
  async (t) => {
    if (!(await canListen(t)) || !(await canListen(t, true))) return
    const server = await team(t, concrete, { personal: true, terminal: true, preview: true })
    const { api, chat, env, send, answer, messages, requests } = server
    const path = `session/${chat.id}`
    await api(path + "/agent", { agent: "build" })
    await send("bridge image preview")
    await answer("waiting for preview")
    const directory = join(env.HOME, "opencode/images", chat.id)
    const stem = join(directory, "image_example")
    const file = stem + ".jpg"
    mkdirSync(directory, { recursive: true })
    const sample = join(env.HOME, "sample.png")
    writeFileSync(sample, png(32, 32))
    assert.equal(spawnSync("/usr/bin/sips", ["-s", "format", "jpeg", sample, "--out", file], { env }).status, 0)
    const bytes = readFileSync(file)
    const job = (await messages()).flatMap((m) => m.content ?? []).find((p) => p.name === "generate_image")
    assert.equal(job.state.metadata.path, stem)
    const images = async () =>
      (await messages())
        .flatMap((m) => m.content ?? [])
        .filter((p) => p.type === "tool" && p.executed)
        .flatMap((p) => p.state.content ?? [])
        .filter((p) => p.type === "file")
    // Live collapsed groups need rich media. Reopen the same stored file in
    // the classic viewer after removing the temporary original.
    for (const [verbosity, rich_media] of [
      ["low", true],
      ["medium", false],
    ]) {
      env.OPENCODE_CLI_CONFIG_CONTENT = JSON.stringify({
        session: { image_preview: true, verbosity },
        experimental: { rich_media },
      })
      const terminal = openTerminal(server)
      try {
        if (rich_media) {
          await terminal.screenWith(["waiting for preview"])
          await api(path + "/synthetic", {
            description: "Image generation",
            text: `<background-result kind="image" id="image_offline" state="completed">\nImage request finished. Saved image: ${file} (example/offline).\nUse the read tool on this path to view the image.\n</background-result>`,
            metadata: { source: "generate_image", jobID: "image_offline", state: "completed", path: stem },
          })
          await answer(`[Open original](${pathToFileURL(file).href})`)
          const previews = await images()
          assert.equal(previews.length, 1)
          assert.equal(previews[0].uri, `data:image/jpeg;base64,${bytes.toString("base64")}`)
          rmSync(file)
        }
        const screen = await terminal.screenWith(["Open original", "████"])
        const rows = screen.split("\n")
        const row = rows.findIndex((line) => line.includes("████"))
        const col = rows[row].indexOf("████") + 2
        terminal.keys(`\x1b[<0;${col};${row + 1}M\x1b[<0;${col};${row + 1}m`)
        assert.doesNotMatch(await terminal.screenWith(["1 of 1", "█".repeat(32)]), /No preview/)
        terminal.keys("\x1b")
        assert.doesNotMatch(await terminal.screenWith(["waiting for preview", "Open original"]), /1 of 1/)
      } finally {
        await terminal.close()
      }
    }
    await send("follow up")
    await answer("follow up")
    assert.equal((await images()).length, 1)
    await api(path + "/model", { model: { providerID: "example", id: "offline" } })
    await send("other chat")
    await answer("example answer")
    assert.ok(requests.length)
    assert.doesNotMatch(requests.join("\n"), /agy_view_|data:image\/|\/9j\//)
  },
)

test(
  "an AGY supervisor launches native cross-provider tasks in parallel and receives both replies",
  { skip: !cli },
  async (t) => {
    if (!(await canListen(t)) || !(await canListen(t, true))) return
    const { send, answer, pairs, release, messages, received } = await team(t)
    await send("bridge batch")
    const launch = await answer("started workers")
    assert.equal(new Set(launch.match(/ses_[\w]+/g)).size, 2)
    await until(() => pairs.length === 2, "subagents did not overlap")
    assert.deepEqual(pairs.map((p) => p.model).sort(), ["offline", "second"])
    for (const p of pairs) {
      assert.ok(p.tools.includes("read"))
      assert.doesNotMatch(JSON.stringify(p.messages), /bridge batch|LEAD_ROLE/)
      assert.doesNotMatch(JSON.stringify(p.messages), p.model === "second" ? /inspect alpha/ : /inspect beta/)
    }
    release.resolve()
    await answer("answer by offline")
    await answer("answer by second")
    const steps = (await messages()).filter((m) => m.content?.some((p) => p.type === "tool" && p.name === "subagent"))
    assert.equal(steps.length, 1)
    const calls = steps[0].content.filter((p) => p.type === "tool" && p.name === "subagent")
    assert.equal(calls.length, 2)
    assert.ok(calls.every((p) => !p.executed && p.state.status === "completed"))
    await send("bridge blocked worker")
    await answer("blocked by subagent policy")
    assert.ok(!received.some((text) => text.includes("must stay local")))
  },
)

test("independent AGY children can be interrupted and followed up by session ID", { skip: !cli }, async (t) => {
  if (!(await canListen(t)) || !(await canListen(t, true))) return
  const { api, chat, send, answer } = await team(t)
  await send("bridge spawn workers")
  const ids = (await answer("started workers")).match(/ses_[\w]+/g)
  assert.equal(new Set(ids).size, 2)
  const paths = ids.map((id) => `session/${id}`)
  const forms = await Promise.all(
    paths.map(async (path) => {
      const child = await api(path)
      assert.equal(child.parentID, chat.id)
      assert.equal(child.model.variant, "high")
      assert.equal(child.agent, "worker")
      return until(async () => {
        const failure = (await api(path + "/message")).find((m) => m.error)
        assert.ok(!failure, failure?.error.message)
        return (await api(path + "/form"))[0]
      }, "child did not reach independent approval")
    }),
  )
  assert.notEqual(forms[0].id, forms[1].id)
  await api(`${paths[0]}/interrupt`, { resume: false })
  await until(async () => (await api(paths[0])).outcome === "interrupted", "first child still active")
  assert.equal((await api(paths[1] + "/form"))[0].id, forms[1].id)
  await api(`${paths[1]}/form/${forms[1].id}/reply`, { answer: { choice: "yes" } })
  await answer("worker beta done")
  await answer("cancelled")
  await send(`bridge follow worker ${ids[1]}`)
  await answer("worker beta continued")
  assert.equal((await api(paths[1] + "/message")).filter((m) => m.type === "user").length, 2)
})

test("a different provider launches an AGY worker with the configured role and variant", { skip: !cli }, async (t) => {
  if (!(await canListen(t)) || !(await canListen(t, true))) return
  const { send, received, messages } = await team(t, { providerID: "example", id: "offline" })
  await send("request AGY worker")
  await until(async () => {
    const rows = await messages()
    const failed = rows.find((m) => m.error)
    assert.ok(!failed, failed?.error.message)
    return received.some((text) => text.includes("AGY worker reply high"))
  }, "missing AGY reply to external supervisor").catch(async (e) => {
    throw Error(
      `${e.message}: ` + JSON.stringify((await messages()).map((m) => [m.type, m.text?.slice(0, 250)])).slice(0, 1000),
    )
  })
})

test(
  "OpenCode selects AGY and streams in the current session",
  { skip: cli ? false : "OpenCode CLI unavailable" },
  async (t) => {
    if (!(await canListen(t)) || !(await canListen(t, true))) return
    const received = []
    const { api, cwd } = await isolated(t, received, { confirmProject: true })
    const integration = await until(
      async () => (await api("integration")).find((row) => row.id === id),
      "missing AGY",
    ).catch(async () => assert.fail(JSON.stringify(await api("plugin")).slice(0, 900)))
    const method = integration.methods.find((m) => m.type === "external")
    assert.ok(method)
    await api(`integration/${id}/connect/external`, { methodID: method.id })
    const agy = await until(
      async () => (await api("model")).find((m) => m.providerID === id && m.id === "gemini-one"),
      "missing model",
    )
    assert.deepEqual(
      agy.variants.map((v) => v.id),
      ["low", "high"],
    )
    assert.deepEqual(
      (await api("command")).filter((c) => c.name.startsWith("agy")),
      [],
    )
    const balance = await api("rpc/agy-menu/balance", { input: { modelID: agy.id } })
    assert.match(balance.output.text, /72%.*81%/)
    const before = await api("session", { agent: "build" })
    const path = "session/" + before.id
    const select = (model) => api(path + "/model", { model })
    const send = (text) => api(path + "/prompt", { text })
    const form = () =>
      until(async () => {
        const [result] = await api(path + "/form")
        if (!result) {
          if ((await api(path)).outcome === "failed") assert.fail("earlier turn failed")
          const latest = (await api(path + "/message"))
            .find((m) => m.type === "assistant")
            ?.content?.find((p) => p.type === "text")?.text
          if (latest?.trim().startsWith("AGY · ")) assert.fail(latest.slice(0, 350))
        }
        return result
      }, "no native form").catch(async (e) =>
        assert.fail(e.message + ": " + JSON.stringify(await api(path + "/message")).slice(0, 1200)),
      )
    async function confirm(pattern, choice = "yes") {
      const question = await form()
      assert.match(question.fields[0].description, pattern)
      if (choice === "persistent") {
        assert.equal(question.fields[0].options.find((o) => o.value === choice)?.label, "Remember this project")
      }
      await api(`${path}/form/${question.id}/reply`, { answer: { choice } })
    }
    const answered = new Set()
    const answer = (expected) =>
      until(async () => {
        const messages = await api(path + "/message")
        const s = await api(path)
        assert.notEqual(s.outcome, "failed", JSON.stringify(messages[0]))
        const latest = messages.find((m) => m.type === "assistant")?.content?.find((p) => p.type === "text")?.text
        if (s.outcome === "succeeded" && latest?.trim().startsWith("AGY · ")) assert.fail(latest.slice(0, 300))
        // The session outcome and streaming messages are separate snapshots.
        // Token accounting appears on the completed assistant record.
        // The same mode can appear again after switching agents.
        if (s.outcome !== "succeeded") return
        const reply = messages.find(
          (m) =>
            m.type === "assistant" &&
            m.time.completed != null &&
            !answered.has(m.id) &&
            m.content.some((p) => p.type === "text" && p.text.includes(expected)),
        )
        if (reply) answered.add(reply.id)
        return reply
      }, `missing streamed answer: ${expected}`)
    await select({ providerID: id, id: agy.id })
    await send("hello")
    await confirm(/project[\s\S]*history/, "persistent")
    const hello = await answer("AGY: hello (gemini-one/low)")
    assert.equal(hello.content.find((c) => c.type === "reasoning")?.text, "AGY_THOUGHT_FIXTURE")
    const summary = hello.content.find((c) => c.type === "tool" && c.name === "Activity")
    assert.ok(summary?.executed && summary.state.status === "completed", JSON.stringify(hello.content).slice(0, 500))
    assert.equal(summary.state.input.title, "Read example")
    const plans = hello.content.filter((p) => p.name === "Plan" && p.executed)
    assert.deepEqual(
      plans.map((p) => p.state.input),
      [
        { progress: "0/1", step: "AGY_PLAN_FIXTURE", source: { providerID: id } },
        { progress: "1/1", source: { providerID: id } },
      ],
    )
    assert.deepEqual(hello.native.contextWindow, { used: 7, size: 1048576 })
    assert.ok(!hello.content.some((p) => /^agy_/.test(p.name)))
    assert.doesNotMatch(
      JSON.stringify(hello.content.filter((p) => p.type === "text")),
      /AGY_PLAN_FIXTURE|Context|> AGY ·/,
    )
    assert.equal((await api(path)).title, "hello")
    assert.deepEqual(received, [], "automatic title must never call the other provider")
    await send("bridge fs")
    await answer("AGY received: bridge fs verified")
    assert.equal(existsSync(join(cwd, "denied-host.txt")), false)
    if (process.platform !== "darwin") assert.equal(existsSync(join(cwd, "from-acp.txt")), false)
    else assert.equal(readFileSync(join(cwd, "from-acp.txt"), "utf8"), "updated")
    await send("bridge question")
    const input = await form()
    assert.deepEqual(
      input.fields.map((f) => f.type),
      ["string", "multiselect", "string"],
    )
    await api(`${path}/form/${input.id}/reply`, {
      answer: { style: "compact", targets: ["src", "test"], note: "check docs" },
    })
    await answer("AGY received: answers verified")
    await send("bridge read")
    const final = await answer("AGY received: native read and glob finished")
    assert.equal(final.tokens.input, 345)
    assert.equal(final.tokens.cache.read, 0)
    assert.equal(final.tokens.output, 0)
    assert.deepEqual(final.native.turnUsage, { inputTokens: 833, cachedReadTokens: 512, outputTokens: 42 })
    assert.deepEqual(final.native.contextWindow, { used: 345, size: 4096 })
    assert.ok(!final.content.some((p) => p.type === "tool"), "usage should not look like a tool call")
    assert.equal(contextLabel([final], agy.id), "", "the host already renders the native usage")
    assert.doesNotMatch(JSON.stringify(final.content.filter((p) => p.type === "text")), /Context|Output 42 tokens/)
    await until(
      async () => (await api("model")).some((m) => m.providerID === id && m.id === agy.id && m.limit.context === 4096),
      "missing observed context limit",
    )
    const native = (await api(path + "/message"))
      .flatMap((m) => m.content ?? [])
      .filter((p) => p.type === "tool" && !p.executed)
    assert.deepEqual(native.map((p) => p.name).sort(), ["glob", "read"])
    assert.ok(native.every((p) => p.state.status === "completed"))
    await send("bridge skill")
    await answer("native skill loaded")
    assert.ok((await api(path + "/message")).some((m) => m.content?.some((p) => p.name === "skill" && !p.executed)))
    assert.deepEqual(received, [])
    await send("bridge fenced read")
    const continued = await until(
      async () =>
        (await api(path + "/message")).find(
          (m) => m.type === "assistant" && m.time.completed && m.native?.contextWindow?.used === 13,
        ),
      "missing context metadata",
    )
    assert.ok(!continued.content.some((p) => p.name === "agy_usage"))
    assert.ok(
      continued.content.some(
        (p) => p.name === "Activity" && p.executed && p.state.input.title.includes("No text in this step"),
      ),
    )
    assert.doesNotMatch(
      continued.content
        .filter((p) => p.type === "text")
        .map((p) => p.text)
        .join(""),
      /```/,
    )
    assert.equal(continued.tokens.input, 13)
    assert.equal(contextLabel([final, continued], agy.id), "")
    const fencedOutcome = await until(async () => (await api(path)).outcome, "missing end of tool-only step")
    assert.equal(fencedOutcome, "succeeded")
    await send("bridge activities")
    const activity = await answer("AGY received: activities finished")
    const reports = activity.content.filter((p) => p.type === "tool" && p.name === "Activity")
    assert.equal(reports.length, 13)
    assert.ok(reports.every((p) => p.executed))
    assert.equal(reports[0].state.input.path, "example.js")
    assert.match(JSON.stringify(reports[0].state), /```diff/)
    assert.equal(reports.at(-1).state.status, "error", JSON.stringify(reports.at(-1)).slice(0, 300))
    assert.doesNotMatch(JSON.stringify(activity), /private activity label|private failed command/)
    await send("bridge fenced diff")
    const fenced = await answer("AGY received: fenced diff")
    assert.match(JSON.stringify(fenced.content), /AGY_DIFF_FIXTURE/)
    await send("bridge write")
    const write = await until(async () => (await api(path + "/permission"))[0], "native write prompt")
    await api(path + "/prompt", {
      text: "bridge follow-up",
      files: [
        {
          uri: "data:text/plain;base64," + Buffer.from("only queued").toString("base64"),
          name: "next.txt",
        },
      ],
    })
    await api(`${path}/permission/${write.id}/reply`, { decision: "once" })
    await answer("host-file-42")
    await answer("AGY received: queued with attachment")
    const steps = (await api(path + "/message"))
      .reverse()
      .filter((m) => m.type === "assistant")
      .flatMap((m) => m.content.filter((c) => c.type === "text" && c.text.includes("AGY received:")).map((c) => c.text))
    assert.equal(steps.filter((s) => s.includes("queued with attachment")).length, 1)
    assert.match(steps.at(-2), /host-file-42/)
    await send("bridge deny")
    await answer("AGY received: blocked by policy")
    assert.ok(!existsSync(join(cwd, "denied-host.txt")))
    await send("bridge ask")
    const approval = await until(async () => {
      assert.equal((await api(path + "/form")).length, 0, "a host ask must not duplicate the plugin form")
      return (await api(path + "/permission"))[0]
    }, "missing native edit confirmation")
    assert.equal(approval.source?.type, "tool")
    assert.deepEqual(approval.resources, ["ask-host.txt"])
    await api(`${path}/permission/${approval.id}/reply`, { decision: "once" })
    await answer("AGY received: approved by host")
    assert.equal(readFileSync(join(cwd, "ask-host.txt"), "utf8").trim(), "allowed")
    await send("bridge git")
    await answer("AGY received: VCS verified")
    await send("bridge shell")
    await answer("fixture cwd: project")
    await send("bridge mcp")
    await answer("docs fixture: offline catalog")
    const samplePng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
      "base64",
    )
    writeFileSync(join(cwd, "sample.png"), samplePng)
    writeFileSync(join(cwd, "blocked.png"), samplePng)
    writeFileSync(join(cwd, "sample.pdf"), "%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n")
    await send("bridge media")
    await answer("AGY received: native tool media verified")
    await send("bridge websearch")
    await answer("local result: lookup topic")
    await send("bridge search approved again")
    await answer("local result: approved again")
    await send("bridge after batch")
    await answer("AGY received: follow-up after native cards")
    assert.equal(received.length, 0)
    assert.equal((await api(path)).model.providerID, id)
    assert.ok((await api("model")).some((m) => m.providerID === id && m.id === "gemini-one" && m.variants.length === 2))
    await select({ providerID: "example", id: "offline" })
    await send("other chat")
    await until(async () => {
      const info = await api(path)
      if (info.outcome === "failed") {
        const latest = (await api(path + "/message")).slice(0, 6)
        assert.fail(JSON.stringify(latest.map((m) => [m.type, m.error?.message?.slice(0, 340), m.text?.slice(0, 35)])))
      }
      return received.some((text) => text.includes("other chat"))
    }, "original model not invoked")
    assert.doesNotMatch(
      received.switchedHistory,
      /agy_view_|agy_delegate|agy_tool|agy_plan|agy_usage|AGY_PLAN_FIXTURE|AGY_THOUGHT_FIXTURE|AGY_DIFF_FIXTURE|> AGY · 计划|Context 345\//,
    )
    assert.match(received.switchedHistory, /follow-up after native cards/)
    assert.match(received.switchedHistory, /host-file-42/)
    await until(async () => (await api(path)).outcome === "succeeded", "original provider completion")
    await send("pause here")
    await until(() => received.some((text) => text.includes("pause here")), "other model was never invoked")
    assert.ok((await api(path + "/interrupt", { resume: false })).interrupted)
    await until(async () => (await api(path)).outcome === "interrupted", "other model still running")
    await select({ providerID: id, id: "gemini-one", variant: "high" })
    assert.equal((await api(path)).model.providerID, id)
    await api(path + "/prompt", {
      text: "second",
      skills: [{ id: "check" }],
      files: [
        {
          uri: `data:text/plain;base64,${Buffer.from("test attachment").toString("base64")}`,
          name: "note.txt",
        },
        {
          uri: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMwmvYLAALAAcNc76auAAAAAElFTkSuQmCC",
          name: "pixel.png",
        },
        {
          uri: `data:application/pdf;base64,${Buffer.from("%PDF-1.4\n%test\n%%EOF").toString("base64")}`,
          name: "tiny.pdf",
        },
      ],
    })
    await answer("AGY: hello|second (gemini-one/high)")
    const usage = api("rpc/agy-menu/manage", { input: { sessionID: before.id, action: "usage" } })
    const quota = await form()
    assert.match(quota.fields[0].description, /Five Hour Limit Remaining: 55%/)
    await api(`${path}/form/${quota.id}/reply`, { answer: { choice: "close" } })
    await usage
    await send("edit")
    const live = await until(
      async () =>
        (await api(path + "/message"))
          .find((m) => m.type === "assistant")
          ?.content.find((p) => p.name === "Activity" && p.executed && p.state.status === "running"),
      "missing running edit",
    )
    await confirm(/example\.js/)
    const edited = await answer("decision: allow")
    const change = edited.content.find((p) => p.id === live.id)
    assert.equal(change.state.status, "completed")
    assert.match(JSON.stringify(change.state.content), /```diff.*\+updated/)
    assert.ok(!edited.content.some((p) => p.type === "text" && p.text.includes("```diff")))
    for (const agent of ["build", "plan"]) {
      const row = await api("rpc/agy-menu/balance", { input: { modelID: agy.id, agent } })
      assert.equal(row.output.text, "Remaining 5h 72% · week 81%")
    }
    await send("mode check")
    await answer("mode: accept-edits")
    await send("bridge accept-edits")
    await answer("AGY received: accepted edit")
    assert.equal(readFileSync(join(cwd, "accepted.txt"), "utf8").trim(), "accepted")
    await api(path + "/agent", { agent: "plan" })
    await send("mode check")
    await answer("mode: plan")
    await send("bridge plan fs")
    await answer("AGY received: bridge plan fs verified")
    assert.equal(existsSync(join(cwd, "must-not-exist")), false)
    await send("edit")
    await answer("decision: deny")
    assert.equal((await api(path + "/form")).length, 0)
    await send("bridge plan")
    const planMessages = await answer("AGY received: read-only plan")
    assert.ok(planMessages.content.some((p) => p.type === "text" && p.text.includes("documentSymbol:AGENTS.md")))
    await api(path + "/agent", { agent: "build" })
    await send("mode check")
    await answer("mode: accept-edits")
    await send("bridge search after Plan")
    await answer("local result: after Plan")
    await send("scoped")
    const permission = await form()
    const options = permission.fields[0].options
    assert.equal(options[0].label, "Deny")
    const choice = options.find(
      (o) => o.label.includes("Always allow") && o.label.includes("Allow edits to example.js"),
    )
    assert.ok(choice)
    await api(`${path}/form/${permission.id}/reply`, { answer: { choice: choice.value } })
    await answer("decision: specific")
    await send("edit")
    await form()
    assert.ok((await api(path + "/interrupt", { resume: false })).interrupted)
    await until(async () => !(await api(path + "/form")).length, "orphaned permission form").catch(async (e) =>
      assert.fail(e.message + " after " + JSON.stringify((await api(path)).outcome)),
    )
    const after = await api(path)
    assert.equal(after.id, before.id)
    const other = await api("session", { agent: "build", model: concrete })
    const fresh = "session/" + other.id
    await api(fresh + "/prompt", { text: "separate" })
    await until(async () => {
      assert.equal((await api(fresh + "/form")).length, 0, "remembered approval was lost")
      return JSON.stringify(await api(fresh + "/message")).includes("AGY: separate")
    }, "fresh AGY session")
    await api(fresh + "/prompt", { text: "sample" })
    const rewritten = await until(async () => {
      const messages = await api(fresh + "/message")
      const latest = messages.find((m) => m.type === "assistant")
      if (latest?.time.completed && JSON.stringify(latest.content).includes("sample")) return messages
    }, "missing answer to rewritten prompt")
    assert.equal(rewritten.find((m) => m.type === "user").text, "Template: sample")
    assert.match(
      JSON.stringify(rewritten.find((m) => m.type === "assistant").content),
      /AGY: separate\|Template: sample/,
    )
    await api(fresh + "/prompt", {
      text: "/expand-me",
      agents: [{ name: "explore" }],
      files: [
        {
          uri: "data:text/plain;base64,Y29kZQ==",
          source: { type: "uri", uri: `${pathToFileURL(join(cwd, "src/app.ts"))}?start=10&end=25` },
          name: "app.ts",
        },
      ],
    })
    await until(async () => {
      const latest = (await api(fresh + "/message")).find((m) => m.type === "assistant")
      assert.ok(!latest?.error, latest?.error?.message)
      return latest?.time.completed && JSON.stringify(latest.content).includes("Expanded prompt")
    }, "missing expanded slash command")
    await api(fresh + "/prompt", { text: "bridge disconnect" })
    const pidFile = join(cwd, "running.pid")
    await until(() => existsSync(pidFile), "native command did not start")
    const pid = Number(readFileSync(pidFile, "utf8"))
    assert.ok(Number.isSafeInteger(pid) && pid > 1)
    await until(async () => (await api(fresh)).outcome === "interrupted", "host did not interrupt the running tool")
    await until(() => {
      try {
        process.kill(pid, 0)
        return false
      } catch (e) {
        return e.code === "ESRCH"
      }
    }, "host tool process still alive after MCP disconnect")
    await api("rpc/agy-menu/manage", { input: { sessionID: other.id, action: "forget" } })
    assert.ok(
      (await api("model")).some((m) => m.providerID === id && m.id === concrete.id),
      "lost model after forget",
    )
    await api(fresh + "/prompt", { text: "reconfirm" })
    const setup = await until(async () => (await api(fresh + "/form"))[0], "grant not revoked")
    assert.match(setup.fields[0].description, /history/)
    await api(`${fresh}/form/${setup.id}/reply`, { answer: { choice: "no" } })
  },
)
