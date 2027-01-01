import test from "node:test"
import assert from "node:assert/strict"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { createHash } from "node:crypto"
import { execFileSync, spawnSync } from "node:child_process"
import manifest from "../package.json" with { type: "json" }

test("the public npm release uses the reviewed artifact without install hooks or automatic peer installs", () => {
  assert.notEqual(manifest.private, true)
  assert.deepEqual(manifest.publishConfig, { access: "public", registry: "https://registry.npmjs.org/" })
  for (const peer of Object.keys(manifest.peerDependencies))
    assert.equal(manifest.peerDependenciesMeta[peer].optional, true)
  for (const hook of ["preinstall", "install", "postinstall", "prepare", "prepublishOnly"])
    assert.ok(!manifest.scripts[hook])
  assert.ok(!manifest.files.some((path) => path.startsWith("scripts/")))
})

test("maintainer checks compare both stable upstream tags without sending local state", async () => {
  const { checkUpdates } = await import("../scripts/workflow/upstream.mjs")
  const calls = []
  const targets = { opencode: { target: "2.9.9" }, agy: { target: "1.9.0" } }
  const rows = await checkUpdates(async (url, options) => {
    calls.push(url)
    assert.equal(options.redirect, "error")
    assert.equal(options.body, undefined)
    assert.equal(options.headers, undefined)
    return Response.json({ tag_name: url.includes("anomalyco") ? "v2.10.0" : "1.9.0", draft: false, prerelease: false })
  }, targets)
  assert.deepEqual(calls, [
    "https://api.github.com/repos/anomalyco/opencode/releases/latest",
    "https://api.github.com/repos/google-antigravity/antigravity-cli/releases/latest",
  ])
  assert.deepEqual(
    rows.map((row) => row.status),
    ["update", "current"],
  )
  const mismatch = await checkUpdates(
    async () => Response.json({ tag_name: "2.0.0", draft: false, prerelease: false }),
    targets,
  )
  assert.deepEqual(
    mismatch.map((row) => row.status),
    ["ahead", "major"],
  )
})

test("upstream checks distinguish invalid or unavailable data from a current version", async () => {
  const { checkUpdates } = await import("../scripts/workflow/upstream.mjs")
  const stable = { tag_name: "v2.7.0", draft: false, prerelease: false }
  for (const data of [
    { ...stable, prerelease: true },
    { ...stable, draft: true },
    { ...stable, tag_name: "2.7.1-rc.0" },
    {},
    null,
  ]) {
    const rows = await checkUpdates(async (url) =>
      url.includes("anomalyco") ? Response.json(data) : new Response("", { status: 403 }),
    )
    assert.deepEqual(
      rows.map((row) => row.status),
      ["unavailable", "unavailable"],
    )
  }
  const rows = await checkUpdates(async () => {
    throw Error("PRIVATE")
  })
  assert.equal(rows[0].status, "unavailable")
  assert.doesNotMatch(JSON.stringify(rows), /PRIVATE/)
})

test("duplicate long function bodies across runtime files require extraction", async () => {
  const { checkBodies } = await import("../scripts/quality/style.mjs")
  const seen = new Map()
  const body = Array.from({ length: 16 }, (_, i) => `  consume(${i})`).join("\n")
  checkBodies(seen, "first.mjs", `function first() {\n${body}\n}`)
  assert.throws(() => checkBodies(seen, "other.mjs", `function other() {\n${body}\n}`), /Duplicate/)
  checkBodies(seen, "different.mjs", `function other() {\n${body}\n  finish()\n}`)
})

test("audit rejects every advisory including former exceptions and malformed responses", async () => {
  const { checkAudit } = await import("../scripts/quality/audit.mjs")
  const report = (name, severity) => ({ auditReportVersion: 2, vulnerabilities: { [name]: { severity } } })
  checkAudit({ auditReportVersion: 2, vulnerabilities: {} })
  assert.throws(() => checkAudit(report("tar", "high")))
  assert.throws(() => checkAudit(report("parse5", "moderate")))
  assert.throws(() => checkAudit(report("glob", "low")))
  assert.throws(() => checkAudit(report("tar", "critical")))
  assert.throws(() => checkAudit(report("unexpected", "high")))
  assert.throws(() => checkAudit({ error: "offline" }))
})

test("formatting fixes uneven indentation and is idempotent", async () => {
  const { formatted } = await import("../scripts/quality/style.mjs")
  const fixed = await formatted("demo.mjs", "if (ok) {\n     show('example');\n}\n")
  assert.equal(fixed, 'if (ok) {\n  show("example")\n}\n')
  assert.equal(await formatted("demo.mjs", fixed), fixed)
})

