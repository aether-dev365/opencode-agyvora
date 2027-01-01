import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { pathToFileURL } from "node:url"
import { git, reviewExclusions, scope } from "./scope.mjs"
import { checkText, privatePath } from "../quality/text.mjs"

export function redactDiff(diff) {
  assert.doesNotMatch(
    diff,
    /^Binary files |^(?:new file |deleted file |old |new )mode (?:120000|160000)/m,
    "Unsupported review material",
  )
  const sanitized = diff.split("\n").map((line) => {
    if (privatePath.test(line)) {
      return `${line[0]}[personal path removed]`
    }
    return line
  })
  checkText("candidate diff", sanitized.map((line) => line.trimEnd()).join("\n") + "\n")
  return sanitized.join("\n")
}

const nonempty = (value) => typeof value === "string" && value.trim().length > 0

function acceptableReport(row, reasons) {
  if (row.blockers !== undefined && (!Array.isArray(row.blockers) || row.blockers.length)) return false
  if (!Array.isArray(row.findings)) return false
  if (!row.findings.length) return row.verdict === "pass"
  if (row.verdict !== "findings") return false
  return row.findings.every((finding, index) => {
    if (!nonempty(finding?.path) || !nonempty(finding.impact)) return false
    if (finding.severity === "P3") return true
    return finding.severity === "P2" && reasons !== null && typeof reasons === "object" && nonempty(reasons[index])
  })
}

// Local attestations cannot prove provider identity or grant GitHub approval.
export function modelEvidence(candidate, packet) {
  const models = new Set()
  const contexts = new Set()
  let incomplete = false
  for (const role of [null, ...candidate.roles]) {
    const model = role ? packet?.assignments?.[role] : packet?.implementation
    if (!model) return "incomplete"
    if (typeof model !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(model)) return "fail"
    const name = model.split("/")[1].toLowerCase()
    if (models.has(name)) return "fail"
    models.add(name)
    if (!role) continue
    const row = packet.reports?.[role]
    if (!row || row.verdict === "incomplete") {
      incomplete = true
      continue
    }
    if (
      row.base !== candidate.base ||
      row.head !== candidate.head ||
      row.model !== model ||
      row.tools !== false ||
      row.isolated !== true ||
      typeof row.context !== "string" ||
      !/^[\w-]{1,64}$/.test(row.context) ||
      contexts.has(row.context) ||
      !acceptableReport(row, packet.deferrals?.[role]) ||
      typeof row.retest !== "string" ||
      !row.retest.trim()
    )
      return "fail"
    contexts.add(row.context)
  }
  return incomplete ? "incomplete" : "pass"
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [action = "plan", base, head, file, ...extra] = process.argv.slice(2)
  assert.ok(
    ["plan", "prepare", "models"].includes(action) &&
      !extra.length &&
      (action === "models" ? base && head && file : !file),
    "Expected plan, prepare or models BASE HEAD FILE",
  )
  const candidate = base ? scope("range", base, head) : scope()
  if (action === "models") {
    assert.ok(candidate.paths.length, "No files changed")
    candidate.modelReview = modelEvidence(candidate, JSON.parse(readFileSync(file, "utf8")))
    process.exitCode = { pass: 0, fail: 1, incomplete: 2 }[candidate.modelReview]
  }
  if (action === "prepare") {
    assert.equal(candidate.mode, "range", "Review material requires two committed revisions")
    assert.ok(candidate.paths.length, "No files changed")
    candidate.diff = redactDiff(
      git(
        ...(base === "root" ? ["diff-tree", "--root", "--no-commit-id", "-r", "-p"] : ["diff"]),
        "--no-ext-diff",
        "--no-textconv",
        "--no-renames",
        "--no-color",
        ...(base === "root" ? [head] : [base, head]),
        "--",
        ...reviewExclusions,
      ),
    )
  }
  // Inspect the result locally before sharing. Pattern checks cannot identify every private value.
  console.log(JSON.stringify(candidate, null, 2))
}
