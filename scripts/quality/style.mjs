import assert from "node:assert/strict"
import { lstatSync, readFileSync, writeFileSync } from "node:fs"
import { pathToFileURL } from "node:url"
import { validateWorkflow as validate } from "@action-validator/core"
import { format } from "prettier"
import ts from "typescript"
import { git, publicPath } from "../workflow/scope.mjs"

export function formatted(filepath, text) {
  return format(text, { filepath, tabWidth: 2, singleQuote: false, semi: false, printWidth: 120, endOfLine: "lf" })
}

export async function validateWorkflow(path, text) {
  assert.deepEqual(validate(text).errors, [], `Invalid GitHub Actions workflow: ${path}`)
}

export function checkBodies(seen, path, source) {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest)
  function visit(node) {
    if (ts.isFunctionLike(node) && node.body && ts.isBlock(node.body)) {
      const text = node.body.getText(file)
      if (text.split("\n").length >= 17) {
        const line = file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1
        const location = `${path}:${line}`
        assert.ok(!seen.has(text), `Duplicate function body: ${location} and ${seen.get(text)}`)
        seen.set(text, location)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const write = process.argv[2] === "--write"
  const bodies = new Map()
  const paths = git("ls-files", "--cached", "--others", "--exclude-standard", "-z").split("\0")
  for (const path of new Set(paths.filter(publicPath))) {
    if (!/\.(?:mjs|tsx|yml)$/.test(path)) continue
    assert.ok(lstatSync(path).isFile(), path)
    const source = readFileSync(path, "utf8")
    if (path.endsWith(".yml")) {
      await validateWorkflow(path, source)
      continue
    }
    const result = await formatted(path, source)
    if (!write && !/^(?:test|fixtures)\//.test(path)) checkBodies(bodies, path, result)
    if (source === result) continue
    if (write) writeFileSync(path, result)
    else {
      console.error(`Run npm run format: ${path}`)
      process.exitCode = 1
    }
  }
}