test("workflow validation rejects unknown job fields", async () => {
  const { validateWorkflow } = await import("../scripts/quality/style.mjs")
  const yaml = "on: push\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n"
  await validateWorkflow("ci.yml", yaml)
  await assert.rejects(validateWorkflow("ci.yml", yaml.replace("runs-on", "runs-onn")))
})

function repository(t) {
  const cwd = mkdtempSync(join(tmpdir(), "agy-scope-"))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const git = (...args) =>
    execFileSync(
      "git",
      ["-c", "user.name=Fixture", "-c", "user.email=test@example.org", "-c", "core.autocrlf=false", ...args],
      { cwd, encoding: "utf8" },
    ).trimEnd()
  const commit = () => {
    git("commit", "--quiet", "--allow-empty", "-m", "Fixture")
    return git("rev-parse", "HEAD")
  }
  git("init", "--quiet", "-b", "main")
  writeFileSync(join(cwd, "README.md"), "Initial\n")
  git("add", "README.md")
  const base = commit()
  const run = (script, args, env = {}) =>
    spawnSync(process.execPath, [resolve(`scripts/workflow/${script}.mjs`), ...args], {
      cwd,
      env: { ...process.env, ...env },
      encoding: "utf8",
    })
  return { cwd, git, commit, base, run }
}

test("a release requires a matching tag, approved commit and sealed archive", async () => {
  const { verifyRelease } = await import("../scripts/release/release.mjs")
  const bytes = Buffer.from("candidate")
  const input = {
    tag: "v1.0.0",
    head: "a".repeat(40),
    approved: "a".repeat(40),
    digest: createHash("sha256").update(bytes).digest("hex"),
  }
  verifyRelease(input, bytes)
  for (const patch of [
    { tag: "latest" },
    { head: "b".repeat(40) },
    { approved: "" },
    { approved: "a", head: "a" },
    { digest: "f".repeat(64) },
  ]) {
    assert.throws(() => verifyRelease({ ...input, ...patch }, bytes))
  }
  assert.throws(() => verifyRelease(input, Buffer.from("replacement")))
})

test("package validation catches an extra file or missing subprocess entrypoint", async () => {
  const { checkContents } = await import("../scripts/quality/check.mjs")
  const files = [...manifest.files, "README.md", "LICENSE", "package.json"]
  checkContents(files)
  assert.throws(() => checkContents(files.filter((f) => f !== "docs/SECURITY.md")))
  for (const locale of ["zh-CN", "ja", "es", "fr", "de"]) {
    assert.throws(() => checkContents(files.filter((f) => f !== `docs/i18n/README.${locale}.md`)))
  }
  for (const path of [".env", "private.mjs", "test/example.test.mjs", "docs/notes.md"]) {
    assert.throws(() => checkContents([...files, path]))
  }
  assert.throws(() => checkContents(files.filter((f) => f !== "src/bridge/bridge-mcp.mjs")))
})

test("a package smoke test requires native OpenCode registration when CI requires a host", async () => {
  const { verifyHost } = await import("../scripts/release/release.mjs")
  assert.throws(() => verifyHost("missing", "", true), /OpenCode/)
})

test("the test launcher refuses a nested Node test context", () => {
  const result = spawnSync(
    process.execPath,
    ["scripts/run-suite.mjs", "--test-name-pattern=^nothing$", "test/forms.test.mjs"],
    { env: { NODE_TEST_CONTEXT: "child-v8" }, encoding: "utf8" },
  )
  assert.equal(result.status, 1)
  assert.match(result.stderr, /outside the Node test runner/)
})

function strictSuite(t, body, ...args) {
  const cwd = mkdtempSync(join(tmpdir(), "agy-strict-"))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  mkdirSync(join(cwd, "test"))
  const path = "test/opencode.test.mjs"
  writeFileSync(join(cwd, path), `import test from "node:test"\n${body}\n`)
  const env = { ...process.env, AGY_REQUIRE_HOST: "1" }
  delete env.NODE_TEST_CONTEXT
  if (args.length) env.AGY_PACKAGE_ROOT = cwd
  return spawnSync(process.execPath, [resolve("scripts/run-suite.mjs"), ...args, path], { cwd, env, encoding: "utf8" })
}

