import { msg } from "../shared/messages.mjs"
import { createHash, randomUUID } from "node:crypto"
import { once } from "node:events"
import { chmodSync, mkdtempSync, rmSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { nodeCommand } from "../shared/node-runtime.mjs"
import { frameReader } from "../acp/frames.mjs"
import { channel } from "../shared/platform.mjs"

const helper = fileURLToPath(new URL("./bridge-mcp.mjs", import.meta.url))
const string = { type: "string" }
function tool(name, description, properties, required = []) {
  return { name, description, inputSchema: { type: "object", properties, required, additionalProperties: false } }
}
const definitions = [
  tool("list_tools", "List tools available for this OpenCode turn. Supply name for the exact input schema.", {
    name: string,
  }),
  tool(
    "call_tool",
    "Run a listed tool through OpenCode with its native input. Host permissions apply.",
    {
      name: string,
      input: { type: "object", additionalProperties: true },
    },
    ["name", "input"],
  ),
  tool(
    "question",
    "Ask the user 1–4 questions. Omit options for short text. Use multiSelect only with options. Never request secrets or permissions.",
    {
      title: { type: "string", maxLength: 100 },
      questions: {
        type: "array",
        minItems: 1,
        maxItems: 4,
        items: {
          type: "object",
          additionalProperties: false,
          required: ["id", "question"],
          properties: {
            id: { type: "string", pattern: "^[a-zA-Z][a-zA-Z0-9_-]{0,63}$" },
            question: { type: "string", minLength: 1, maxLength: 500 },
            options: {
              type: "array",
              minItems: 1,
              maxItems: 12,
              uniqueItems: true,
              items: { type: "string", minLength: 1, maxLength: 120 },
            },
            multiSelect: { type: "boolean" },
          },
        },
      },
    },
    ["questions"],
  ),
  tool(
    "git",
    "Get current OpenCode project Git status, branch list or working diff.",
    {
      action: { type: "string", enum: ["status", "branches", "diff"] },
    },
    ["action"],
  ),
  tool(
    "list_helpers",
    "Discover OpenCode subagents and enabled chat models, including AGY. Filter models with query. Use subagent to launch a task.",
    { query: string },
  ),
]
const reserved = new Set(definitions.map((d) => d.name))
export const readHint = "For large files, grep first, then read 150–200 lines at a time using offset and limit."
const frequent = ["read", "edit", "write", "glob", "grep", "shell", "subagent", "git", "question"]

// Only compact argument names cross into the prompt. The actual JSON Schema
// stays in the live MCP catalog, including for project-specific tools.
export function hostSignatures(tools) {
  const signatures = []
  for (const name of frequent) {
    if (!available(tools, name)) continue
    const native = Object.hasOwn(tools ?? {}, name) ? tools[name] : undefined
    const schema = definitions.find((d) => d.name === name)?.inputSchema ?? native?.input
    if (!schema?.properties) continue
    if (name === "git") signatures.push("git(action: status|branches|diff)")
    else if (name === "question")
      signatures.push("question(questions: [{id, question, options?, multiSelect?}], title?)")
    else {
      const fields = Object.keys(schema.properties)
      if (fields.length > 20 || fields.some((key) => !/^[\w.-]{1,48}$/.test(key))) continue
      const args = fields.map((key) => (schema.required?.includes(key) ? key : key + "?"))
      signatures.push(`${name}(${args.join(", ")})`)
    }
  }
  return signatures
}

const planTools = new Set(["read", "glob", "grep", "lsp"])
const planCatalogs = new WeakSet()
export function visibleTools(tools, readOnly) {
  if (!readOnly) return tools
  const visible = Object.fromEntries(Object.entries(tools ?? {}).filter(([name]) => planTools.has(name)))
  planCatalogs.add(visible)
  return visible
}

export function planCall(name, input) {
  if (name === "call_tool") return planTools.has(input?.name) && planCall(input.name, input.input)
  if (name === "lsp")
    return [
      "definition",
      "references",
      "hover",
      "documentSymbol",
      "workspaceSymbol",
      "implementation",
      "prepareCallHierarchy",
      "incomingCalls",
      "outgoingCalls",
    ].includes(input?.operation)
  return planTools.has(name) || name === "list_tools" || name === "git"
}

// Some MCP clients constrain tool names. The generic dispatcher also handles
// longer names, collisions and servers that cache an earlier tools/list.
function available(tools, name) {
  if (typeof name !== "string") return false
  if (planCatalogs.has(tools) && (name === "question" || name === "list_helpers")) return false
  if (reserved.has(name)) return name !== "list_helpers" || Object.hasOwn(tools ?? {}, "subagent")
  return (
    /^[\w.-]{1,64}$/.test(name) && Object.prototype.propertyIsEnumerable.call(tools ?? {}, name) && !!tools[name]?.input
  )
}

function catalog(tools) {
  const helpers = definitions.filter((d) => available(tools, d.name))
  return helpers.concat(
    Object.keys(tools ?? {})
      .filter((name) => !reserved.has(name) && available(tools, name))
      .map((name) => ({
        name,
        description: (tools[name].description ?? name) + (name === "read" ? ` ${readHint}` : ""),
        inputSchema: tools[name].input,
      })),
  )
}
const content = (text, isError = false) => ({ content: [{ type: "text", text }], isError })
function isMcpBlock(block) {
  if (!block || typeof block !== "object") return false
  if (block.type === "text") return typeof block.text === "string"
  if (block.type === "image") {
    return (
      typeof block.mimeType === "string" &&
      Boolean(block.mimeType) &&
      typeof block.data === "string" &&
      Boolean(block.data)
    )
  }
  if (block.type === "resource") {
    const r = block.resource
    return Boolean(
      r &&
      typeof r === "object" &&
      typeof r.uri === "string" &&
      r.uri &&
      typeof r.mimeType === "string" &&
      r.mimeType &&
      typeof r.blob === "string" &&
      r.blob,
    )
  }
  return false
}
function mcpResult(reply) {
  if (typeof reply === "string") return content(reply)
  if (Array.isArray(reply?.content) && reply.content.length && reply.content.every(isMcpBlock)) {
    return { content: reply.content, isError: false }
  }
  throw Error()
}
const fingerprint = (tools) => createHash("sha256").update(JSON.stringify(tools)).digest("hex")
export class BridgeError extends Error {}

// One private socket per ACP session. Every call captures the current task at
// admission; a delayed request must never run against the next user's input.
export async function createBridge(getTools = () => ({})) {
  const command = nodeCommand()
  const directory = process.platform === "win32" ? null : mkdtempSync(join(tmpdir(), "oc-"))
  const path = channel(directory)
  const key = randomUUID()
  const clients = new Set()
  const listed = new Map()
  let current,
    closed = false
  function refresh() {
    const digest = listed.size && fingerprint(catalog(getTools()))
    for (const [socket, previous] of listed) {
      if (previous === digest || socket.destroyed) continue
      listed.set(socket, digest)
      socket.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" }) + "\n")
    }
  }
  function start(run, cancel, errorType = BridgeError) {
    if (closed || current) throw Error(msg("bridgeUnavailable"))
    refresh()
    // The runtime that adopts this socket may have reloaded its ESM classes.
    const owner = (current = { run, cancel, errorType, stop: new AbortController() })
    return () => {
      if (current === owner) current = undefined
      owner.stop.abort()
    }
  }
  const server = createServer((socket) => {
    clients.add(socket)
    let authorized = false
    const pending = new Map()
    socket.on("error", () => socket.destroy())
    socket.once("close", () => {
      clients.delete(socket)
      listed.delete(socket)
      if (current && Array.from(pending.values()).includes(current)) current.cancel?.()
    })
    function send(id, result, error, written) {
      if (!socket.destroyed) socket.write(JSON.stringify({ jsonrpc: "2.0", id, result, error }) + "\n", written)
    }
    async function receive({ jsonrpc, method, id, params }, owner) {
      if (jsonrpc !== "2.0") return
      if (
        method === "notifications/cancelled" &&
        current &&
        owner === current &&
        pending.get(params?.requestId) === current
      ) {
        current.cancel?.()
      }
      if (typeof id !== "string" && !Number.isSafeInteger(id)) return
      if (method === "initialize")
        return send(id, {
          protocolVersion: ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"].includes(params?.protocolVersion)
            ? params.protocolVersion
            : "2025-06-18",
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: "opencode-host", version: "1.0.0" },
        })
      if (method === "ping") return send(id, {})
      if (method === "tools/list") {
        if (owner !== current) return send(id, undefined, { code: -32000, message: "OpenCode task changed." })
        const tools = catalog(getTools())
        listed.set(socket, fingerprint(tools))
        return send(id, { tools })
      }
      if (method !== "tools/call") return send(id, undefined, { code: -32601, message: "Unsupported method" })
      if (!owner || owner !== current || pending.has(id) || !available(getTools(), params?.name)) {
        return send(id, content("OpenCode tool unavailable for this task.", true))
      }
      pending.set(id, owner)
      let delivered, response
      try {
        if (socket.destroyed) throw Error()
        const reply = await owner.run(params.name, params.arguments ?? {}, owner.stop.signal, (ack) => {
          delivered = ack
        })
        if (owner !== current) throw Error()
        response = mcpResult(reply)
      } catch (error) {
        const known = owner === current && error instanceof owner.errorType
        if (!known) delivered = undefined
        response = content(known ? error.message : "OpenCode tool failed or was cancelled.", true)
      }
      send(id, response, undefined, (error) => {
        pending.delete(id)
        if (!error && !socket.destroyed && owner === current) delivered?.()
      })
    }
    socket.on(
      "data",
      frameReader(
        (line, owner) => {
          if (socket.destroyed) return false
          if (!authorized) {
            authorized = line.trim() === key
            if (!authorized) socket.destroy()
            return authorized
          }
          if (!line.trim()) return
          try {
            void receive(JSON.parse(line), owner).catch(() => socket.destroy())
          } catch {
            socket.destroy()
            return false
          }
        },
        () => socket.destroy(),
        () => current,
      ),
    )
  })
  function close() {
    if (closed) return
    closed = true
    current?.stop.abort()
    current = undefined
    for (const client of clients) client.destroy()
    server.close()
    if (directory) rmSync(directory, { recursive: true, force: true })
  }
  try {
    if (directory) chmodSync(directory, 0o700)
    if (Buffer.byteLength(path) >= 104) throw Error(msg("socketPath"))
    server.listen(path)
    await once(server, "listening")
    if (directory) chmodSync(path, 0o600)
  } catch (error) {
    close()
    throw error
  }
  return {
    server: {
      name: "opencode_host",
      command,
      args: [helper, path],
      env: [{ name: "AGYVORA_CHANNEL", value: key }],
    },
    start,
    refresh,
    close,
  }
}
