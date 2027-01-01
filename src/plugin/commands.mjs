import { singleLine } from "../shared/labels.mjs"
import { msg } from "../shared/messages.mjs"
import { hunks, toolRoute } from "../session/display.mjs"
import { plain } from "../shared/output.mjs"
export { plain }

const hostMcpRule = /^mcp\(opencode_host\/(\*|[\w.-]{1,64})\)$/
const mcpTitle = /^MCP Tool:? (?:([\w.-]+)\/|mcp_opencode_host_)?([\w.-]{1,64})$/
const serverKeys = ["ServerName", "serverName", "server_name"]
const toolKeys = ["ToolName", "toolName", "tool_name"]
const mcpFields = new Set([...serverKeys, ...toolKeys, "Arguments", "arguments"])
// Read aliases only after isHostBridgePermission has verified the identities.
export function bridgeCall(tool) {
  const raw = tool.rawInput ?? {}
  const name = raw.ToolName ?? raw.toolName ?? raw.tool_name ?? mcpTitle.exec(tool.title)?.[2]
  if (Object.hasOwn(raw, "Arguments") && Object.hasOwn(raw, "arguments")) return {}
  return { name, input: raw.Arguments ?? raw.arguments }
}
const validRule = (name) =>
  typeof name === "string" && name.length <= 256 && name.trim() && !/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029\ufffd]/u.test(name)

export function isHostBridgePermission(tool, options, hasBridge) {
  if (hasBridge !== true || !Array.isArray(options) || options.filter((o) => o?.kind === "allow_once").length !== 1)
    return false
  const raw = tool?.rawInput ?? {}
  if (typeof raw !== "object" || Array.isArray(raw)) return false
  const rules = options
    .filter((o) => o?.kind === "allow_always")
    .map((o) => validRule(o.name) && hostMcpRule.exec(o.name.trim())?.[1])
  if (rules.some((name) => !name)) return false
  if (tool?.kind === "read") {
    const path = raw.Path ?? raw.path
    return (
      typeof path === "string" &&
      Object.keys(raw).every((k) => k === "Path" || k === "path") &&
      (raw.Path === undefined || raw.path === undefined || raw.path === raw.Path) &&
      toolRoute(tool) === "schema" &&
      rules.every((name) => name === "*" || path.endsWith(`/${name}.json`))
    )
  }
  if (tool?.kind !== "execute" || Object.keys(raw).some((k) => !mcpFields.has(k))) return false
  // Every supplied identity must agree. A remembered-rule label cannot
  // override an explicit external server, even under a different spelling.
  const servers = serverKeys.filter((k) => Object.hasOwn(raw, k))
  if (servers.some((k) => raw[k] !== "opencode_host")) return false
  const names = toolKeys.filter((k) => Object.hasOwn(raw, k)).map((k) => raw[k])
  const label = typeof tool.title === "string" && mcpTitle.exec(tool.title)
  if (label?.[1] && label[1] !== "opencode_host") return false
  if (!servers.length && (!rules.length || !label)) return false
  if (label) names.push(label[2])
  return (
    names.length > 0 &&
    names.every((name) => typeof name === "string" && /^[\w.-]{1,64}$/.test(name) && name === names[0]) &&
    rules.every((name) => name === "*" || name === names[0])
  )
}

const clip = (text, limit) => text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "")
const readable = (value) => Boolean(singleLine(value))

// Check readability on the original fields first. Escaping must never turn
// invisible input into evidence of an operation. JSON already quotes slashes.
function visible(text, json) {
  return text.replace(/[\\\p{Cc}\p{Cf}\p{Cs}\u2028\u2029\ufffd]/gu, (ch) => {
    if (ch === "\n") return ch
    if (ch === "\\") return json ? ch : "\\\\"
    if (ch === "\t") return "\\t"
    if (ch === "\r") return "\\r"
    const hex = ch.codePointAt(0).toString(16)
    if (hex.length <= 2) return "\\x" + hex.padStart(2, "0")
    return hex.length <= 4 ? "\\u" + hex.padStart(4, "0") : `\\u{${hex}}`
  })
}

function diffText(before = "", after = "") {
  const changes = hunks(before ? before.split("\n") : [], after ? after.split("\n") : [])
  if (!changes) return msg("diffLarge", before.length, clip(before, 700)) + msg("after", after.length, clip(after, 700))
  if (!changes.length) return msg("unchanged")
  if (changes.length > 100) changes.push(msg("diffTruncated"))
  return changes.join("\n")
}