test("the launcher passes a canonical temporary home to host processes", (t) => {
  const root = mkdtempSync(join(tmpdir(), "agy-case-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dir = join(root, "RunnerTemp")
  mkdirSync(dir)
  const alias = join(root, "RUNNERTEMP")
  const temp = process.platform === "win32" && existsSync(alias) ? alias : dir
  const env = { ...process.env, TEMP: temp, TMP: temp, TMPDIR: temp }
  delete env.NODE_TEST_CONTEXT
  delete env.AGYVORA_PACKAGE_ROOT
  const path = join(root, "home.test.mjs")
  writeFileSync(
    path,
    `import test from "node:test"
import assert from "node:assert/strict"
import {realpathSync} from "node:fs"
test("canonical home",()=>{
  assert.equal(process.env.HOME,realpathSync.native(process.env.HOME))
  assert.equal(process.env.USERPROFILE, process.env.HOME)
  if(process.platform==="win32") assert.equal(process.env.TEMP, process.env.HOME)
})`,
  )
  const result = spawnSync(process.execPath, [resolve("scripts/run-suite.mjs"), path], {
    cwd: root,
    env,
    encoding: "utf8",
  })
  assert.equal(result.status, 0, result.stdout)
})

test("strict runs fail on an unexpected skip or TODO even when other tests pass", (t) => {
  for (const method of ["skip", "todo"]) {
    const result = strictSuite(t, `test("works", () => {})\ntest.${method}("missing coverage", () => {})`)
    assert.equal(result.status, 1, result.stdout)
    assert.match(result.stderr, /missing coverage/)
  }
})

test("strict runs reject an empty test file", (t) => {
  const result = strictSuite(t, "")
  assert.equal(result.status, 1, result.stdout)
  assert.match(result.stderr, /no tests/i)
})

test("platform exceptions apply only to named native tests on the appropriate hosts", async () => {
  const { allowedSkip } = await import("../scripts/quality/results.mjs")
  const file = "test/opencode.test.mjs"
  const terminal = "macOS terminal uses the native palette and /variants for Orchestrator"
  const write = "interrupting an ACP write withdraws its native permission without changing the target"
  assert.ok(allowedSkip(file, terminal, "linux"))
  assert.ok(allowedSkip(file, terminal, "win32"))
  assert.ok(allowedSkip(file, write, "win32"))
  assert.ok(!allowedSkip(file, terminal, "darwin"))
  assert.ok(allowedSkip(file, write, "linux"))
  assert.ok(!allowedSkip(file, write, "darwin"))
  assert.ok(!allowedSkip("test/other.test.mjs", write, "win32"))
})

test("a file-level Node pass or a similarly named test cannot replace package registration", (t) => {
  const pattern = "--test-name-pattern=^Packaged plugin"
  for (const name of ["other", "Packaged plugin unrelated"]) {
    const result = strictSuite(t, `test("${name}", () => {})`, pattern)
    assert.equal(result.status, 1, result.stdout)
    assert.match(result.stderr, /package registration/i)
  }
  const ok = strictSuite(
    t,
    'test("Packaged plugin registers its external provider with native OpenCode", () => {})',
    pattern,
  )
  assert.equal(ok.status, 0, ok.stderr)
})

test("each installation example selects the exact npm release and offers the matching manual archive", async () => {
  const { TRANSLATIONS } = await import("../scripts/workflow/scope.mjs")
  for (const file of ["README.md", ...TRANSLATIONS]) {
    const text = readFileSync(new URL(`../${file}`, import.meta.url), "utf8")
    const example = JSON.parse(text.match(/```json\n([\s\S]*?)```/)[1])
    assert.ok(text.includes("```mermaid\nflowchart TD\n"), file)
    assert.ok(!text.includes("OPENCODE_AGY_"), file)
    assert.deepEqual(
      example.plugins.map((entry) => entry.package),
      [`${manifest.name}@${manifest.version}`],
      file,
    )
    assert.equal(example.plugins[0].options.confirmProject, true, file)
    assert.ok(text.includes(`https://www.npmjs.com/package/${manifest.name}`), file)
    assert.ok(
      text.includes(`https://github.com/aether-dev365/opencode-agyvora/releases/tag/v${manifest.version}`),
      file,
    )
    assert.ok(text.includes(`${manifest.name}-${manifest.version}.tgz`), file)
    const install = text.slice(0, text.indexOf("```json"))
    const command = `\`\`\`sh\nopencode plugin add ${manifest.name}@${manifest.version}\n\`\`\``
    assert.ok(install.includes(command), file)
    assert.ok(install.indexOf(command) < install.indexOf("npm pack "), file)
    const quickStart = install.slice(install.indexOf(command), install.indexOf("npm pack "))
    for (const notice of ["confirmProject", "false", "SHA-512", "/agy-doctor"]) {
      assert.ok(quickStart.includes(notice), `${file}: ${notice}`)
    }
    const archive = `${manifest.name}-${manifest.version}.tgz`
    assert.ok(install.includes(`\`\`\`text\nhttps://registry.npmjs.org/${manifest.name}/-/${archive}\n\`\`\``), file)
    assert.ok(
      install.includes(
        `\`\`\`sh\nnpm pack ${manifest.name}@${manifest.version} --ignore-scripts --registry=https://registry.npmjs.org/\n\`\`\``,
      ),
      file,
    )
    assert.ok(
      install.includes(
        `https://github.com/aether-dev365/opencode-agyvora/releases/download/v${manifest.version}/${archive}.sha256`,
      ),
      file,
    )
    const download = install.indexOf(`npm pack ${manifest.name}@${manifest.version} --ignore-scripts`)
    assert.ok(download >= 0, file)
    const verification = install.slice(download)
    assert.ok(verification.includes("1. **GitHub"), file)
    assert.ok(verification.includes("**npm"), file)
    assert.ok(verification.includes(`${manifest.name}-${manifest.version}.tgz.sha256`), file)
    assert.ok(verification.includes("SHA-256") && verification.includes("Get-FileHash"), file)
  }
})

test("quality checks reject stale docs, mismatched translations and broad review permissions", async () => {
  const { checkDocs, checkMessages, checkRole } = await import("../scripts/quality/check.mjs")
  const text = readFileSync(new URL("../README.md", import.meta.url), "utf8")
  checkDocs(text)
  assert.throws(() => checkDocs(text.replace(/```mermaid[\s\S]*?```/, "")))
  assert.throws(() => checkDocs(text.replaceAll("2.7.0", "2.6.0")))
  assert.throws(() => checkDocs(text.replaceAll("npm run check", "npm run stale")))
  assert.throws(() => checkMessages({ bad: ["{0}", "{1}"] }))
  const role = `---
description: Review runtime behavior
mode: subagent
permissions:
  - action: "*"
    resource: "*"
    effect: deny
---
`
  checkRole(role)
  checkRole(role.replace("permissions:", "model: vendor/reviewer-2\npermissions:"))
  assert.throws(() => checkRole(role.replace("permissions:", "model: unknown\npermissions:")))
  assert.throws(() => checkRole(role.replace("deny", "allow")))
})

test("model evidence binds distinct reviewers and contexts to the exact candidate", async () => {
  const { modelEvidence } = await import("../scripts/workflow/review.mjs")
  const candidate = { base: "a".repeat(40), head: "b".repeat(40), roles: ["runtime", "safety"] }
  const assignments = { runtime: "vendor/one", safety: "other/two" }
  const report = {
    base: candidate.base,
    head: candidate.head,
    model: "vendor/one",
    context: "alpha",
    isolated: true,
    tools: false,
    verdict: "pass",
    findings: [],
    retest: "Synthetic tests passed",
  }
  const packet = {
    implementation: "vendor/author",
    assignments,
    reports: { runtime: report, safety: { ...report, model: "other/two", context: "beta" } },
  }
  const check = (patch) => modelEvidence(candidate, { ...packet, ...patch })
  assert.equal(check({}), "pass")
  assert.equal(check({ reports: {} }), "incomplete")
  for (const patch of [
    { head: candidate.base },
    { base: candidate.head },
    { model: "other/one" },
    { context: "beta" },
    { tools: true },
    { isolated: false },
    { retest: "" },
    { findings: ["blocker"] },
    { verdict: "findings" },
  ]) {
    assert.notEqual(check({ reports: { ...packet.reports, runtime: { ...report, ...patch } } }), "pass")
  }
  assert.equal(check({ implementation: "vendor/one" }), "fail")
  assert.equal(check({ assignments: { ...assignments, safety: "other/one" } }), "fail")
})

test("a private path or missing English catalog key blocks the public snapshot", async () => {
  const { checkText, checkMessages } = await import("../scripts/quality/check.mjs")
  assert.throws(() => checkText("extra.mjs", "/Users" + "/example/my-repo\n"), /private/)
  assert.throws(() => checkText("extra.mjs", "C:" + "\\Users\\example\\work\n"), /private/)
  assert.throws(() => checkMessages({ known: ["OK", "确认"] }, new Set(["typo"])), /keys/)
})

test("module policy rejects cycles, upward dependencies, and mismatched case", async () => {
  const { checkGraph } = await import("../scripts/quality/architecture.mjs")
  const a = "src/acp/a.mjs",
    b = "src/acp/b.mjs",
    c = "src/plugin/c.mjs"
  assert.throws(
    () =>
      checkGraph(
        new Map([
          [a, [b]],
          [b, [a]],
        ]),
      ),
    /cycle/i,
  )
  assert.throws(
    () =>
      checkGraph(
        new Map([
          [a, [c]],
          [c, []],
        ]),
      ),
    /dependency/,
  )
  assert.throws(
    () =>
      checkGraph(
        new Map([
          [a, [b.toUpperCase()]],
          [b, []],
        ]),
      ),
    /missing/i,
  )
})

test("review routes cover old and new paths and require workflow expertise", async () => {
  const { route } = await import("../scripts/workflow/scope.mjs")
  assert.deepEqual(route(["README.md"]), ["release"])
  assert.deepEqual(route(["src/acp/rpc.mjs", ".github/workflows/ci.yml"]), ["release", "runtime", "safety", "workflow"])
  assert.deepEqual(route(["scripts/workflow/verify.mjs"]), ["release", "safety", "workflow"])
  assert.throws(() => route([".env"]), /scope/)
})

test("documentation checks name missing translations, reject stale rules and ignore unrelated tests", async () => {
  const { documentationGaps } = await import("../scripts/quality/docs-sync.mjs")
  const { REQUIRED, TRANSLATIONS } = await import("../scripts/workflow/scope.mjs")
  const files = new Set([...REQUIRED, ...manifest.files])
  const check = (paths) => documentationGaps(paths, files)
  assert.deepEqual(check(["test/tui.test.mjs"]), [])
  assert.deepEqual(check(["README.md", ...TRANSLATIONS]), [])
  assert.match(check(["README.md", ...TRANSLATIONS.slice(1)]).join("\n"), /README\.zh-CN\.md/)
  assert.match(check(["src/config/options.mjs"]).join("\n"), /docs\/configuration\.md/)
  assert.match(check(["src/bridge/tools.mjs"]).join("\n"), /docs\/SECURITY\.md/)
  assert.match(check(["scripts/workflow/review.mjs"]).join("\n"), /docs\/CONTRIBUTING\.md/)
  assert.match(check(["scripts/workflow/host.mjs"]).join("\n"), /docs\/CONTRIBUTING\.md/)
  files.delete("docs/SECURITY.md")
  assert.throws(() => check(["docs/SECURITY.md"]), /docs\/SECURITY\.md/)
})

test("documentation checks isolate staged, working and committed changes", async (t) => {
  const { cwd, git, commit } = repository(t)
  const script = resolve("scripts/quality/docs-sync.mjs")
  const check = (...args) => spawnSync(process.execPath, [script, ...args], { cwd, encoding: "utf8" })
  const { REQUIRED } = await import("../scripts/workflow/scope.mjs")
  for (const file of new Set([...REQUIRED, ...manifest.files])) {
    if (file === "README.md") continue
    const target = join(cwd, file)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, file === "package.json" ? "{}\n" : "# Fixture\n")
  }
  git("add", ".")
  const base = commit()
  writeFileSync(join(cwd, "README.md"), "Edited\n")
  git("add", "README.md")
  for (const locale of ["de", "fr", "es", "ja", "zh-CN"])
    writeFileSync(join(cwd, `docs/i18n/README.${locale}.md`), "Translated\n")
  assert.equal(check("worktree").status, 0)
  assert.equal(check("index").status, 1)
  const head = commit()
  assert.equal(check("range", base, head).status, 1)
  git("add", "docs/i18n")
  const synced = commit()
  assert.equal(check("range", base, synced).status, 0)
  git("rm", "docs/i18n/README.de.md")
  assert.equal(check("index").status, 2)
  assert.equal(check("range", head).status, 2)
})

const privatePaths = [
  ".opencode/agents/agy-runtime.md",
  ".opencode/commands/agy-review.md",
  "docs/workflow/review.md",
  "docs/i18n/notes.md",
  "scripts/quality/private.json",
  "scripts/workflow/notes.json",
  "scripts/release/extra.mjs",
  "scripts/quality/nested/file.mjs",
  "scripts/local.mjs",
  ".opencode/agents/agy-run-temp.md",
  ".opencode/commands/agy-extra.md",
  ".github/workflows/local.yml",
  "docs/workflow/notes.md",
  "src/plugin/extra.local.mjs",
  ".review/result.json",
]

test("Git hides scratch files but discovers every public file in a clean checkout", () => {
  const result = spawnSync("git", ["check-ignore", "--no-index", "--stdin"], {
    input: privatePaths.join("\n") + "\n",
    encoding: "utf8",
  })
  assert.equal(result.status, 0)
  assert.deepEqual(result.stdout.trim().split(/\r?\n/), privatePaths)
  assert.equal(
    execFileSync("git", ["ls-files", "--cached", "--ignored", "--exclude-standard"], { encoding: "utf8" }),
    "",
  )
})

test("force-adding scratch files cannot put them into a review packet", async (t) => {
  const { route } = await import("../scripts/workflow/scope.mjs")
  const { cwd, git, commit, base, run } = repository(t)
  mkdirSync(join(cwd, ".opencode", "agents"), { recursive: true })
  const path = ".opencode/agents/agy-run-temp.md"
  writeFileSync(join(cwd, path), "Local review notes\n")
  git("add", "-f", "--", path)
  const result = run("review", ["prepare", base, commit()])
  assert.notEqual(result.status, 0)
  assert.doesNotMatch(result.stdout, /Local review notes/)
  for (const file of privatePaths) assert.throws(() => route([file]), /scope/, file)
})

test("a clean-looking diff cannot hide an unrelated private file already tracked in the snapshot", (t) => {
  const { cwd, git, commit, run } = repository(t)
  writeFileSync(join(cwd, "notes.txt"), "Fixture\n")
  git("add", "-f", "notes.txt")
  const base = commit()
  writeFileSync(join(cwd, "README.md"), "Change\n")
  git("add", "README.md")
  const result = run("review", ["plan", base, commit()])
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /scope/)
})

