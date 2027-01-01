import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import assert from "node:assert/strict"
import { git, scope } from "./scope.mjs"
import { checkDocumentation } from "../quality/docs-sync.mjs"

const [mode = "plan", base, head] = process.argv.slice(2)
const candidate = mode === "plan" ? scope() : scope(mode, base, head)
console.log(JSON.stringify(candidate, null, 2))

function run(cwd, ...args) {
  execFileSync(process.execPath, [process.env.npm_execpath, ...args], { cwd, stdio: "inherit" })
}

function checks(cwd) {
  run(cwd, "run", "check")
  run(cwd, "test")
  run(cwd, "run", "pack:check")
}

if (mode === "worktree") {
  assert.equal(git("diff", "--cached", "--name-only"), "", "Validate staged changes with ready index")
  checks(process.cwd())
} else if (mode === "index" || mode === "range") {
  const tree = mode === "index" ? git("write-tree") : git("rev-parse", `${head}^{tree}`)
  const dir = mkdtempSync(join(tmpdir(), "agyvora-ready-"))
  try {
    // Materialize the selected tree without touching the developer's index.
    const env = { ...process.env, GIT_INDEX_FILE: join(dir, ".git", "candidate-index") }
    execFileSync("git", ["init", "--quiet", dir])
    execFileSync("git", ["read-tree", tree], { env })
    execFileSync("git", ["checkout-index", "--all", `--prefix=${dir.replaceAll("\\", "/")}/`], { env })
    // The temporary checkout has an empty index. Its ignore rules must not shrink the selected tree.
    const visible = git("-C", dir, "ls-files", "--others", "--exclude-standard", "-z")
    assert.deepEqual(
      visible.split("\0").sort(),
      git("ls-tree", "-rz", "--name-only", tree).split("\0").sort(),
      "Snapshot contains files hidden by ignore rules",
    )
    const missing = checkDocumentation(candidate)
    assert.equal(missing.length, 0, missing.join("\n"))
    run(dir, "ci", "--ignore-scripts", "--no-audit", "--no-fund")
    checks(dir)
    if (mode === "index") assert.equal(git("write-tree"), tree, "Index changed during checks")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
