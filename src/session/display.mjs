import { msg } from "../shared/messages.mjs"
import { relative, resolve, sep } from "node:path"
import { homedir } from "node:os"
import { shortLabel, singleLine } from "../shared/labels.mjs"
import { plain } from "../shared/output.mjs"
import { inside } from "./context.mjs"

const secretFile =
  /(?:\.env(?:rc)?|id_(?:rsa|ed25519|ecdsa|dsa))(?:\b|_)|password|passwd|passcode|token|bearer|secret|api[ _-]?key|keychain|credential|口令|密钥|密码|令牌|验证码|动态码/i
const credential =
  /(?:\b(?:sk|ghp|gho|ghu|ghs|ghr|glpat|xox[baprs])[-_][\w-]{12,}|AIza[\w-]{20,}|ya29\.[\w.-]{20,}|eyJ[\w-]{20,}\.[\w-]{20,}|[\da-f]{32,})/i
const unsafePath = /(?:https?|file):|(?:^|[^\w.])(?:~?\/|\.\.\/|[A-Za-z]:[\\/]|\\\\)\S/i
const clip = (text, limit) => text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "")

function secretLabel(text) {
  if (secretFile.test(text) || credential.test(text)) return true
  return text.match(/[\w-]{32,}/g)?.some((word) => {
    if (!/[A-Z]/.test(word) || !/[a-z]/.test(word) || !/\d/.test(word)) return false
    // A date followed by normal hyphenated or underscored words is common
    // in migrations and specs. Mixed alphanumeric payloads stay private.
    const parts = word.split(/[-_]/)
    return parts.length < 3 || !parts.every((part) => /^(?:[a-z]+|v?\d{1,4})$/i.test(part))
  })
}

export function chatTitle(sessionID, text = "") {
  const first = text
    .split(/[\r\n\u0085\u2028\u2029]/, 1)[0]
    .trim()
    .replace(/\s+/g, " ")
  const fallback = msg("session", sessionID.slice(-6))
  // Avoid obvious credentials, addresses, pasted code and local paths in
  // the session picker. Never use a synthesized system or attachment prompt.
  if (
    !first ||
    !/^[\p{L}\p{N} ，。！？、：,.?!()（）《》“”‘’_-]+$/u.test(first) ||
    secretLabel(first) ||
    /\b(pin|otp|2fa|mfa)\b|\d{6}/i.test(first)
  )
    return fallback
  const chars = Array.from(first)
  return chars.slice(0, 40).join("") + (chars.length > 40 ? "…" : "")
}

export function planInfo(entries) {
  if (
    !Array.isArray(entries) ||
    !entries.length ||
    entries.length > 500 ||
    !entries.every((e) => typeof e?.content === "string" && ["pending", "in_progress", "completed"].includes(e.status))
  )
    return
  const done = entries.filter((e) => e.status === "completed").length
  const current = entries.find((e) => e.status === "in_progress") ?? entries.find((e) => e.status === "pending")
  const label = current && singleLine(current.content)
  const step = label && !secretLabel(label) && !unsafePath.test(label) ? shortLabel(label, 140) : undefined
  const summary = msg("plan", done, entries.length) + (step ? ` · ${step}` : current ? "" : msg("doneSuffix"))
  return { completed: done, total: entries.length, step, summary }
}

// Find separate hunks by longest common subsequence. Bound the work before
// allocating the table; large changes are better reviewed with a local diff.
export function hunks(a, b) {
  let start = 0,
    end = 0
  while (start < a.length && a[start] === b[start]) start++
  while (end + start < Math.min(a.length, b.length) && a.at(-1 - end) === b.at(-1 - end)) end++
  a = a.slice(start, a.length - end)
  b = b.slice(start, b.length - end)
  const columns = b.length + 1
  const cells = (a.length + 1) * columns
  if (cells > 1_000_000) return
  const table = new Uint32Array(cells)
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      const k = i * columns + j
      table[k] = a[i] === b[j] ? 1 + table[k + columns + 1] : Math.max(table[k + columns], table[k + 1])
    }
  }
  const lines = []
  let i = 0,
    j = 0
  while (i < a.length || j < b.length) {
    if (lines.length > 100) break
    if (i < a.length && a[i] === b[j]) {
      i++
      j++
      continue
    }
    const left = i,
      right = j
    while ((i < a.length || j < b.length) && a[i] !== b[j]) {
      const k = i * columns + j
      if (j === b.length || (i < a.length && table[k + columns] >= table[k + 1])) i++
      else j++
    }
    lines.push(
      `@@ -${start + left + Number(i > left)},${i - left} +${start + right + Number(j > right)},${j - right} @@`,
    )
    for (let n = left; n < i && lines.length <= 100; n++) lines.push("-" + a[n])
    for (let n = right; n < j && lines.length <= 100; n++) lines.push("+" + b[n])
  }
  return lines
}