test("index validation notices staged files hidden by the candidate ignore rules before running npm", (t) => {
  const { cwd, git, run } = repository(t)
  writeFileSync(join(cwd, ".gitignore"), "/README.md\n")
  git("add", ".gitignore")
  const result = run("ready", ["index"])
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /hidden by ignore rules/)
})

test("review preparation loads no plugin modules from the working copy", (t) => {
  const { cwd, git, commit, base } = repository(t)
  writeFileSync(join(cwd, "README.md"), "Change\n")
  git("add", "README.md")
  const head = commit()
  for (const file of ["workflow/review.mjs", "workflow/scope.mjs", "quality/check.mjs", "quality/text.mjs"]) {
    const path = `scripts/${file}`
    if (existsSync(path)) cpSync(path, join(cwd, path))
  }
  const result = spawnSync(process.execPath, ["scripts/workflow/review.mjs", "prepare", base, head], {
    cwd,
    encoding: "utf8",
  })
  assert.equal(result.status, 0, result.stderr)
  assert.match(JSON.parse(result.stdout).diff, /\+Change/)
})

test("policy and workflow tests reach the reviewers responsible for those changes", async () => {
  const { route } = await import("../scripts/workflow/scope.mjs")
  for (const path of ["docs/CONTRIBUTING.md", "docs/SECURITY.md", "scripts/workflow/review.mjs"]) {
    assert.deepEqual(route([path]), ["release", "safety", "workflow"], path)
  }
  assert.deepEqual(route(["test/workflow.test.mjs"]), ["release", "runtime", "safety", "workflow"])
  assert.deepEqual(route(["docs/configuration.md"]), ["release", "runtime", "safety"])
})

