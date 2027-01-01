import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, isAbsolute, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { checkContents } from "../quality/check.mjs"
import manifest from "../../package.json" with { type: "json" }

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex")
const archive = `${manifest.name}-${manifest.version}.tgz`
const tag = `v${manifest.version}`
const output = resolve("dist")

export function verifyHost(root, path, required) {
  const cli = path
    .split(delimiter)
    .filter(isAbsolute)
    .some((dir) => existsSync(join(dir, process.platform === "win32" ? "opencode.exe" : "opencode")))
  if (!cli) {
    assert.ok(!required, "Missing required OpenCode CLI")
    console.warn("OpenCode CLI unavailable; skipped native package registration.")
    return
  }
  execFileSync(
    process.execPath,
    ["scripts/run-suite.mjs", "--test-name-pattern=^Packaged plugin", "test/opencode.test.mjs"],
    {
      env: { ...process.env, AGYVORA_PACKAGE_ROOT: root, AGYVORA_REQUIRE_HOST: "1" },
      stdio: "inherit",
      timeout: 60_000,
    },
  )
}

export function verifyRelease(input, bytes) {
  assert.equal(input.tag, tag, "Tag must match the package version")
  assert.match(input.head, /^[0-9a-f]{40}$/)
  assert.equal(input.approved, input.head, "Independent approval required for this exact commit")
  assert.equal(sha256(bytes), input.digest, "The candidate archive changed")
}

async function pack() {
  assert.notEqual(manifest.private, true)
  assert.equal(manifest.publishConfig.registry, "https://registry.npmjs.org/")
  mkdirSync(output, { recursive: true })
  const work = mkdtempSync(join(tmpdir(), "agyvora-package-"))
  try {
    const [row] = JSON.parse(
      execFileSync(
        process.execPath,
        [process.env.npm_execpath, "pack", "--offline", "--json", "--ignore-scripts", "--pack-destination", work],
        { encoding: "utf8" },
      ),
    )
    assert.equal(row.filename, archive)
    checkContents(row.files.map((file) => file.path))
    const file = join(work, archive)
    const listing = execFileSync("tar", ["-tzf", file], { encoding: "utf8" }).trimEnd().split(/\r?\n/)
    checkContents(
      listing.map((path) => {
        assert.ok(path.startsWith("package/"))
        return path.slice(8)
      }),
    )
    execFileSync("tar", ["-xzf", file, "-C", work])
    const root = join(work, "package")
    for (const { path } of row.files) {
      assert.ok(readFileSync(join(root, path)).equals(readFileSync(path)), `Changed in package: ${path}`)
    }
    const { default: server } = await import(pathToFileURL(join(root, manifest.exports["."])))
    assert.equal(typeof server.setup, "function")
    const { initializeParams } = await import(pathToFileURL(join(root, "src/agents/agy/cli.mjs")))
    assert.equal(initializeParams(false).clientInfo.name, manifest.name)
    verifyHost(root, process.env.PATH, process.env.AGYVORA_REQUIRE_HOST === "1" || process.env.AGY_REQUIRE_HOST === "1")
    const bytes = readFileSync(file)
    const digest = sha256(bytes)
    writeFileSync(join(output, archive), bytes)
    writeFileSync(join(output, `${archive}.sha256`), `${digest}  ${archive}\n`)
    console.log(`Verified ${listing.length} entries in ${archive}. SHA-256: ${digest}`)
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === "pack") await pack()
  else if (process.argv[2] === "verify") {
    const { GITHUB_REF, GITHUB_SHA, REVIEWED_SHA, CANDIDATE_SHA256 } = process.env
    assert.equal(GITHUB_REF, `refs/tags/${tag}`)
    assert.equal(execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(), GITHUB_SHA)
    verifyRelease(
      { tag, head: GITHUB_SHA, approved: REVIEWED_SHA, digest: CANDIDATE_SHA256 },
      readFileSync(join(output, archive)),
    )
    assert.equal(readFileSync(join(output, `${archive}.sha256`), "utf8"), `${CANDIDATE_SHA256}  ${archive}\n`)
  } else throw Error("Expected pack or verify.")
}
