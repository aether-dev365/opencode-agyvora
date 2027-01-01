export const maxResult = 32_000
const minResult = 1024
const MiB = 1024 * 1024
const maxMediaBytes = 20 * MiB
const maxMediaCount = 16
const maxBase64Chars = Math.ceil(maxMediaBytes / 3) * 4
const imageMimes = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"])

export function plain(value) {
  return String(value ?? "").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "")
}

// Count JSON escapes without cutting a Unicode code point in half.
export function jsonExcerpt(text, budget) {
  let size = 0,
    length = 0
  for (const char of text) {
    size += JSON.stringify(char).length - 2
    if (size > budget) return { text: text.slice(0, length), truncated: true }
    length += char.length
  }
  return { text, truncated: false }
}

const marker = (omitted) => `\n...[OpenCode: middle output truncated (${omitted} chars omitted)]...\n`

// Prefer a 60/40 split, but keep whole first and last lines when both fit.
// A final newline belongs to the diagnostic on its preceding line.
function foldBudgets(text, limit, measure) {
  const space = limit - measure(marker(text.length))
  let head = Math.ceil(space * 0.6)
  const firstEnd = text.indexOf("\n") + 1
  const lastStart = text.lastIndexOf("\n", text.length - (text.endsWith("\n") ? 2 : 1)) + 1
  if (firstEnd && lastStart > firstEnd && firstEnd + text.length - lastStart < limit) {
    const first = measure(text.slice(0, firstEnd))
    const last = measure(text.slice(lastStart))
    if (first + last <= space) head = Math.max(first, Math.min(head, space - last))
    else if (first + last + measure(marker(lastStart - firstEnd)) <= limit) return [first, last]
  }
  return [head, space - head]
}

export function foldText(text, limit = maxResult) {
  if (text.length <= limit) return text
  if (limit < 120) return text.slice(0, Math.max(0, limit)).replace(/[\ud800-\udbff]$/, "")
  const [prefix, suffix] = foldBudgets(text, limit, (s) => s.length)
  const head = text.slice(0, prefix).replace(/[\ud800-\udbff]$/, "")
  const tail = text.slice(text.length - suffix).replace(/^[\udc00-\udfff]/, "")
  return head + marker(text.length - head.length - tail.length) + tail
}

function jsonTailExcerpt(text, budget) {
  let i = text.length
  while (i > 0 && budget > 0) {
    let start = i - 1
    if (start && /[\udc00-\udfff]/.test(text[start]) && /[\ud800-\udbff]/.test(text[start - 1])) start--
    budget -= JSON.stringify(text.slice(start, i)).length - 2
    if (budget < 0) break
    i = start
  }
  return text.slice(i)
}

// The caller reserves the surrounding JSON quotes separately.
export function jsonFoldText(text, budget) {
  if (text.length <= budget && JSON.stringify(text).length - 2 <= budget) return text
  if (budget < 120) return jsonExcerpt(text, budget).text
  const [prefix, suffix] = foldBudgets(text, budget, (s) => JSON.stringify(s).length - 2)
  const head = jsonExcerpt(text, prefix).text
  const tail = jsonTailExcerpt(text, suffix)
  return head + marker(text.length - head.length - tail.length) + tail
}

// Only clip free text. IDs, model names and schema fields must stay whole.
function clippedList(rows, result, key, limit) {
  const items = result[key]
  let remaining = limit - JSON.stringify(result).length
  for (const row of rows) {
    if (items.length) remaining-- // comma
    const size = JSON.stringify(row ?? null).length
    if (size <= remaining) {
      items.push(row)
      remaining -= size
      continue
    }
    const field = row?.type === "text" ? "text" : "patch"
    if (typeof row?.[field] === "string") {
      const partial = { ...row, [field]: "", truncated: true }
      const budget = remaining - JSON.stringify(partial).length
      partial[field] = jsonExcerpt(row[field], budget).text
      if (partial[field]) items.push(partial)
    }
    break
  }
  return JSON.stringify(result)
}

export function boundedResult(value, tool, type, limit = maxResult) {
  if (typeof value === "string" && type !== "json") return foldText(value, limit)
  const text = JSON.stringify(value)
  if (!text || text.length <= limit) return text
  if (Array.isArray(value)) return clippedList(value, { truncated: true, items: [] }, "items", limit)
  if (tool === "git" && Array.isArray(value?.files)) {
    return clippedList(value.files, { truncated: true, files: [] }, "files", limit)
  }
  if (tool === "list_helpers")
    return clippedList(value.models, { ...value, models: [], truncated: true }, "models", limit)
  // Opaque objects such as tool schemas cannot safely be used in part.
  const result = { truncated: true, preview: "" }
  result.preview = jsonExcerpt(typeof value === "string" ? value : text, limit - JSON.stringify(result).length).text
  return JSON.stringify(result)
}

