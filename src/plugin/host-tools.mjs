import { msg } from "../shared/messages.mjs"
import { relative, resolve, sep } from "node:path"
import { inside } from "../session/context.mjs"
import { BridgeError, planCall, visibleTools } from "../bridge/bridge.mjs"
import { plain } from "./commands.mjs"
import { boundedResult, maxResult, nativeOutput } from "../shared/output.mjs"
import { askFields } from "./forms.mjs"

const object = (value) => value && typeof value === "object" && !Array.isArray(value)

async function listHelpers(ctx, action, { query = "" }) {
  if (!Object.hasOwn(action.host.tools, "subagent")) throw new BridgeError(msg("noAgent"))
  if (typeof query !== "string") throw new BridgeError(msg("filter"))
  const [agents, models] = await Promise.all([ctx.agent.list(), ctx.model.list()])
  const matches = models.data.filter(
    (m) =>
      m.enabled &&
      (m.type ?? "chat") === "chat" &&
      `${m.providerID}/${m.id} ${m.name}`.toLowerCase().includes(query.toLowerCase()),
  )
  return {
    agents: agents.data.filter((a) => !a.hidden && ["subagent", "all"].includes(a.mode)).map((a) => a.id),
    total: matches.length,
    models: matches.map((m) => ({
      id: `${m.providerID}/${m.id}`,
      name: m.name,
      variants: (m.variants ?? []).map((v) => v.id),
    })),
  }
}

async function question(ctx, action, args) {
  const { title, questions } = args
  const invalid = () => new BridgeError(msg("questions"))
  const label = (s, max) =>
    typeof s === "string" && s.trim() && s.length <= max && plain(s) === s && !/[\r\n\t]/.test(s)
  if (
    Object.keys(args).some((k) => !["title", "questions"].includes(k)) ||
    (title !== undefined && !label(title, 100)) ||
    !Array.isArray(questions) ||
    !questions.length ||
    questions.length > 4
  )
    throw invalid()
  const ids = new Set()
  const fields = questions.map((q) => {
    if (
      !object(q) ||
      Object.keys(q).some((k) => !["id", "question", "options", "multiSelect"].includes(k)) ||
      typeof q.id !== "string" ||
      !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(q.id) ||
      q.id in Object.prototype ||
      ids.has(q.id) ||
      !label(q.question, 500) ||
      (q.multiSelect !== undefined && typeof q.multiSelect !== "boolean")
    )
      throw invalid()
    ids.add(q.id)
    const base = { key: q.id, title: q.question, required: true }
    if (q.options === undefined && !q.multiSelect) return { ...base, type: "string", minLength: 1, maxLength: 1000 }
    if (
      !Array.isArray(q.options) ||
      !q.options.length ||
      q.options.length > 12 ||
      !q.options.every((s) => label(s, 120)) ||
      new Set(q.options).size !== q.options.length
    )
      throw invalid()
    const options = q.options.map((value) => ({ value, label: value }))
    return q.multiSelect
      ? { ...base, type: "multiselect", options, minItems: 1, maxItems: options.length }
      : { ...base, type: "string", options }
  })
  const request = { sessionID: action.sessionID, agent: action.agent ?? "build", action: "question", resources: ["*"] }
  try {
    const allowed = action.authorize
      ? await action.authorize(request, action.signal)
      : await ctx.permission.assert(request)
    if (allowed === false) throw Error()
  } catch {
    throw new BridgeError(msg("questionDenied"))
  }
  await action.validate()
  action.signal.throwIfAborted()
  const answer = await askFields(
    ctx,
    action.sessionID,
    {
      title: msg("question") + (title ? ` · ${title}` : ""),
      fields,
    },
    action.signal,
  )
  if (!answer) throw new BridgeError(msg("cancelQuestion"))
  return answer
}

async function canReadFile(ctx, op, resource) {
  await op.validate()
  op.signal.throwIfAborted()
  const request = { sessionID: op.sessionID, agent: op.agent ?? "build", action: "read", resources: [resource] }
  try {
    const allowed = op.authorize ? await op.authorize(request, op.signal) : await ctx.permission.assert(request)
    return allowed !== false
  } catch {
    return false
  }
}

async function readablePath(ctx, op, path) {
  if (typeof path !== "string" || !path) return
  const file = resolve(ctx.location.project?.directory ?? op.cwd, path)
  const resource = relative(op.cwd, file).split(sep).join("/")
  if (!resource || resource.includes(":")) return
  try {
    if (!inside(op.cwd, file)) return
  } catch {
    return
  }
  if (await canReadFile(ctx, op, resource)) return resource
}

