import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { pathToFileURL } from "node:url"

export function checkAudit(report) {
  assert.equal(report.auditReportVersion, 2)
  assert.ok(
    report.vulnerabilities && typeof report.vulnerabilities === "object" && !Array.isArray(report.vulnerabilities),
  )
  const affected = Object.keys(report.vulnerabilities)
  assert.equal(affected.length, 0, `Review dependency advisories: ${affected.join(", ")}`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = spawnSync(process.execPath, [process.env.npm_execpath, "audit", "--include=dev", "--json"], {
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
  })
  if (result.error) throw result.error
  assert.ok([0, 1].includes(result.status), "npm audit failed")
  const report = JSON.parse(result.stdout)
  console.log(report.metadata?.vulnerabilities)
  checkAudit(report)
}
