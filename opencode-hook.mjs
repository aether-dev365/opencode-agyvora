// Optional AGY PreToolUse handler. Returning {} preserves AGY's own checks.
import { readFileSync, realpathSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { extname, join, sep } from "node:path"

const routes = new Map([
  ["read_file", "read"],
  ["write_file", "write"],
  ["edit_file", "edit"],
  ["run_command", "shell"],
  ["ask_question", "question"],
  ["search_web", "websearch"],
  ["invoke_subagent", "subagent"],
  ["define_subagent", "list_helpers"],
  ["manage_subagents", "subagent"],
  ["run_workflow", "subagent"],
  ["swarm", "subagent"],
  ["send_message", "subagent"],
  ["manage_task", "list_tools"],
  ["schedule", "list_tools"],
])

function internalRead(path, conversationId) {
  if (typeof path !== "string") return false
  const home = homedir()
  const file = (path.startsWith("~/") || path.startsWith("~" + sep) ? home + path.slice(1) : path).replaceAll("/", sep)
  // Only HOME may be an alias. Keep the requested suffix literal so that
  // traversal and symlinks below HOME cannot redirect an allowed read.
  const base = ".gemini/antigravity-cli/"
  const realRoot = join(realpathSync(home), base)
  const root = [join(home, base), realRoot].find((prefix) => file.startsWith(prefix))
  if (!root) return false
  const local = file.slice(root.length).split(sep).join("/")
  const schema = /^mcp\/opencode_host\/[\w.-]{1,64}\.json$/.test(local)
  const doc = local.startsWith("builtin/") && extname(local) === ".md" && !local.split("/").includes("..")
  const output = /^brain\/([\w-]{1,128})\/\.system_generated\/steps\/\d+\/output\.txt$/.exec(local)
  if (!schema && !doc && !(output && output[1] === conversationId)) return false
  return realpathSync(file) === realRoot + local.replaceAll("/", sep) && statSync(file).isFile()
}

function decide({ conversationId, toolCall }) {
  const { name, args } = toolCall
  if (typeof name !== "string") throw Error()
  const target = routes.get(name)
  if (!target || (name === "read_file" && internalRead(args?.Path, conversationId))) return {}
  return {
    decision: "deny",
    reason: `Use call_mcp_tool on opencode_host instead (ToolName: ${target}). Use list_tools for available schemas. Respect host permissions.`,
  }
}

let result = {}
if ((process.env.AGYVORA_BRIDGE ?? process.env.OPENCODE_AGY_BRIDGE) === "1") {
  try {
    result = decide(JSON.parse(readFileSync(0, "utf8")))
  } catch {
    result = { decision: "deny", reason: "Cannot validate the tool request. Use opencode_host." }
  }
}
console.log(JSON.stringify(result))