test("local maintainer files are excluded from public snapshots and review routing", async () => {
  const { publicPath, route } = await import("../scripts/workflow/scope.mjs")
  for (const path of privatePaths) {
    assert.equal(publicPath(path), false, path)
    assert.throws(() => route([path]), /scope/)
  }
})

test("retiring maintainer files routes deletions without transmitting their contents", (t) => {
  const { cwd, git, commit, run } = repository(t)
  const path = "docs/workflow/review.md"
  mkdirSync(dirname(join(cwd, path)), { recursive: true })
  writeFileSync(join(cwd, path), "Local review notes\n")
  git("add", "-f", path)
  const base = commit()
  git("rm", "--cached", path)
  const result = run("review", ["prepare", base, commit()])
  assert.equal(result.status, 0, result.stderr)
  const packet = JSON.parse(result.stdout)
  assert.deepEqual(packet.paths, [path])
  assert.deepEqual(packet.roles, ["release", "safety", "workflow"])
  assert.doesNotMatch(result.stdout, /Local review notes/)
})

test("review includes moved root documents without accepting obsolete paths in new snapshots", (t) => {
  const { cwd, git, commit, run } = repository(t)
  writeFileSync(join(cwd, "SECURITY.md"), "Public notice\n")
  git("add", "SECURITY.md")
  const base = commit()
  mkdirSync(join(cwd, "docs"))
  git("mv", "SECURITY.md", "docs/SECURITY.md")
  const head = commit()
  const report = run("review", ["prepare", base, head])
  assert.equal(report.status, 0, report.stderr)
  assert.deepEqual(JSON.parse(report.stdout).paths, ["SECURITY.md", "docs/SECURITY.md"])
  writeFileSync(join(cwd, "SECURITY.md"), "Private scratch\n")
  git("add", "-f", "SECURITY.md")
  assert.equal(run("review", ["prepare", head, commit()]).status, 1)
})

