// Maintainer tooling only. Never shipped, imported at startup or run by package lifecycle hooks.
import { pathToFileURL } from "node:url"
import { policy } from "../../src/config/compatibility.mjs"

const repositories = {
  opencode: "anomalyco/opencode",
  agy: "google-antigravity/antigravity-cli",
}

function compare(target, latest) {
  const a = target.split(".").map(Number)
  const b = latest.split(".").map(Number)
  if (b[0] > a[0]) return "major"
  const difference = b.map((number, i) => number - a[i]).find(Boolean)
  if (!difference) return "current"
  return difference > 0 ? "update" : "ahead"
}

async function latestRelease(request, repo) {
  const response = await request(`https://api.github.com/repos/${repo}/releases/latest`, {
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  })
  if (!response.ok) return
  const { tag_name: tag, draft, prerelease } = await response.json()
  if (draft !== false || prerelease !== false || typeof tag !== "string") return
  return /^v?([1-9]\d{0,8}\.(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8}))$/.exec(tag)?.[1]
}

export function checkUpdates(request = fetch, targets = policy) {
  return Promise.all(
    Object.entries(repositories).map(async ([component, repo]) => {
      const { target } = targets[component]
      const latest = await latestRelease(request, repo).catch(() => undefined)
      return {
        component,
        target,
        latest: latest ?? null,
        status: latest ? compare(target, latest) : "unavailable",
        releases: `https://github.com/${repo}/releases/latest`,
      }
    }),
  )
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const rows = await checkUpdates()
  console.log(JSON.stringify(rows, null, 2))
  if (rows.some((row) => row.status === "unavailable")) process.exitCode = 1
  else if (rows.some((row) => row.status !== "current")) process.exitCode = 2
}
