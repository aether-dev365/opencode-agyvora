import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import { pathToFileURL } from "node:url"
import { git, publicPath, scope, TRANSLATIONS } from "../workflow/scope.mjs"

const guides = ["README.md", ...TRANSLATIONS]
const rules = [
  [["README.md"], TRANSLATIONS],
  [["src/config/options.mjs"], ["docs/configuration.md", ...guides]],
  [["src/config/compatibility.mjs", "docs/configuration.md", "src/plugin/tui.mjs", "src/shared/messages.mjs"], guides],
  [
    [
      "src/bridge/",
      "src/plugin/fs-bridge.mjs",
      "src/plugin/fs-write.mjs",
      "src/agents/agy/cli.mjs",
      "opencode-hook.mjs",
    ],
    ["docs/SECURITY.md"],
  ],
  [
    [
      "server.mjs",
      "tui.tsx",
      "host-profile.mjs",
      "src/plugin/native.mjs",
      "src/plugin/runtime.mjs",
      "src/session/",
      "src/acp/",
    ],
    ["docs/architecture.md"],
  ],
  [
    [
      "scripts/quality/",
      "scripts/run-suite.mjs",
      "scripts/workflow/ready.mjs",
      "scripts/workflow/host.mjs",
      ".github/workflows/ci.yml",
      ".github/workflows/upstream.yml",
      "scripts/workflow/upstream.mjs",
    ],
    ["docs/CONTRIBUTING.md"],
  ],
  [
    ["scripts/workflow/review.mjs", "scripts/workflow/scope.mjs", "scripts/workflow/verify.mjs"],
    ["docs/CONTRIBUTING.md"],
  ],
  [["docs/SECURITY.md"], guides],
  [["scripts/release/", ".github/workflows/release.yml"], ["docs/CONTRIBUTING.md"]],
  [["src/", "server.mjs", "tui.tsx", "host-profile.mjs", "opencode-hook.mjs"], ["docs/CHANGELOG.md"]],
]

const matches = (pattern, file) => (pattern.endsWith("/") ? file.startsWith(pattern) : file === pattern)

export function documentationGaps(paths, files) {
  const changed = new Set(paths)
  const gaps = []
  for (const [sources, targets] of rules) {
    for (const source of sources) {
      assert.ok(
        [...files].some((file) => matches(source, file)),
        `Stale documentation rule: ${source}`,
      )
    }
    for (const target of targets) assert.ok(files.has(target), `Missing documentation: ${target}`)
    const triggers = paths.filter((path) => sources.some((source) => matches(source, path)))
    const missing = targets.filter((target) => !changed.has(target))
    if (triggers.length && missing.length) gaps.push(`${triggers.join(", ")} → update ${missing.join(", ")}`)
  }
  return gaps
}

function snapshot(mode, head) {
  if (mode === "range") return git("ls-tree", "-rz", "--name-only", head).split("\0")
  if (mode === "index") return git("ls-files", "--cached", "-z").split("\0")
  return git("ls-files", "--cached", "--others", "--exclude-standard", "-z").split("\0").filter(existsSync)
}

export function checkDocumentation(candidate) {
  const files = new Set(snapshot(candidate.mode, candidate.head).filter(publicPath))
  return documentationGaps(candidate.paths, files)
}

function main([mode = "worktree", base, head, ...extra]) {
  assert.ok(
    !extra.length &&
      (mode === "range" ? base && head : ["worktree", "index", "all"].includes(mode) && base === undefined),
    "Expected worktree, index, range BASE HEAD or all",
  )
  // Isolated ready checkouts have no HEAD. Their original range is checked before materialization.
  const unborn = mode === "worktree" && spawnSync("git", ["rev-parse", "--verify", "--quiet", "HEAD"]).status === 1
  const candidate = mode === "all" || unborn ? { mode: "all", paths: [] } : scope(mode, base, head)
  const gaps = checkDocumentation(candidate)
  for (const gap of gaps) console.error(`Documentation missing: ${gap}`)
  console.log(`Documentation: ${rules.length} rules, ${candidate.paths.length} changed paths, ${gaps.length} gaps.`)
  return gaps.length ? 1 : 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = main(process.argv.slice(2))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 2
  }
}
