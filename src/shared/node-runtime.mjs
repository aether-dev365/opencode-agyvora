import { msg } from "./messages.mjs"
import { accessSync, constants, statSync } from "node:fs"
import { isAbsolute, join } from "node:path"
import { isLocal } from "./platform.mjs"

// A failed spawn can return a ChildProcess with no pipes, then emit
// 'error' on the next tick. Leave a listener even when setup cannot proceed.
export function requirePipes(child) {
  if (child.stdin && child.stdout) return
  child.on("error", () => {})
  child.stdin?.destroy()
  child.stdout?.destroy()
  if (child.pid) child.kill()
  throw new Error(msg("pipes"))
}

// OpenCode embeds Bun: process.execPath there would start another OpenCode.
// Never search PATH supplied by a workspace for a helper executable.
export function nodeCommand() {
  if (!process.versions.bun && process.release.name === "node" && isAbsolute(process.execPath)) {
    return process.execPath
  }
  const configured = process.env.AGYVORA_NODE || process.env.OPENCODE_AGY_NODE
  const defaults =
    process.platform === "win32"
      ? [join(process.env.ProgramFiles ?? "C:\\Program Files", "nodejs", "node.exe")]
      : ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"]
  for (const path of configured ? [configured] : defaults) {
    if (!isLocal(path) || (process.platform === "win32" && !/\.exe$/i.test(path))) continue
    try {
      accessSync(path, constants.X_OK)
      if (statSync(path).isFile()) return path
    } catch {}
  }
  throw new Error(msg("node"))
}
