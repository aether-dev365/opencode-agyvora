import { readFileSync, readdirSync } from "node:fs"
import { posix } from "node:path"
import assert from "node:assert/strict"
import manifest from "../../package.json" with { type: "json" }

const allowed = {
  shared: [],
  config: ["shared"],
  acp: ["config", "shared"],
  agents: ["acp", "config", "shared"],
  bridge: ["acp", "shared"],
  session: ["acp", "agents", "bridge", "config", "shared"],
  plugin: ["agents", "bridge", "config", "session", "shared", "acp"],
}

export function checkGraph(graph) {
  const done = new Set(),
    stack = new Set()
  function visit(file) {
    assert.ok(!stack.has(file), `Import cycle: ${[...stack, file].join(" → ")}`)
    if (done.has(file)) return
    stack.add(file)
    const layer = file.split("/")[1]
    for (const target of graph.get(file)) {
      assert.ok(graph.has(target), `Missing or case-mismatched import: ${file} → ${target}`)
      const next = target.split("/")[1]
      if (layer && layer !== next && target !== "host-profile.mjs") {
        assert.ok(allowed[layer]?.includes(next), `Invalid dependency: ${file} → ${target}`)
      }
      visit(target)
    }
    stack.delete(file)
    done.add(file)
  }
  for (const file of graph.keys()) visit(file)
}

export function runtimeFiles() {
  const names = new Set(
    readdirSync("src", { recursive: true })
      .filter((f) => f.endsWith(".mjs"))
      .map((f) => `src/${f.replaceAll("\\", "/")}`),
  )
  const files = new Set(["opencode-hook.mjs", ...Object.values(manifest.exports).map((s) => s.slice(2))])
  const graph = new Map()
  for (const file of files) {
    assert.match(file, /^(?:src\/[a-z-]+\/(?:agy\/)?)?[a-z][a-z0-9-]*\.(mjs|tsx)$/)
    if (file.startsWith("src/")) assert.ok(names.has(file), `Missing or case-mismatched module: ${file}`)
    const text = readFileSync(file, "utf8")
    assert.doesNotMatch(text, /^export\s+\*/m, `Avoid wildcard exports: ${file}`)
    const edges = []
    for (const [, name] of text.matchAll(
      /(?:from\s+|import\s*\(?|new URL\()\s*["'](\.{1,2}\/[\w./-]+\.(?:mjs|tsx))["']/g,
    )) {
      const dep = posix.join(posix.dirname(file), name)
      files.add(dep)
      edges.push(dep)
    }
    graph.set(file, edges)
  }
  checkGraph(graph)
  for (const name of names) assert.ok(files.has(name), `Unreachable runtime file: ${name}`)
  return [...files].sort()
}