async function workingChanges(ctx, op, data, diff) {
  const visible = []
  const result = Array.isArray(data) ? visible : { files: visible }
  let size = JSON.stringify(result).length
  for (const row of Array.isArray(data) ? data : data.files) {
    op.signal.throwIfAborted()
    if (diff && typeof row?.patch !== "string") continue
    const key = diff || typeof row?.file === "string" ? "file" : "path"
    const resource = await readablePath(ctx, op, typeof row === "string" ? row : row?.[key])
    if (!resource) continue
    let item
    if (diff) item = { file: resource, patch: row.patch, status: row.status, ...(row.more === true && { more: true }) }
    else if (typeof row === "string") item = resource
    else {
      const { status, additions, deletions } = row
      item = { [key]: resource, status, additions, deletions }
    }
    // Keep the first overflowing row for boundedResult to mark truncation
    // and include any partial patch. Later paths need no permission prompts.
    size += JSON.stringify(item).length + (visible.length ? 1 : 0)
    visible.push(item)
    if (size > maxResult) break
  }
  return result
}

async function git(ctx, op, action) {
  if (!Object.hasOwn(op.host.tools, "read")) throw new BridgeError(msg("gitRead"))
  if (!["status", "branches", "diff"].includes(action)) throw new BridgeError(msg("gitActions"))
  if (action === "branches" && !(await canReadFile(ctx, op, ".git/refs/heads"))) throw new BridgeError(msg("gitRead"))
  let data
  try {
    if (action === "branches") return (await ctx.vcs.branch.list({ limit: 100 })).data
    data =
      action === "diff" ? (await ctx.vcs.diff({ mode: "working", context: 3 })).data : (await ctx.vcs.status()).data
    if (!Array.isArray(data) && !(action === "status" && Array.isArray(data?.files))) throw Error()
  } catch {
    throw new BridgeError(action === "diff" ? msg("gitDiff") : msg("gitStatus"))
  }
  return workingChanges(ctx, op, data, action === "diff")
}

export async function dispatch(ctx, op, name, args) {
  if (!object(args)) throw new BridgeError(msg("toolArgs"))
  op.signal.throwIfAborted()
  await op.validate()
  op.signal.throwIfAborted()
  let result, native
  if (op.readOnly && !planCall(name, args)) throw new BridgeError(msg("readOnly"))
  if (name === "list_tools") {
    const tools = visibleTools(op.host.tools, op.readOnly)
    if (!args.name) result = Object.keys(tools)
    else if (Object.hasOwn(tools, args.name)) {
      const { description, input } = tools[args.name]
      result = { description, input }
    }
  } else if (name === "question") result = await question(ctx, op, args)
  else if (name === "git") result = await git(ctx, op, args.action)
  else if (name === "list_helpers") result = await listHelpers(ctx, op, args)
  else {
    // Only the host tool step executes an action. It owns argument validation,
    // permission checks, background jobs, progress, and the native transcript.
    const target = name === "call_tool" ? args : { name, input: args }
    if (typeof target.name !== "string" || !Object.hasOwn(op.host.tools, target.name) || !object(target.input)) {
      throw new BridgeError(msg("chooseTool"))
    }
    native = await op.host.call(target.name, target.input, op.signal)
    if (!native) throw new BridgeError(msg("noResult"))
  }
  await op.validate()
  op.signal.throwIfAborted()
  if (native) {
    const out = nativeOutput(native, name)
    if (out && native.delivered) {
      const dynamicInstructionsTruncated = Boolean(
        native.dynamicInstructions?.length && JSON.parse(out.text).dynamicInstructionsTruncated,
      )
      op.onDelivery?.(() => {
        if (!op.signal.aborted) native.delivered({ dynamicInstructionsTruncated })
      })
    }
    if (native.type === "error") throw new BridgeError(out?.text || msg("toolDenied"))
    if (!out || (!out.text && !out.media?.length)) throw new BridgeError(msg("noText"))
    if (out.media?.length) {
      return { content: [...(out.text ? [{ type: "text", text: out.text }] : []), ...out.media] }
    }
    return out.text
  }
  const text = boundedResult(result, name)
  if (!text) throw new BridgeError(msg("noText"))
  return text
}
