import { spawn } from "node:child_process"
import { watch } from "node:fs"
import { createInterface } from "node:readline"
import { peer } from "./fake-acp.mjs"

export function client(server, env = {}) {
  const child = spawn(server.command, server.args, {
    env: { ...Object.fromEntries(server.env.map((e) => [e.name, e.value])), ...env },
    stdio: ["pipe", "pipe", "ignore"],
  })
  const lines = createInterface({ input: child.stdout })
  const pending = new Map(),
    notifications = []
  lines.on("line", (line) => {
    const response = JSON.parse(line)
    if (response.method) return notifications.push(response)
    const request = pending.get(response.id)
    pending.delete(response.id)
    if (response.error) request?.reject(Error("MCP request failed"))
    else request?.resolve(response.result)
  })
  lines.on("close", () => {
    for (const request of pending.values()) request.reject(Error("Host MCP closed"))
    pending.clear()
  })
  let next = 0
  async function request(method, params) {
    if (lines.closed) throw Error("Host MCP closed")
    const id = ++next
    const response = Promise.withResolvers()
    pending.set(id, response)
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n")
    return response.promise
  }
  return {
    request,
    notifications,
    close: () => child.kill(),
    call: (name, args = {}) => request("tools/call", { name, arguments: args }),
  }
}

