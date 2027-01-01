import { relative } from "node:path"

const registration = "Packaged plugin registers its external provider with native OpenCode"
const macOnly = new Set([
  "macOS terminal renders Markdown and native context and cache without quota polling",
  "macOS terminal uses the native palette and /variants for Orchestrator",
  "image preview opens in the native terminal viewer and stays out of subsequent model requests",
])

export function allowedSkip(file, name, platform) {
  if (file !== "test/opencode.test.mjs") return false
  if (macOnly.has(name)) return platform !== "darwin"
  return (
    (platform === "win32" || platform === "linux") &&
    name === "interrupting an ACP write withdraws its native permission without changing the target"
  )
}

// Node may emit a passing file event when a name filter selects zero tests.
export default async function* results(events) {
  let registered = false
  for await (const { type, data } of events) {
    if (type !== "test:pass" && type !== "test:fail") continue
    const file = data.file && relative(process.cwd(), data.file).replaceAll("\\", "/")
    const name = data.name.replaceAll("\\", "/").replace(/^\.\//, "")
    if (type === "test:pass" && file && (name === file || name === data.file.replaceAll("\\", "/"))) {
      process.exitCode = 1
      yield `No tests selected in ${file}.\n`
    }
    if (data.todo || (data.skip && !allowedSkip(file, data.name, process.platform))) {
      process.exitCode = 1
      yield `Unexpected skip or TODO: ${file}: ${data.name}\n`
    }
    if (
      type === "test:pass" &&
      !data.skip &&
      !data.todo &&
      file === "test/opencode.test.mjs" &&
      data.name === registration
    )
      registered = true
  }
  if (process.env.AGYVORA_PACKAGE_ROOT && !registered) {
    process.exitCode = 1
    yield "Required native package registration test did not pass.\n"
  }
}