// Keep updates in order, including as much of the first oversized one as fits.
function instructionPrefix(updates, remaining) {
  const kept = []
  for (const text of updates) {
    if (kept.length) remaining-- // comma
    const size = JSON.stringify(text).length
    if (size > remaining) {
      const excerpt = jsonExcerpt(text, remaining - 2).text // quotes
      if (excerpt) kept.push(excerpt)
      break
    }
    kept.push(text)
    remaining -= size
  }
  return kept
}

// Reserve the report identities and space to mark clipped instructions.
// The live admission path queues oversized inputs rather than acting on a
// fragment of a user's request.
function steeringBudget(reports) {
  const headers = reports?.length
    ? reports.map((row) => {
        const short = { ...row, text: "x", truncated: true }
        return JSON.stringify(row).length <= JSON.stringify(short).length ? row : short
      })
    : undefined
  return (
    maxResult -
    minResult -
    JSON.stringify({
      result: null,
      backgroundResults: headers,
      userMessages: [],
      userMessagesTruncated: true,
      dynamicInstructions: [],
      dynamicInstructionsTruncated: true,
      resetDynamicInstructions: true,
    }).length +
    4
  )
}

export function steeringFits(messages, reports) {
  return JSON.stringify(messages).length - 2 <= steeringBudget(reports)
}

// Supplemental messages share one JSON envelope with the native result.
// Preserve report IDs and status, and reserve space for a useful tool preview.
export function nativeResult(
  { value, type, reports, dynamicInstructions, resetDynamicInstructions, userMessages },
  tool,
) {
  if (!reports?.length && !dynamicInstructions && !resetDynamicInstructions && !userMessages?.length) {
    return boundedResult(value, tool, type)
  }
  const envelope = {
    result: null,
    backgroundResults: reports?.length ? reports : undefined,
    dynamicInstructions,
    resetDynamicInstructions,
  }
  if (userMessages?.length) {
    if (steeringFits(userMessages, reports)) envelope.userMessages = userMessages
    else {
      envelope.userMessages = instructionPrefix(userMessages, steeringBudget(reports))
      envelope.userMessagesTruncated = true
    }
  }
  const available = (data = envelope) => maxResult - JSON.stringify(data).length + 4 // replace null
  const updateBudget = () =>
    available({ ...envelope, dynamicInstructions: [], dynamicInstructionsTruncated: true }) - minResult
  if (reports?.length && available() < minResult) {
    const long = []
    envelope.backgroundResults = reports.map((row, i) => {
      const header = { ...row, text: "", truncated: true }
      // Short reports can cost less than the truncation flag alone.
      if (JSON.stringify(row).length <= JSON.stringify(header).length) return row
      long.push(i)
      return header
    })
    let space = available() - minResult
    // Reserve one unit per report before splitting the remaining text budget.
    if (space < long.length && dynamicInstructions?.length) {
      const total = updateBudget()
      space = total - Math.max(0, total - long.length) / 2
    }
    if (space < 0) return
    for (const i of long) {
      const row = reports[i]
      const excerpt = jsonExcerpt(row.text, Math.floor(space / long.length))
      envelope.backgroundResults[i] = excerpt.truncated ? { ...row, ...excerpt } : row
    }
  }
  if (dynamicInstructions?.length && available() < minResult) {
    envelope.dynamicInstructions = instructionPrefix(dynamicInstructions, updateBudget())
    envelope.dynamicInstructionsTruncated = true
  }
  const budget = available()
  if (budget < 128) return
  envelope.result =
    typeof value === "string" && type !== "json"
      ? jsonFoldText(value, budget - 2)
      : JSON.parse(boundedResult(value ?? null, tool, "json", budget))
  return JSON.stringify(envelope)
}

function normalizeMime(value) {
  if (typeof value !== "string") return ""
  const base = value.split(";", 1)[0].trim().toLowerCase()
  return base === "image/jpg" ? "image/jpeg" : base
}

function sanitizeLabel(name) {
  const clean =
    typeof name === "string"
      ? plain(name)
          .split(/[\\/]/)
          .at(-1)
          .trim()
          .replace(/[\r\n\t]/g, "")
      : ""
  return clean && clean !== "." && clean !== ".." && clean.length <= 128 ? clean : undefined
}

function parseDataUri(uri) {
  if (typeof uri !== "string" || !uri.startsWith("data:")) return
  const comma = uri.indexOf(",")
  if (comma < 0) return { invalid: true, mime: "" }
  const parts = uri
    .slice(5, comma)
    .split(";")
    .map((s) => s.trim())
  const mime = normalizeMime(parts[0])
  if (parts.length < 2 || parts.at(-1).toLowerCase() !== "base64") return { invalid: true, mime }
  return { mime, raw: uri.slice(comma + 1) }
}

