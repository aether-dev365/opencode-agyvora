import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

if (process.env.NODE_TEST_CONTEXT) throw Error("Run the test launcher outside the Node test runner.")

// Never pass registry tokens, CLI session identifiers or provider settings to peers.
// Git and the host expand Windows short names and case aliases. Start with
// the native path so all peers identify the same isolated project directory.
const home = mkdtempSync(join(realpathSync.native(tmpdir()), "agyvora-suite-"))
try {
  const env = {
    HOME: home,
    USERPROFILE: home,
    PATH: process.env.PATH,
    GIT_CONFIG_NOSYSTEM: "1",
    XDG_CONFIG_HOME: join(home, "config"),
    XDG_CACHE_HOME: join(home, "cache"),
    XDG_STATE_HOME: join(home, "state"),
    XDG_DATA_HOME: join(home, "data"),
  }
  if (process.platform === "win32") {
    Object.assign(env, {
      SystemRoot: process.env.SystemRoot,
      TEMP: home,
      TMP: home,
      ComSpec: join(process.env.SystemRoot, "System32", "cmd.exe"),
      PATHEXT: ".COM;.EXE;.BAT;.CMD",
      APPDATA: join(home, "AppData", "Roaming"),
      LOCALAPPDATA: join(home, "AppData", "Local"),
    })
    for (const dir of [env.APPDATA, env.LOCALAPPDATA]) mkdirSync(dir, { recursive: true })
  } else env.TMPDIR = process.platform === "darwin" ? "/tmp" : tmpdir()
  if (process.env.AGYVORA_REQUIRE_HOST === "1" || process.env.AGY_REQUIRE_HOST === "1") env.AGYVORA_REQUIRE_HOST = "1"
  const root = process.env.AGYVORA_PACKAGE_ROOT ?? process.env.AGY_PACKAGE_ROOT
  if (root) env.AGYVORA_PACKAGE_ROOT = root
  const args = process.argv.slice(2)
  if (!args.length) args.push("test/*.test.mjs")
  const reporters = env.AGYVORA_REQUIRE_HOST
    ? [
        "--test-reporter=spec",
        "--test-reporter-destination=stdout",
        `--test-reporter=${new URL("./quality/results.mjs", import.meta.url).href}`,
        "--test-reporter-destination=stderr",
      ]
    : []
  const tests = spawnSync(process.execPath, ["--test", "--test-concurrency=3", ...reporters, ...args], {
    env,
    stdio: "inherit",
  })
  if (tests.error) throw tests.error
  process.exitCode = tests.status ?? 1
} finally {
  rmSync(home, { recursive: true, force: true })
}
