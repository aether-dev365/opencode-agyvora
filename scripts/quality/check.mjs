import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, readFileSync, lstatSync } from "node:fs"
import { posix } from "node:path"
import { pathToFileURL } from "node:url"
import manifest from "../../package.json" with { type: "json" }
import { policy } from "../../src/config/compatibility.mjs"
import { TIMING_RULES } from "../../src/config/options.mjs"
import { messages } from "../../src/shared/messages.mjs"
import { runtimeFiles } from "./architecture.mjs"
import { checkText } from "./text.mjs"
import { ROLES as roles, COMMANDS, REQUIRED, TRANSLATIONS, publicPath } from "../workflow/scope.mjs"

export { checkText }

const read = (path) => readFileSync(path, "utf8")

export function checkContents(paths) {
  const expected = ["LICENSE", "README.md", ...TRANSLATIONS, "docs/SECURITY.md", "package.json", ...runtimeFiles()]
  assert.deepEqual([...paths].sort(), expected.sort(), "Unexpected package contents")
}

export function checkDocs(text) {
  assert.match(text, /```mermaid\nflowchart [^\n]+\n[\s\S]*?```/, "Include the architecture diagram")
  for (const { name, minimum, target } of Object.values(policy)) {
    assert.ok(text.includes(`| ${name} | ${minimum} | ${target} |`), `Update ${name} in the compatibility table`)
  }
  for (const key of [
    "locale",
    "agents",
    "confirmProject",
    "append",
    "compactHost",
    "compactHostScope",
    "childIdleMs",
    "defaultCustomizations",
    "AGYVORA_PATH",
    "AGYVORA_NODE",
    "AGYVORA_SHA256",
  ]) {
    assert.ok(text.includes(`\`${key}\``), `Document ${key}`)
  }
  for (const key of Object.keys(manifest.scripts)) {
    const command = key === "test" ? "npm test" : `npm run ${key}`
    assert.ok(text.includes(`\`${command}\``), `Document ${command}`)
  }
  for (const [, key] of text.matchAll(/npm run ([\w:-]+)/g))
    assert.ok(Object.hasOwn(manifest.scripts, key), `Unknown command: ${key}`)
  assert.ok(text.includes(manifest.name) && /\[MIT License\]\((?:\.\.\/\.\.\/)?LICENSE\)/.test(text))
  assert.ok(text.includes(manifest.engines.node.slice(2)), "Update Node requirement")
  const config = read("docs/configuration.md")
  for (const [key, values] of Object.entries(TIMING_RULES)) {
    assert.ok(config.includes(`| \`${key}\` | ${values.join(" | ")} |`), `Sync ${key} with the configuration guide`)
  }
}

export function checkMessages(table, used) {
  if (used) assert.deepEqual(Object.keys(table).sort(), [...used].sort(), "Check missing or unused message keys")
  const slots = (value) => (value.match(/\{\d+\}/g) ?? []).sort()
  for (const [key, pair] of Object.entries(table)) {
    assert.ok(pair.length === 2 && pair.every((text) => typeof text === "string" && text.trim()), key)
    assert.deepEqual(slots(pair[0]), slots(pair[1]), `Placeholder mismatch: ${key}`)
  }
}

export function checkRole(text) {
  // No tools: the caller supplies a sanitized diff directly in the request.
  assert.match(
    text,
    /^---\ndescription: [\w ,.-]+\nmode: subagent\n(?:model: [\w.-]+\/[\w.-]+\n)?permissions:\n  - action: "\*"\n    resource: "\*"\n    effect: deny\n---\n/,
  )
}

function check() {
  const paths = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], {
    encoding: "utf8",
  })
    .split("\0")
    .filter((path) => path && existsSync(path))
  const runtime = new Set(runtimeFiles())
  const used = new Set()
  for (const file of [...REQUIRED, ...runtime]) assert.ok(paths.includes(file), `Missing: ${file}`)
  assert.equal(
    execFileSync("git", ["ls-files", "--cached", "--ignored", "--exclude-per-directory=.gitignore"], {
      encoding: "utf8",
    }),
    "",
    "Tracked paths must be visible to Git",
  )
  for (const file of paths) {
    assert.ok(publicPath(file), `Unexpected path: ${file}`)
    assert.ok(lstatSync(file).isFile(), `Expected a regular file: ${file}`)
    const text = read(file)
    checkText(file, text)
    if (runtime.has(file)) {
      for (const [, key] of text.matchAll(/\bmsg\("(\w+)"/g)) used.add(key)
    }
    if (file.endsWith(".mjs")) execFileSync(process.execPath, ["--check", file])
    if (file.endsWith(".md")) {
      for (const [, url] of text.matchAll(/\]\(([^)\s#]+)/g)) {
        if (!url.startsWith("https://"))
          assert.ok(paths.includes(posix.join(posix.dirname(file), url)), `Broken link: ${file} → ${url}`)
      }
    }
  }
  assert.equal(manifest.name, "opencode-agyvora")
  assert.notEqual(manifest.private, true)
  assert.deepEqual(manifest.publishConfig, { access: "public", registry: "https://registry.npmjs.org/" })
  assert.equal(manifest.license, "MIT")
  assert.match(read("LICENSE"), /^MIT License\n/)
  const lock = JSON.parse(read("package-lock.json"))
  assert.equal(lock.name, manifest.name)
  assert.equal(lock.packages[""].name, manifest.name)
  assert.deepEqual(lock.packages[""].devDependencies, manifest.devDependencies)
  assert.deepEqual(lock.packages[""].peerDependenciesMeta, manifest.peerDependenciesMeta)
  assert.deepEqual([...manifest.files].sort(), ["docs/SECURITY.md", ...TRANSLATIONS, ...runtimeFiles()].sort())
  assert.ok(read("docs/CHANGELOG.md").includes(`## ${manifest.version}\n`), "Missing release notes")
  const guide = read("docs/CONTRIBUTING.md")
  for (const role of roles) assert.ok(guide.includes(`\`agy-${role}\``), `Missing review role: ${role}`)
  for (const command of COMMANDS) {
    const key = command === "docs" ? "docs:check" : command
    assert.ok(manifest.scripts[key] && guide.includes(`npm run ${key}`), `Missing command: ${key}`)
  }
  for (const file of ["README.md", ...TRANSLATIONS]) checkDocs(read(file))
  checkMessages(messages, used)
  console.log(
    `Checked ${paths.length} public files, ${roles.length} review roles, ${Object.keys(messages).length} message pairs.`,
  )
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) check()
