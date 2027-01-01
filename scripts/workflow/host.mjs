// CI only. Fetch the exact host archive in the ephemeral runner directory.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { appendFileSync, chmodSync, mkdtempSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { policy } from "../../src/config/compatibility.mjs"

const archives = {
  "darwin-arm64": ["darwin-arm64.zip", "241b846a3008c6b5ca091f50d9cedcfcebd21b298d51e9b83c451bb2821a055c"],
  "linux-x64": ["linux-x64.tar.gz", "da3079ad0a80fa2c4c751ac5a14e1d6f7877f2529cbc417a039fe563e7171c60"],
  "win32-x64": ["windows-x64.zip", "f4c6984bf4c2a1992ddaba521ffb6d2010928257b625a73c503f7f793c0dd7fa"],
}
assert.equal(process.env.GITHUB_ACTIONS, "true")
const [name, digest] = archives[`${process.platform}-${process.arch}`]
const dir = mkdtempSync(join(process.env.RUNNER_TEMP, "agyvora-host-"))
const file = join(dir, name)
const url = `https://github.com/anomalyco/opencode/releases/download/v${policy.opencode.target}/opencode-${name}`
const response = await fetch(url, { signal: AbortSignal.timeout(180_000) })
assert.ok(response.ok, `Host download: ${response.status}`)
const bytes = Buffer.from(await response.arrayBuffer())
assert.equal(createHash("sha256").update(bytes).digest("hex"), digest)
writeFileSync(file, bytes, { flag: "wx" })
execFileSync("tar", ["-xf", file, "-C", dir])
if (process.platform !== "win32") chmodSync(join(dir, "opencode"), 0o755)
appendFileSync(process.env.GITHUB_PATH, `${dir}\n`)