const kinds = new Set(["read", "edit", "delete", "move", "search", "execute", "fetch", "think", "switch_mode", "other"])

function projectPath(cwd, path) {
  if (
    typeof path !== "string" ||
    path.length > 4096 ||
    /[`\p{Cc}\p{Cf}\p{Cs}\u2028\u2029\ufffd]/u.test(path) ||
    (sep !== "\\" && path.includes("\\"))
  )
    return
  try {
    if (!inside(cwd, path)) return
    const local = relative(cwd, resolve(cwd, path)).split(sep).join("/")
    if (local && !secretLabel(local)) return shortLabel(local, 240)
  } catch {
    /* An inaccessible or dangling path is not displayable. */
  }
}

// Classify before the ACP boundary discards rawInput. Never put arbitrary
// tool arguments, schema filenames or the server's input into display cards.
export function toolRoute({ rawInput, kind, title, locations }) {
  const server = rawInput?.ServerName ?? rawInput?.serverName ?? rawInput?.server_name
  if (typeof server === "string") return server === "opencode_host" ? "host" : "external"
  if (kind !== "read") return
  const path =
    rawInput?.Path ??
    rawInput?.path ??
    locations?.[0]?.path ??
    (typeof title === "string" && /^Read(?: file)?:? [`'"]?([^`'"]+)[`'"]?$/i.exec(title)?.[1])
  if (typeof path !== "string") return
  const normalized = path.split(sep).join("/")
  const local = normalized.startsWith(homedir().split(sep).join("/") + "/")
    ? normalized.slice(homedir().length + 1)
    : normalized.startsWith("~/")
      ? normalized.slice(2)
      : ""
  if (/^\.gemini\/antigravity-cli\/mcp\/opencode_host\/[\w.-]{1,64}\.json$/.test(local)) return "schema"
}