// Keep the operation readable, and retain fields the formatted view did not
// cover. A field name alone is not enough to identify duplicate diff text.
function formatPermission({ locations, content, rawInput }) {
  const targets = [],
    changes = [],
    params = [],
    extras = [],
    notes = [],
    diffs = []
  const extra = (value) => {
    if (value != null && (typeof value !== "object" || Object.keys(value).length)) extras.push(JSON.stringify(value))
  }
  for (const location of Array.isArray(locations) ? locations : []) {
    if (!readable(location?.path)) {
      extra(location)
      continue
    }
    const { path, line, ...rest } = location
    targets.push(path + (line == null ? "" : `:${line}`))
    extra(rest)
  }
  for (const block of Array.isArray(content) ? content : []) {
    if (block?.type === "diff" && [block.oldText, block.newText].every((s) => s == null || typeof s === "string")) {
      const { type, path, oldText, newText, ...rest } = block
      if (path) changes.push(path)
      changes.push(diffText(oldText ?? "", newText ?? ""))
      diffs.push(block)
      extra(rest)
    } else if (block?.type === "terminal") {
      const { type, terminalId, ...rest } = block
      notes.push(`terminal: ${terminalId}`)
      extra(rest)
    } else if (block?.type === "content" && block.content && typeof block.content === "object") {
      const { type, content: data, ...rest } = block
      const { text, uri, resource, ...other } = data
      notes.push(uri, text, resource?.uri, resource?.text)
      if (resource) {
        const { uri, text, ...remaining } = resource
        extra(remaining)
      }
      extra(other)
      extra(rest)
    } else if (typeof block === "string") notes.push(block)
    else extra(block)
  }
  if (rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)) {
    const rest = { ...rawInput }
    for (const key of ["command", "cwd", "workdir", "path", "file", "description"]) {
      if (!readable(rest[key])) continue
      params.push(`${key}: ${rest[key]}`)
      delete rest[key]
    }
    for (const key of ["oldText", "newText"]) {
      if (typeof rest[key] === "string" && diffs.some((diff) => diff[key] === rest[key])) delete rest[key]
    }
    if (Object.keys(rest).length) extras.unshift(JSON.stringify(rest))
  } else if (rawInput != null) extras.unshift(JSON.stringify(rawInput))
  return [targets, changes, params, extras, notes]
    .map((group) => visible(group.filter(Boolean).join("\n"), group === extras))
    .filter((group) => group.trim())
}

function preview(title, sections, scope) {
  const full = `${title}\n${sections.join("\n")}${scope}`
  if (full.length <= 6000) return full
  const heading = title.length <= 300 ? title : clip(title, 300) + "…"
  const suffix = msg("truncated", full.length, scope)
  // Keep space for the next sections even if the first diff spans a file.
  const reserved = sections.map((text) => Math.min(text.length, 700))
  let spare = 6000 - heading.length - sections.length - suffix.length - reserved.reduce((a, b) => a + b, 0)
  const details = sections.map((text, i) => {
    const budget = reserved[i] + spare
    spare = Math.max(0, budget - text.length)
    return text.length > budget ? clip(text, budget - 1) + "…" : text
  })
  return [heading, ...details].join("\n") + suffix
}

export async function askPermission(ask, tool, options) {
  const no = options.find((o) => o.kind === "reject_once")
  const once = options.find((o) => o.kind === "allow_once")
  const title = singleLine(tool?.title)
  if (!title) return no
  const { rawInput, content, locations } = tool
  const hasInput = (value) => {
    if (typeof value === "string") return readable(value)
    return (
      value &&
      typeof value === "object" &&
      Object.entries(value).some(
        ([key, item]) => !["type", "kind", "mimeType", "_meta"].includes(key) && hasInput(item),
      )
    )
  }
  // Protocol discriminators and annotations alone do not describe an action.
  const hasContent =
    Array.isArray(content) &&
    content.some((block) => {
      if (block?.type === "diff") return [block.oldText, block.newText].some(readable)
      if (block?.type === "terminal") return readable(block.terminalId)
      if (block?.type !== "content") return readable(block)
      const data = block.content
      return [data?.text, data?.uri, data?.resource?.uri, data?.resource?.text].some(readable)
    })
  if (!hasContent && Array.isArray(content) && content.some((block) => block?.type === "diff")) return no
  if (!hasInput(rawInput) && !hasContent && !(Array.isArray(locations) && locations.some((l) => readable(l?.path))))
    return no
  const details = formatPermission(tool)
  if (!details.length) return no
  // Only the agent knows the scope and lifetime of remembered rules. Preserve
  // its exact option and name, never infer a rule from the tool title.
  const choices = [{ value: "no", label: msg("deny"), option: no }]
  if (once) choices.push({ value: "yes", label: msg("once"), option: once })
  const always = options.filter((o) => o.kind === "allow_always" && validRule(o.name))
  for (const [index, option] of always.entries()) {
    choices.push({ value: `always-${index}`, label: msg("always", option.name), option })
  }
  if (choices.length === 1) return no
  const rules = always.map((o) => o.name).join("\n")
  const scope = always.length ? msg("rules") + (rules.length <= 1500 ? `\n${rules}` : msg("options")) : ""
  const result = await ask(
    msg("authorize"),
    preview(title, details, scope),
    choices.map(({ value, label }) => ({ value, label })),
  )
  return choices.find((o) => o.value === result)?.option ?? no
}