test("committed range reviews include deletions and ignore uncommitted edits", (t) => {
  const { cwd, git, commit, base, run } = repository(t)
  mkdirSync(join(cwd, "docs"))
  git("mv", "README.md", "docs/SECURITY.md")
  const head = commit()
  writeFileSync(join(cwd, "docs/SECURITY.md"), "Local only\n")
  const result = run("review", ["prepare", base, head])
  assert.equal(result.status, 0, result.stderr)
  const packet = JSON.parse(result.stdout)
  assert.deepEqual(packet.paths, ["README.md", "docs/SECURITY.md"])
  assert.deepEqual(packet.roles, ["release", "safety", "workflow"])
  assert.doesNotMatch(packet.diff, /Local only/)
  assert.match(packet.diff, /-Initial/)
  assert.match(packet.diff, /\+Initial/)
})

test("CI checks the full initial snapshot when a root commit replaces an older branch", (t) => {
  if (process.platform === "win32") return // The workflow step runs in Bash on Ubuntu.
  const { cwd, base, git, commit } = repository(t)
  const yaml = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8")
  const step = yaml
    .split("Check documentation for pushed changes")[1]
    .split("run: |")[1]
    .split("node scripts/quality/docs-sync.mjs")[0]
  const compare = (before, head) =>
    execFileSync("bash", ["-ec", `${step}\necho "$BASE"`], {
      cwd,
      env: { ...process.env, BASE: before, GITHUB_SHA: head },
      encoding: "utf8",
    }).trim()
  assert.equal(compare("f".repeat(40), base), "root")
  writeFileSync(join(cwd, "README.md"), "First\n")
  git("add", "README.md")
  const before = commit()
  git("switch", "--detach", base)
  writeFileSync(join(cwd, "README.md"), "Second\n")
  git("add", "README.md")
  const after = commit()
  assert.equal(compare(before, after), base)
  assert.equal(compare(base, after), base)
  assert.equal(compare("0".repeat(40), after), base)
})