export function safeToolInfo(update, cwd) {
  const kind = kinds.has(update.kind) ? update.kind : "other"
  let label = singleLine(update.title)
  if (/^MCP Tool\b/i.test(label)) {
    label = /^(MCP Tool [a-z_][\w.-]{0,63})(?=$|[\s(:{[])/i.exec(label)?.[1] ?? ""
  }
  const file = /^(Read|Edit|Write) ((?:[a-zA-Z]:)?[\\/][^\s]+)$/.exec(label)
  if (file) {
    const local = projectPath(cwd, file[2])
    if (local) label = `${file[1]} ${local}`
  }
  // Titles can themselves contain commands, URLs or absolute paths.
  const title =
    label &&
    !secretLabel(label) &&
    !unsafePath.test(label) &&
    /^[\p{L}\p{N}\p{Extended_Pictographic}\p{Emoji_Modifier}\u200d\ufe0f _.,:，。：（）()…/@#`'"+*?\[\]-]+$/u.test(
      label,
    )
      ? shortLabel(label, 160)
      : `AGY ${kind}`
  const location = Array.isArray(update.locations) && update.locations[0]?.path
  const diff = Array.isArray(update.content) && update.content.find((c) => c?.type === "diff")
  const path = projectPath(cwd, location || diff?.path)
  return { kind, title, ...(path && { path }) }
}

function preview({ path, oldText, newText }, cwd) {
  if (typeof newText !== "string" || (oldText != null && typeof oldText !== "string")) return ""
  const title = projectPath(cwd, path)
  if (!title) return ""
  const lines =
    newText.length + (oldText?.length ?? 0) > 200_000
      ? undefined
      : hunks(oldText ? plain(oldText).split("\n") : [], newText ? plain(newText).split("\n") : [])
  if (!lines) return msg("largeFile", title)
  if (!lines.length) return ""
  const body = lines
    .slice(0, 100)
    .map((line) => {
      if (/^[-+]/.test(line) && (unsafePath.test(line) || secretLabel(line))) return line[0] + msg("hidden")
      return line
    })
    .join("\n")
  const more = body.length > 6000 || lines.length > 100
  const suffix = more ? msg("partial") : ""
  return `\n\`${title}\`\n\n\`\`\`diff\n${clip(body, 6000)}\n\`\`\`\n${suffix}`
}

function diffPreview(content, cwd) {
  if (!Array.isArray(content)) return ""
  let text = ""
  for (const item of content) {
    if (item?.type !== "diff") continue
    const block = preview(item, cwd)
    if (text.length + block.length > 8000) {
      text += msg("moreChanges")
      break
    }
    text += block
  }
  return text
}

export function toolDisplay(label, update, cwd = process.cwd()) {
  const title = singleLine(label, 300).replaceAll("`", " ")
  return `\n\n> AGY · \`${title}\`\n${diffPreview(update?.content, cwd)}\n`
}

const fenceMarker = /^ {0,3}(`{3,}|~{3,})(.*)$/

// Keep a bounded prefix for an unfinished line. A backtick in the info
// string disqualifies a backtick fence even if it arrives many chunks later.
function pendingLine(text) {
  if (text.length <= 512) return text
  const marker = text.match(fenceMarker)
  if (!marker || (marker[1][0] === "`" && marker[2].includes("`"))) return "text"
  // Only the marker and whether the suffix is empty, blank or nonblank matter.
  return marker[1].slice(0, 512) + (marker[2].trim() ? "info" : marker[2] ? " " : "")
}

export function turnDisplay(emit, activity, thought, cwd = process.cwd()) {
  const seen = new Set()
  const calls = new Map()
  const delayed = []
  const omitted = msg("moreTools")
  let count = 0,
    overflow = false
  let remaining = 16_000,
    deferred = "",
    summary = "",
    line = "",
    fence = ""
  function nextFence(source) {
    const marker = source.match(fenceMarker)
    if (!marker) return fence
    if (!fence) return marker[1][0] === "`" && marker[2].includes("`") ? "" : marker[1]
    return marker[1].startsWith(fence) && !marker[2].trim() ? "" : fence
  }
  const inCode = () => fence || nextFence(line) || /^ {0,3}(`{1,2}|~{1,2})$/.test(line)
  function show(label, detail = "", id) {
    if (!remaining) return
    let block = toolDisplay(label) + detail
    const key = `${id}:${block}`
    if (seen.has(key)) return
    seen.add(key)
    if (block.length + omitted.length > remaining) {
      block = omitted
      remaining = 0
    } else remaining -= block.length
    if (deferred || inCode()) deferred += block
    else {
      emit(block)
      line = ""
    }
  }
  function flush() {
    if (count) show(msg("completedCalls", count), "", calls.size)
    count = 0
  }
  function settleDelayed() {
    if (delayed.length) line = ""
    for (const close of delayed.splice(0)) close()
  }
  function card(info) {
    const settle = () => activity(info)?.("completed")
    if (inCode()) delayed.push(settle)
    else {
      settle()
      line = ""
    }
  }
  return {
    thought(chunk) {
      thought?.(plain(chunk))
    },
    text(chunk) {
      flush()
      const clean = plain(chunk)
      const parts = (line + clean).split("\n")
      line = pendingLine(parts.pop())
      for (const part of parts) fence = nextFence(part)
      emit(clean)
      if (!inCode()) settleDelayed()
    },
    status(label) {
      if (activity) card({ kind: "tool", toolKind: "other", title: label })
      else show(label)
    },
    // A title alone does not identify an MCP server. Confirm it against
    // an actual call admitted on this conversation's private bridge.
    hostTool(name) {
      const matches = [...calls.values()].filter(
        (call) => !call.done && call.candidate === name && call.route !== "external",
      )
      // Account for explicit host routes first. Without a server identity
      // never guess which of two simultaneous same-name calls is external.
      const next =
        matches.find((call) => !call.matched && call.route === "host") ?? matches.find((call) => !call.matched)
      if (!next) return
      next.matched = true
      if (matches.every((call) => call.matched)) for (const call of matches) call.hidden = true
    },
    // OpenCode renders the next native tool step as a separate Markdown block.
    newStep() {
      line = fence = ""
      settleDelayed()
      for (const call of calls.values()) if (call.end && !call.done) call.handedOff = true
    },
    plan(info) {
      if (activity) card({ kind: "plan", ...info })
      else show(info.summary)
    },
    summary(label) {
      if (!activity) summary = toolDisplay(label)
    },
    tool(_label, update) {
      const { toolCallId: id, status, content } = update ?? {}
      if (typeof id !== "string" || !id.trim() || id.length > 1024) {
        if (!activity && remaining) {
          const diff = diffPreview(content, cwd)
          if (diff) show(msg("changes"), diff)
        }
        return
      }
      let call = calls.get(id)
      if (call?.done) return
      if (!call) {
        if (calls.size >= 64) {
          if (!overflow) {
            const title = msg("omitted")
            if (activity) card({ kind: "tool", toolKind: "other", title })
            else show(title)
          }
          overflow = true
          return
        }
        call = {}
        calls.set(id, call)
      }
      if (update.route) {
        call.route = update.route
        call.hidden = update.route === "host" || update.route === "schema"
      }
      const kind = update.kind ?? call.pending?.kind
      if (kind === "execute" && typeof update.title === "string") {
        call.candidate ??=
          /^(?:MCP Tool:? (?:opencode_host\/|mcp_opencode_host_)?|mcp_opencode_host_)([\w.-]{1,64})$/.exec(
            update.title,
          )?.[1]
      }
      const done = status === "completed" || status === "failed"
      // An initial ACP notification may have only an ID. Wait for a label
      // before opening a visible row: it may be the host's own MCP relay.
      if (activity && !call.info) {
        const { kind: toolKind, title, path } = safeToolInfo({ ...update, kind }, cwd)
        const target = path ?? call.pending?.path
        if (!done && !update.title && ["execute", "other"].includes(toolKind)) {
          call.pending = { kind: toolKind, path: target }
        } else {
          call.info = { kind: "tool", toolKind, title, ...(target && { path: target }) }
        }
      }
      if (
        !done &&
        call.info &&
        !call.end &&
        !call.hidden &&
        (!call.candidate || call.route === "external") &&
        !inCode()
      ) {
        call.end = activity(call.info)
        if (call.end) line = ""
      }
      if (remaining && Array.isArray(content)) {
        const diff = diffPreview(content, cwd)
        if (diff) call.detail = diff
      }
      if (!done) return
      call.done = true
      // A late route can hide a tool after its row opened. Close such rows
      // via the same fence-aware path as other activity, never mid-snippet.
      if ((call.handedOff || (call.hidden && !call.end)) && status === "completed" && !call.detail) return
      if (activity) {
        let detail = call.detail
        if (detail) {
          if (detail.length + omitted.length > remaining) {
            detail = remaining ? msg("remaining") : ""
            remaining = 0
          } else remaining -= detail.length
        }
        // A diff belongs in a removable display record. If the tool started
        // inside Markdown, open that record only when the block is over.
        const settle = () => {
          line = ""
          const end = call.handedOff ? activity(call.info) : (call.end ?? activity(call.info))
          end?.(status, detail)
        }
        if (inCode()) delayed.push(settle)
        else settle()
      } else if (call.detail || status === "failed") {
        flush()
        show(status === "failed" ? msg("toolFailed") : msg("changes"), call.detail, id)
      } else if (!call.handedOff) count++
      call.detail = undefined
    },
    finish() {
      flush()
      if (!deferred && !delayed.length && !summary) return
      const open = nextFence(line)
      if (!activity && (open || deferred)) emit((open ? `\n${open}\n` : "") + deferred)
      settleDelayed()
      deferred = ""
      if (summary) emit(summary)
      summary = ""
    },
  }
}
