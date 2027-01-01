import { execFileSync } from "node:child_process"
import assert from "node:assert/strict"

export const ROLES = ["release", "runtime", "safety", "workflow"]
export const TRANSLATIONS = ["zh-CN", "ja", "es", "fr", "de"].map((locale) => `docs/i18n/README.${locale}.md`)
const community = ["docs/CODE_OF_CONDUCT.md", "docs/CONTRIBUTING.md", "docs/SECURITY.md"]
const qualityConfigs = [
  "scripts/quality/eslint.config.mjs",
  "scripts/quality/eslint-suppressions.json",
  "scripts/quality/tsconfig.json",
]
// Only deleted names in the historical diff may use these aliases. Snapshot checks use the current paths.
const moved = new Map(
  [...community, ...qualityConfigs, ...TRANSLATIONS, "docs/CHANGELOG.md"].map((path) => [path.split("/").at(-1), path]),
)
export const COMMANDS = ["check", "docs", "ready", "review", "verify"]
export const ROLE_FILES = ROLES.map((name) => `.opencode/agents/agy-${name}.md`)
export const COMMAND_FILES = COMMANDS.map((name) => `.opencode/commands/agy-${name}.md`)
// The old public files may appear only as deletions. Never read local copies for review.
const retired = [
  ...ROLE_FILES,
  ...COMMAND_FILES,
  "docs/workflow/development.md",
  "docs/workflow/review.md",
  "docs/workflow/review-checklists.md",
]
for (const path of retired) moved.set(path, "docs/CONTRIBUTING.md")
export const reviewExclusions = retired.map((path) => `:(exclude,literal)${path}`)

const entrypoints = ["server.mjs", "host-profile.mjs", "opencode-hook.mjs", "tui.tsx"]
const runtimeDocs = ["docs/architecture.md", "docs/configuration.md"]
const automation = new Set([
  ...community,
  ...qualityConfigs,
  ".github/ISSUE_TEMPLATE/bug.md",
  ".github/ISSUE_TEMPLATE/feature.md",
  ".github/pull_request_template.md",
  ".github/workflows/upstream.yml",
  "scripts/workflow/upstream.mjs",
  "scripts/quality/audit.mjs",
  "scripts/quality/style.mjs",
  "AGENTS.md",
  "test/workflow.test.mjs",
  ".github/workflows/ci.yml",
  ".github/workflows/release.yml",
  ".editorconfig",
  ".gitignore",
  ".gitattributes",
  "package.json",
  "package-lock.json",
  ...[
    "quality/check",
    "quality/docs-sync",
    "quality/architecture",
    "quality/results",
    "quality/text",
    "run-suite",
    "release/release",
    "workflow/host",
    "workflow/scope",
    "workflow/ready",
    "workflow/review",
    "workflow/verify",
  ].map((name) => `scripts/${name}.mjs`),
])
export const REQUIRED = new Set([
  ...automation,
  ...entrypoints,
  ...runtimeDocs,
  ...TRANSLATIONS,
  "README.md",
  "docs/CHANGELOG.md",
  "LICENSE",
  "test/opencode.test.mjs",
])

export function publicPath(path) {
  return (
    REQUIRED.has(path) ||
    /^(?:test\/[\w-]+\.test|fixtures\/[\w-]+)\.mjs$/.test(path) ||
    /^src\/(?:acp|agents\/agy|bridge|config|plugin|session|shared)\/[a-z][a-z0-9-]*\.mjs$/.test(path)
  )
}

export function git(...args) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }).trimEnd()
}

const split = (text) => text.split("\0").filter(Boolean)

// A diff alone cannot detect a previously tracked file hidden by a new ignore rule.
function checkSnapshot(entries) {
  for (const entry of split(entries)) {
    const [metadata, ...parts] = entry.split("\t")
    assert.ok(/^100(?:644|755) /.test(metadata) && publicPath(parts.join("\t")), "Outside public review scope")
  }
}

export function route(paths) {
  const roles = new Set(paths.length ? ["release"] : [])
  for (const path of paths) {
    assert.ok(publicPath(path), "Outside public review scope")
    const runtime =
      /^(?:src|test|fixtures)\//.test(path) ||
      entrypoints.includes(path) ||
      runtimeDocs.includes(path) ||
      path.startsWith("package")
    if (runtime) roles.add("runtime")
    const workflow = automation.has(path)
    if (workflow) roles.add("workflow")
    if (workflow || runtime || path === "LICENSE") roles.add("safety")
  }
  return ROLES.filter((role) => roles.has(role))
}

export function scope(mode = "worktree", base, head) {
  const current = git("rev-parse", "HEAD")
  let paths
  if (mode === "range") {
    assert.match(head, /^[a-f0-9]{40}$/, "Supply full commit IDs")
    assert.notEqual(base, head, "Empty commit range")
    if (base === "root") {
      assert.equal(git("rev-list", "--parents", "-1", head), head, "Expected an initial commit")
      assert.equal(git("rev-parse", "--is-shallow-repository"), "false", "Use a full checkout")
    } else {
      assert.match(base, /^[a-f0-9]{40}$/, "Supply full commit IDs")
      git("merge-base", "--is-ancestor", base, head)
    }
    checkSnapshot(git("ls-tree", "-rz", head))
    paths = split(
      base === "root"
        ? git("ls-tree", "-rz", "--name-only", head)
        : git("diff", "--no-renames", "--name-only", "-z", base, head, "--"),
    )
  } else {
    assert.ok(["worktree", "index"].includes(mode), "Expected worktree, index or range")
    base = current
    const index = mode === "index"
    checkSnapshot(git("ls-files", "--stage", "-z"))
    paths = split(git("diff", ...(index ? ["--cached"] : []), "--no-renames", "--name-only", "-z", current, "--"))
    if (!index) paths.push(...split(git("ls-files", "--others", "--exclude-standard", "-z")))
  }
  paths = [...new Set(paths)].sort()
  return { mode, base, head, paths, roles: route(paths.map((path) => moved.get(path) ?? path)) }
}
