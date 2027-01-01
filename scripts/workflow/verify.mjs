import { readFileSync } from "node:fs"
import assert from "node:assert/strict"
import { pathToFileURL } from "node:url"
import { ROLES, scope } from "./scope.mjs"
import { createHash } from "node:crypto"
import { modelEvidence } from "./review.mjs"

const loginOf = (value) =>
  typeof value === "string" && /^[\w-]+(?:\[bot\])?$/i.test(value) ? value.toLowerCase() : null

// GitHub supplies reviews in chronological order. A pending or commented
// review cannot replace the user's most recent formal decision.
export function evaluate({ head, author, roster, reviews, roles = ROLES }) {
  if (!Array.isArray(roles) || !roles.length || roles.some((role) => !ROLES.includes(role))) return { status: "fail" }
  if (!/^[0-9a-f]{40}$/.test(head) || !loginOf(author) || !Array.isArray(reviews)) return { status: "incomplete" }
  const assignments = roles.map((role) => loginOf(roster?.[role]))
  if (assignments.some((name) => !name)) return { status: "incomplete" }
  if (
    new Set(assignments).size !== roles.length ||
    assignments.includes(loginOf(author)) ||
    assignments.some((name) => name.endsWith("[bot]"))
  )
    return { status: "fail" }
  const decisions = new Map()
  for (const row of reviews) {
    if (["PENDING", "COMMENTED"].includes(row?.state)) continue
    const login = loginOf(row?.user?.login)
    if (!login || !["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(row.state)) return { status: "fail" }
    decisions.set(login, row)
  }
  const missing = [],
    blocked = []
  for (const [i, role] of roles.entries()) {
    const row = decisions.get(assignments[i])
    if (row?.state === "CHANGES_REQUESTED") blocked.push(role)
    else if (row?.state !== "APPROVED" || row.commit_id !== head) missing.push(role)
  }
  for (const [login, row] of decisions) {
    if (row.state === "CHANGES_REQUESTED" && !assignments.includes(login)) blocked.push("unassigned")
  }
  return { status: blocked.length ? "fail" : missing.length ? "incomplete" : "pass", missing, blocked }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [base, head, evidence, mode, ...extra] = process.argv.slice(2)
  assert.ok(
    !extra.length && [undefined, "--release", "--team"].includes(mode) && !evidence?.startsWith("--"),
    "Expected BASE HEAD [FILE [--release|--team]]",
  )
  const candidate = scope("range", base, head)
  assert.ok(candidate.paths.length, "No files changed")
  const roles = mode === "--release" ? ROLES : candidate.roles
  const bytes = evidence && readFileSync(evidence)
  const packet = bytes && JSON.parse(bytes.toString("utf8"))
  const result =
    mode !== "--team"
      ? { status: modelEvidence({ ...candidate, roles }, packet) }
      : packet?.base === base && packet?.head === head && packet?.merged === true
        ? evaluate({
            ...packet,
            roles,
            roster: JSON.parse(process.env.AGYVORA_REVIEWERS ?? process.env.AGY_REVIEWERS ?? "{}"),
          })
        : { status: "incomplete", missing: roles }
  const receipt =
    mode === "--release" && result.status === "pass"
      ? `${head}:${createHash("sha256").update(bytes).digest("hex")}`
      : undefined
  console.log(JSON.stringify({ base, head, roles, ...result, receipt }))
  process.exitCode = { pass: 0, fail: 1, incomplete: 2 }[result.status]
}