function decodeBase64(raw, remainingBytes) {
  if (typeof raw !== "string") return { reason: "invalid" }
  if (raw.length > maxBase64Chars * 3) return { reason: "too_large" }
  let text = raw
  if (text.includes("%")) {
    try {
      text = decodeURIComponent(text)
    } catch {
      return { reason: "invalid" }
    }
  }
  const clean = text.replace(/[\r\n\t ]+/g, "")
  if (!clean || clean.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(clean)) return { reason: "invalid" }
  const approx = Math.floor(clean.length / 4) * 3 - (clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0)
  if (approx > remainingBytes) return { reason: "too_large" }
  const bytes = Buffer.from(clean, "base64")
  if (!bytes.length || bytes.toString("base64") !== clean) return { reason: "invalid" }
  if (bytes.length > remainingBytes) return { reason: "too_large" }
  return { data: clean, size: bytes.length }
}

function mediaCandidate(item) {
  if (!item || typeof item !== "object") return
  if (item.type === "file") {
    const label = sanitizeLabel(item.name ?? item.filename)
    const parsed = parseDataUri(item.uri)
    const declared = normalizeMime(item.mime) || normalizeMime(item.mediaType)
    const mime = declared || parsed?.mime || ""
    if (!parsed) return { label, mime, unavailable: true }
    const mismatch = Boolean(declared && parsed.mime && declared !== parsed.mime)
    return { label, mime, raw: parsed.raw, invalid: parsed.invalid || mismatch }
  }
  if (item.type === "image-data" || item.type === "file-data" || item.type === "image") {
    const label = sanitizeLabel(item.filename ?? item.name)
    const mime = normalizeMime(item.mediaType) || normalizeMime(item.mimeType) || normalizeMime(item.mime)
    return { label, mime, raw: item.data }
  }
}

// Extract validated inline images and PDFs from structured tool content into
// separate MCP blocks so binary data never consumes or overflows the 32K text budget.
function extractContentMedia(items) {
  let found = false,
    totalBytes = 0
  const rest = [],
    media = []
  const omit = (label, mime, omitted) => {
    rest.push({ type: "file", ...(label && { name: label }), ...(mime && { mime }), omitted })
  }
  for (const item of items) {
    const candidate = mediaCandidate(item)
    if (!candidate) {
      rest.push(item)
      continue
    }
    found = true
    const { label, mime, raw, unavailable, invalid } = candidate
    if (unavailable) {
      omit(label, mime, "unavailable")
      continue
    }
    if (!imageMimes.has(mime) && mime !== "application/pdf") {
      omit(label, mime, "unsupported")
      continue
    }
    if (invalid) {
      omit(label, mime, "invalid")
      continue
    }
    if (media.length >= maxMediaCount) {
      omit(label, mime, "too_many")
      continue
    }
    const decoded = decodeBase64(raw, maxMediaBytes - totalBytes)
    if (decoded.reason) {
      omit(label, mime, decoded.reason)
      continue
    }
    totalBytes += decoded.size
    if (imageMimes.has(mime)) {
      media.push({ type: "image", mimeType: mime, data: decoded.data })
    } else {
      const filename = label ?? `media-${media.length + 1}.pdf`
      media.push({
        type: "resource",
        resource: {
          uri: `opencode-tool://media/${media.length + 1}/${encodeURIComponent(filename)}`,
          mimeType: "application/pdf",
          blob: decoded.data,
        },
      })
    }
  }
  return { found, rest, media }
}

export function nativeOutput(native, tool) {
  if (native.type !== "content" || !Array.isArray(native.value)) {
    const text = nativeResult(native, tool)
    return text === undefined ? undefined : { text }
  }
  const { found, rest, media } = extractContentMedia(native.value)
  if (!found) {
    const text = nativeResult(native, tool)
    return text === undefined ? undefined : { text }
  }
  const hasEnvelope = Boolean(
    native.reports?.length ||
    native.dynamicInstructions ||
    native.resetDynamicInstructions ||
    native.userMessages?.length,
  )
  const textOnly = rest.every(
    (item) => item?.type === "text" && typeof item.text === "string" && Object.keys(item).length === 2,
  )
  if (textOnly) {
    const joined = rest.map((item) => item.text).join("\n")
    if (!joined && media.length && !hasEnvelope) return { text: "", media }
    const text = nativeResult({ ...native, value: joined, type: "text" }, tool)
    return text === undefined ? undefined : { text, ...(media.length && { media }) }
  }
  const text = nativeResult({ ...native, value: rest, type: "content" }, tool)
  return text === undefined ? undefined : { text, ...(media.length && { media }) }
}