// Real OpenCode and stdio MCP, with an offline ACP peer making the tool calls.
export function hostPeer(session, record, sessions) {
  const base = peer(session, record, sessions)
  let mcp, role, worker
  return {
    ...base,
    close() {
      mcp?.close()
      base.close()
    },
    async request(method, params, apply) {
      if (method === "session/new" || method === "session/load" || method === "session/fork") {
        role = params._meta?.antigravity?.systemPrompt?.append ?? ""
        const server = params.mcpServers.find((s) => s.name === "opencode_host")
        if (!server) throw Error("Missing host bridge")
        mcp?.close()
        mcp = client(server)
        await mcp.request("initialize", {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "test", version: "1" },
        })
      }
      const text = params.prompt?.[0]?.text
      if (method === "initialize") {
        const hello = await base.request(method, params, apply)
        hello.agentCapabilities._meta = { antigravity: { systemPrompt: { append: true } } }
        return hello
      }
      if (method !== "session/prompt") return base.request(method, params, apply)
      const context = params.prompt[1]?.text?.split("\n").at(-1)
      const reports = context && JSON.parse(context).backgroundResults
      const answer = (text) => {
        session.update({
          sessionId: session.id,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
        })
        return { stopReason: "end_turn" }
      }
      if (reports?.length) {
        if (reports[0].jobID === "image_offline") {
          if (params.prompt.some((p) => p.type === "image") || context.includes("data:image/"))
            throw Error("Preview sent to AGY")
          const file = /Saved image: (.+) \(example\/offline\)/.exec(reports[0].text)[1]
          return answer(`[Open original](file://${file})`)
        }
        return answer("Supervisor received: " + reports.map((r) => r.text).join("\n"))
      }
      const task = text?.split("\n").at(-1)
      if (task === "Correction: use local pricing") return answer("Correction noted")
      if (text === "bridge markdown") {
        const chunk = (sessionUpdate, text) =>
          session.update({ sessionId: session.id, update: { sessionUpdate, content: { type: "text", text } } })
        chunk("agent_thought_chunk", "private progress")
        chunk("agent_message_chunk", "## 结果\n\n**确认** `a` 和 [文档](https://example.org)\n\n``")
        chunk("agent_message_chunk", "`js\nconst a = ")
        session.update({ sessionId: session.id, update: { sessionUpdate: "usage_update", used: 777, size: 8192 } })
        return answer("42\n```\n\n|a|b|\n|-|-|\n|1|2|")
      }
      if (task === "check from other provider" || task?.startsWith("wait worker ") || task === "follow worker") {
        if (
          session.ui.agent !== "specialist" ||
          !role.includes("WORKER_ROLE") ||
          !role.includes("PROJECT_APPEND") ||
          role.includes("LEAD_ROLE") ||
          session.current("thought_level")?.value !== "high"
        )
          throw Error("incorrect worker role or effort")
        const file = await session.fs("fs/read_text_file", { sessionId: session.id, path: "AGENTS.md" })
        if (!file.content.includes("LOCAL_PROJECT_RULE")) throw Error("missing child file access")
        if (task === "check from other provider") return answer("AGY worker reply high")
        if (task === "follow worker") return answer(`worker ${worker} continued`)
        worker = task.split(" ").at(-1)
        const choice = await session.permission({
          sessionId: session.id,
          toolCall: { kind: "read", title: "Review", rawInput: { path: `${worker}.txt` } },
          options: [
            { kind: "allow_once", optionId: "ok" },
            { kind: "reject_once", optionId: "no" },
          ],
        })
        if (choice.optionId !== "ok") return { stopReason: "cancelled" }
        return answer(`worker ${worker} done`)
      }
      if (!text?.startsWith("bridge ")) return base.request(method, params, apply)
      const call = async (name, args) => {
        const result = await mcp.call(name, args)
        const message = result.content[0].text
        if (result.isError) throw Error("Host MCP: " + message)
        return message
      }
      let output
      if (text === "bridge image preview") {
        await call("generate_image", { prompt: "offline sample" })
        output = "waiting for preview"
      } else if (text === "bridge reasoning") {
        session.update({
          sessionId: session.id,
          update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "AGY_THOUGHT_FIXTURE" } },
        })
        output = "public reasoning answer"
      } else if (text === "bridge wait for write") {
        const code = await session
          .fs("fs/write_text_file", { sessionId: session.id, path: "ask-host.txt", content: "cancelled" })
          .catch((error) => error.code)
        if (code !== -32000) throw Error("Stale write permission accepted")
        return { stopReason: "cancelled" }
      } else if (text === "bridge fs" || text === "bridge plan fs") {
        const fs = (method, path, content) => session.fs(method, { sessionId: session.id, path, content })
        const read = (path) => fs("fs/read_text_file", path)
        const blocked = await read("blocked.txt").catch((error) => error.code)
        if (blocked !== -32000 || !(await read("AGENTS.md")).content.includes("LOCAL_PROJECT_RULE")) {
          throw Error("ACP file read permissions not applied")
        }
        if (text === "bridge plan fs" || process.platform !== "darwin") {
          const code = await fs("fs/write_text_file", "must-not-exist", "no").catch((error) => error.code)
          if (code !== -32000) throw Error("Plan write accepted")
        } else {
          const code = await fs("fs/write_text_file", "denied-host.txt", "no").catch((error) => error.code)
          if (code !== -32000) throw Error("New file ignored the host edit policy")
          await fs("fs/write_text_file", "from-acp.txt", "created")
          await fs("fs/write_text_file", "from-acp.txt", "updated")
          if ((await read("from-acp.txt")).content !== "updated") throw Error("ACP write lost")
        }
        output = text + " verified"
      } else if (text === "bridge question") {
        const result = JSON.parse(
          await call("question", {
            title: "Review",
            questions: [
              { id: "style", question: "Style?", options: ["compact", "full"] },
              { id: "targets", question: "Targets?", options: ["src", "test"], multiSelect: true },
              { id: "note", question: "Notes?" },
            ],
          }),
        )
        if (result.style !== "compact" || result.targets?.join(",") !== "src,test" || result.note !== "check docs") {
          throw Error("Wrong form answers")
        }
        output = "answers verified"
      } else if (text === "bridge deny") {
        const result = await mcp.call("call_tool", { name: "write", input: { path: "denied-host.txt", content: "no" } })
        if (!result.isError) throw Error("Expected permission refusal")
        output = "blocked by policy"
      } else if (text === "bridge ask" || text === "bridge accept-edits") {
        const ask = text === "bridge ask"
        await call("call_tool", {
          name: "write",
          input: { path: ask ? "ask-host.txt" : "accepted.txt", content: ask ? "allowed" : "accepted" },
        })
        output = ask ? "approved by host" : "accepted edit"
      } else if (text === "bridge plan") {
        if (!role.includes("You are in Plan mode")) throw Error("Missing active Plan instructions")
        const names = JSON.parse(await call("list_tools"))
        if (names.some((name) => !["read", "grep", "glob", "lsp"].includes(name))) throw Error("Unexpected Plan tool")
        if (!names.includes("read") || !names.includes("lsp")) throw Error("Missing Plan tools")
        if (!params.prompt[1].text.includes('"agent":"plan"')) throw Error("Missing Plan context")
        const file = await call("call_tool", { name: "read", input: { path: "AGENTS.md" } })
        if (!file.includes("LOCAL_PROJECT_RULE")) throw Error("Plan read failed")
        const symbols = await call("call_tool", {
          name: "lsp",
          input: { path: "AGENTS.md", operation: "documentSymbol" },
        })
        output = "read-only plan " + symbols
      } else if (text === "bridge skill") {
        const result = await call("skill", { id: "check" })
        if (!result.includes("CHECK_SKILL_BODY")) throw Error("Missing skill")
        output = "native skill loaded"
      } else if (text === "bridge five reads") {
        const paths = ["one.txt", "two.txt", "missing.txt", "three.txt", "four.txt"]
        const results = await Promise.all(paths.map((path) => mcp.call("read", { path })))
        for (const [i, result] of results.entries()) {
          if (i === 2 ? !result.isError : result.isError || !result.content[0].text.includes("fixture:" + paths[i])) {
            throw Error("Mismatched parallel result " + i)
          }
        }
        output = "four reads and one failure"
      } else if (text === "bridge after reload") {
        const result = await mcp.call("git", { action: "unknown" })
        if (!result.isError || !result.content[0].text.includes("status"))
          throw Error("Lost typed bridge error after reload")
        const file = await call("read", { path: "AGENTS.md" })
        if (!file.includes("LOCAL_PROJECT_RULE")) throw Error("Missing native result after reload")
        output = "tools resumed"
      } else if (text === "bridge read") {
        const tools = await call("list_tools")
        if (!tools.includes("read") || !tools.includes("grep")) throw Error("Missing read tools")
        const schema = JSON.parse(await call("list_tools", { name: "read" })).input
        if (!schema?.properties?.path) throw Error("Missing native read input schema")
        const file = await call("call_tool", { name: "read", input: { path: "AGENTS.md" } })
        const found = await call("call_tool", { name: "glob", input: { pattern: "*.md" } })
        if (!file.includes("LOCAL_PROJECT_RULE") || !found.includes("AGENTS.md")) throw Error("Missing native output")
        output = "native read and glob finished"
      } else if (text === "bridge fenced read") {
        session.update({
          sessionId: session.id,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "```js\nconst answer = 42" } },
        })
        await call("call_tool", { name: "read", input: { path: "AGENTS.md" } })
        session.update({ sessionId: session.id, update: { sessionUpdate: "usage_update", used: 13, size: 1048576 } })
        return { stopReason: "end_turn" }
      } else if (text === "bridge steer") {
        const value = await call("write", { path: "sample.txt", content: "test" })
        if (!value.startsWith("{")) throw Error("missing steering envelope")
        output = "steered: " + JSON.parse(value).userMessages?.join("|")
      } else if (text === "bridge write") {
        if (JSON.stringify(params.prompt).includes("only queued")) throw Error("Future attachment in current turn")
        await call("call_tool", { name: "write", input: { path: "sample.txt", content: "host-file-42" } })
        output = await call("call_tool", { name: "read", input: { path: "sample.txt" } })
      } else if (text === "bridge follow-up") {
        if (!JSON.stringify(params.prompt).includes("only queued")) throw Error("Missing queued attachment")
        output = "queued with attachment"
      } else if (text === "bridge mcp") {
        const tools = await call("list_tools")
        if (!tools.includes("docs_lookup")) throw Error("Missing docs lookup: " + tools)
        output = await call("call_tool", { name: "docs_lookup", input: { query: "offline catalog" } })
      } else if (text === "bridge media") {
        const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC"
        const pdf = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n").toString("base64")
        const [imgRes, pdfRes, mcpRes, deniedRes] = await Promise.all([
          mcp.call("read", { path: "sample.png" }),
          mcp.call("read", { path: "sample.pdf" }),
          mcp.call("docs_lookup", { query: "screenshot" }),
          mcp.call("read", { path: "blocked.png" }),
        ])
        if (
          imgRes.isError ||
          imgRes.content[1]?.type !== "image" ||
          imgRes.content[1]?.mimeType !== "image/png" ||
          imgRes.content[1]?.data !== png
        )
          throw Error("Missing PNG block: " + JSON.stringify(imgRes).slice(0, 300))
        if (
          pdfRes.isError ||
          pdfRes.content[1]?.type !== "resource" ||
          pdfRes.content[1]?.resource?.mimeType !== "application/pdf" ||
          pdfRes.content[1]?.resource?.uri !== "opencode-tool://media/1/sample.pdf" ||
          pdfRes.content[1]?.resource?.blob !== pdf
        )
          throw Error("Missing PDF block: " + JSON.stringify(pdfRes).slice(0, 300))
        if (
          mcpRes.isError ||
          mcpRes.content[0]?.text !== "docs screenshot" ||
          mcpRes.content[1]?.type !== "image" ||
          mcpRes.content[1]?.data !== png
        ) {
          throw Error("Missing MCP image block: " + JSON.stringify(mcpRes).slice(0, 300))
        }
        if (!deniedRes.isError || deniedRes.content.some((b) => b.type !== "text")) {
          throw Error("Denied image leaked: " + JSON.stringify(deniedRes).slice(0, 300))
        }
        output = "native tool media verified"
      } else if (text === "bridge shell") {
        output = await call("call_tool", { name: "shell", input: { command: "node where.mjs" } })
        if (!output.includes("fixture cwd: project"))
          throw Error("Unexpected shell working directory: " + output.slice(0, 300))
      } else if (text === "bridge disconnect") {
        // Drop just the MCP transport after the host starts the fixture process.
        const watcher = watch(session.cwd, (_, file) => {
          if (file === "running.pid") mcp.close()
        })
        try {
          await call("call_tool", { name: "shell", input: { command: "node hold.mjs" } })
          throw Error("Host command outlived the disconnected MCP")
        } finally {
          watcher.close()
        }
      } else if (text === "bridge websearch") {
        output = await call("call_tool", {
          name: "websearch",
          input: { query: "lookup topic", providerID: "test-search" },
        })
      } else if (text.startsWith("bridge search ")) {
        if (role.includes("You are in Plan mode")) throw Error("Stale Plan instructions in Build")
        output = await call("call_tool", {
          name: "websearch",
          input: { query: text.slice(14), providerID: "test-search" },
        })
      } else if (text === "bridge git") {
        const status = await call("git", { action: "status" })
        const diff = await call("git", { action: "diff" })
        const branches = await call("git", { action: "branches" })
        if (status.includes("blocked.txt") || diff.includes("blocked.txt") || diff.includes("DENIED_CONTENT")) {
          throw Error("Git status or working diff ignored the session read policy")
        }
        if (!status.includes("sample.txt") || !diff.includes("host-file-42") || !branches.includes("main")) {
          throw Error(`unexpected VCS: ${status.slice(0, 70)} ${diff.slice(0, 85)} ${branches.slice(0, 40)}`)
        }
        output = "VCS verified"
      } else if (text === "bridge blocked worker") {
        const denial = await mcp.call("subagent", {
          agent: "blocked",
          description: "Forbidden",
          prompt: "must stay local",
        })
        if (!denial.isError) throw Error("missing native subagent permission")
        output = "blocked by subagent policy"
      } else if (text === "bridge spawn workers" || text === "bridge batch") {
        if (!role.includes("LEAD_ROLE") || !role.includes("PROJECT_APPEND")) throw Error("missing lead instructions")
        const helpers = JSON.parse(await call("list_helpers", { query: "gemini-one" }))
        if (!helpers.agents.includes("worker") || !helpers.models.some((m) => m.id === "agy-agent/gemini-one")) {
          throw Error("missing worker catalog")
        }
        const tools = (await mcp.request("tools/list", {})).tools
        if (!tools.find((t) => t.name === "subagent")?.inputSchema.properties.prompt)
          throw Error("missing native subagent schema")
        const ids = await Promise.all(
          ["alpha", "beta"].map(async (label) => {
            const job =
              text === "bridge batch"
                ? {
                    agent: label === "alpha" ? "explore" : "general",
                    model: label === "alpha" ? "example/offline" : "example/second",
                    prompt: `inspect ${label}`,
                  }
                : { agent: "worker", prompt: `wait worker ${label}` }
            const result = await call("subagent", { ...job, description: `Review ${label}` })
            const id = result.match(/ses_[\w]+/)?.[0]
            if (!id) throw Error("missing job ID: " + result.slice(0, 200))
            return id
          }),
        )
        output = "started workers " + ids.join(" ")
      } else if (text.startsWith("bridge follow worker ")) {
        await call("subagent", {
          agent: "worker",
          sessionID: text.split(" ").at(-1),
          description: "Check again",
          prompt: "follow worker",
        })
        output = "follow-up sent"
      } else if (text === "bridge after batch") {
        const file = await call("call_tool", { name: "read", input: { path: "sample.txt" } })
        if (!file.includes("host-file-42")) throw Error("Lost local context")
        output = "follow-up after native cards"
      } else if (text === "bridge activities") {
        for (let i = 0; i < 12; i++) {
          for (const status of ["in_progress", "completed"]) {
            session.update({
              sessionId: session.id,
              update: {
                sessionUpdate: status === "completed" ? "tool_call_update" : "tool_call",
                toolCallId: `op-${i}`,
                title: "Edit example",
                kind: "edit",
                status,
                locations: [{ path: "example.js" }],
                rawInput: { text: "private activity label" },
                content:
                  status === "completed" ? [{ type: "diff", path: "example.js", oldText: "x", newText: "y" }] : [],
              },
            })
          }
        }
        session.update({
          sessionId: session.id,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "bad",
            title: "Bearer private failed command",
            status: "failed",
          },
        })
        output = "activities finished"
      } else if (text === "bridge fenced diff") {
        const update = (update) => session.update({ sessionId: session.id, update })
        const say = (text) => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } })
        say("```js\nlet a = ")
        update({
          sessionUpdate: "tool_call",
          toolCallId: "fenced",
          title: "Edit example",
          kind: "edit",
          status: "completed",
          content: [{ type: "diff", path: "example.js", newText: "AGY_DIFF_FIXTURE" }],
        })
        say("1\n```\n")
        output = "fenced diff"
      } else throw Error("Unsupported test")
      session.update({
        sessionId: session.id,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "AGY received: " + output } },
      })
      if (text === "bridge read") {
        session.update({ sessionId: session.id, update: { sessionUpdate: "usage_update", used: 345, size: 4096 } })
        return {
          stopReason: "end_turn",
          usage: { inputTokens: 321, cachedReadTokens: 512, outputTokens: 42, totalTokens: 875 },
        }
      }
      return { stopReason: "end_turn" }
    },
  }
}