test("a root baseline routes and prepares all public files without requiring a parent", (t) => {
  const { base, run } = repository(t)
  const result = run("review", ["prepare", "root", base])
  assert.equal(result.status, 0, result.stderr)
  const packet = JSON.parse(result.stdout)
  assert.deepEqual(packet.paths, ["README.md"])
  assert.match(packet.diff, /\+Initial/)
})

test("the owner can attest four isolated reviews for an initial release without a PR roster", (t) => {
  const { cwd, base: head, run } = repository(t)
  const roles = ["runtime", "safety", "release", "workflow"]
  const assignments = Object.fromEntries(roles.map((role) => [role, `vendor/${role}`]))
  const reports = Object.fromEntries(
    roles.map((role) => [
      role,
      {
        role,
        head,
        base: "root",
        model: assignments[role],
        context: role,
        isolated: true,
        tools: false,
        verdict: "pass",
        findings: [],
        retest: "Tested candidate",
      },
    ]),
  )
  const verify = (patch = {}) => {
    const body = JSON.stringify({ implementation: "vendor/author", assignments, reports, ...patch })
    writeFileSync(join(cwd, "models.json"), body)
    const result = run("verify", ["root", head, "models.json", "--release"])
    return { result, body }
  }
  const { result, body } = verify()
  assert.equal(result.status, 0, result.stderr)
  assert.equal(JSON.parse(result.stdout).receipt, `${head}:${createHash("sha256").update(body).digest("hex")}`)
  assert.equal(verify({ reports: { release: reports.release } }).result.status, 2)
  assert.equal(verify({ implementation: assignments.release }).result.status, 1)
  const finding = { severity: "P2", path: "README.md", impact: "One example omits optional flags" }
  const review = (findings, deferrals, extra = {}) =>
    verify({
      reports: { ...reports, release: { ...reports.release, verdict: "findings", findings, ...extra } },
      deferrals,
    })
  const reasons = { release: { 0: "The reference lists all flags; update the example next patch." } }
  const deferred = review([finding], reasons)
  assert.equal(deferred.result.status, 0, deferred.result.stderr)
  assert.equal(
    JSON.parse(deferred.result.stdout).receipt,
    `${head}:${createHash("sha256").update(deferred.body).digest("hex")}`,
  )
  assert.equal(review([{ ...finding, severity: "P3" }]).result.status, 0)
  for (const severity of ["P0", "P1"]) {
    assert.equal(review([{ ...finding, severity }], reasons).result.status, 1)
  }
  assert.equal(review([{ severity: "P3" }]).result.status, 1)
  assert.equal(review([finding], reasons, { verdict: "incomplete" }).result.status, 2)
  assert.equal(review([finding], reasons, { blockers: ["unresolved"] }).result.status, 1)
  for (const invalid of [undefined, { runtime: reasons.release }, { release: { 0: "  " } }]) {
    assert.equal(review([finding], invalid).result.status, 1)
  }
  for (const severity of ["P0", "P1", "medium", undefined, "P2"]) {
    const blocked = review([finding, { ...finding, severity }], reasons)
    assert.equal(blocked.result.status, 1)
    assert.equal(JSON.parse(blocked.result.stdout).receipt, undefined)
  }
  assert.equal(
    verify({ reports: { ...reports, safety: { ...reports.safety, head: "d".repeat(40) } } }).result.status,
    1,
  )
})

test("optional team evidence requires independent current approvals assigned by the owner", async () => {
  const { evaluate } = await import("../scripts/workflow/verify.mjs")
  const head = "c".repeat(40)
  const roster = { release: "r", runtime: "dev", safety: "auditor", workflow: "ops" }
  const report = (login) => ({ user: { login }, commit_id: head, state: "APPROVED" })
  const reviews = Object.values(roster).map(report)
  const verdict = (rows, author = "owner", roles = roster) =>
    evaluate({ head, author, roster: roles, reviews: rows }).status
  assert.equal(verdict(reviews), "pass")
  assert.equal(verdict(reviews.slice(1)), "incomplete")
  assert.equal(verdict([{ ...reviews[0], commit_id: "a".repeat(40) }, ...reviews.slice(1)]), "incomplete")
  assert.equal(verdict([...reviews, { ...report("ops"), state: "CHANGES_REQUESTED" }]), "fail")
  assert.equal(verdict([...reviews, { ...report("ops"), state: "DISMISSED" }]), "incomplete")
  assert.equal(verdict(reviews, "Dev"), "fail")
  assert.equal(verdict(reviews, "owner", { ...roster, safety: "ops" }), "fail")
})

test("outstanding formal requests block approval even outside the assigned roster", async () => {
  const { evaluate } = await import("../scripts/workflow/verify.mjs")
  const head = "d".repeat(40)
  const row = (login, state) => ({ user: { login }, commit_id: head, state })
  const verdict = (...rows) =>
    evaluate({
      head,
      author: "owner",
      roles: ["release"],
      roster: { release: "r" },
      reviews: [row("r", "APPROVED"), row("other", "CHANGES_REQUESTED"), ...rows],
    }).status
  assert.equal(verdict(row("Other", "COMMENTED")), "fail")
  assert.equal(verdict(row("other", "PENDING")), "fail")
  assert.equal(verdict(row("OTHER", "APPROVED")), "pass")
  assert.equal(verdict(row("other", "DISMISSED")), "pass")
})

test("malformed review identities or decisions cannot produce a pass", async () => {
  const { evaluate } = await import("../scripts/workflow/verify.mjs")
  const head = "d".repeat(40)
  const review = { user: { login: "r" }, commit_id: head, state: "APPROVED" }
  const verdict = (patch) =>
    evaluate({ head, author: "owner", roles: ["release"], roster: { release: "r" }, reviews: [review], ...patch })
      .status
  assert.notEqual(verdict({ author: " " }), "pass")
  assert.notEqual(verdict({ reviews: [review, { state: "CHANGES_REQUESTED" }] }), "pass")
  assert.notEqual(verdict({ reviews: [review, { user: { login: "other" }, state: "UNKNOWN" }] }), "pass")
  assert.notEqual(verdict({ roles: [] }), "pass")
})

test("verification rejects empty diffs and misspelled release mode without downgrading review", (t) => {
  const { cwd, git, commit, base, run } = repository(t)
  const verify = (head, ...flags) => {
    const model = "vendor/reviewer"
    const release = {
      base,
      head,
      model,
      context: "alpha",
      isolated: true,
      tools: false,
      verdict: "pass",
      findings: [],
      retest: "Tests passed",
    }
    writeFileSync(
      join(cwd, "evidence.json"),
      JSON.stringify({ implementation: "vendor/author", assignments: { release: model }, reports: { release } }),
    )
    return run("verify", [base, head, "evidence.json", ...flags])
  }
  const empty = commit()
  writeFileSync(join(cwd, "README.md"), "Change\n")
  git("add", "README.md")
  const head = commit()
  assert.equal(verify(head).status, 0)
  assert.equal(verify(head, "--release").status, 2)
  assert.equal(verify(head, "--relase").status, 1)
  assert.equal(verify(head, "--release", "extra").status, 1)
  assert.equal(verify(empty).status, 1)
})

test("review output omits personal paths, rejects local secrets and never loads a working copy", async () => {
  const { redactDiff } = await import("../scripts/workflow/review.mjs")
  const initial = [
    "diff --git a/test/example.test.mjs b/test/example.test.mjs",
    "-const dir = '/Users" + "/example/project'",
    "+const dir = '/fixture'",
  ].join("\n")
  assert.doesNotMatch(redactDiff(initial), /example\/project/)
  assert.throws(() => redactDiff("+credential = ghp_" + "a".repeat(34)), /private/)
  assert.throws(() => redactDiff("new file mode 120000"), /Unsupported/)
})
