# Agyvora

**Beyond Agent Boundaries.**

[English](README.md) · [简体中文](docs/i18n/README.zh-CN.md) · [日本語](docs/i18n/README.ja.md) · [Español](docs/i18n/README.es.md) · [Français](docs/i18n/README.fr.md) · [Deutsch](docs/i18n/README.de.md)

Agyvora bridges Antigravity and OpenCode, enabling seamless AI agent integration.

Use Antigravity in OpenCode V2 through the official `agy acp` command. Choose an AGY model in the current
chat, stream responses, attach files, continue sessions, or delegate work with OpenCode subagents. The plugin
includes a server provider and a terminal UI extension. This is an independent integration, unaffiliated with
Google or OpenCode.

**Install:** [npm](https://www.npmjs.com/package/opencode-agyvora) · [GitHub Release](https://github.com/aether-dev365/opencode-agyvora/releases/tag/v1.0.0) · [MIT License](LICENSE)

**Before connecting:** MIT covers this plugin only. This unofficial integration has no Google certification.
Use the unmodified official runtime through supported ACP interfaces for your own account. Never use
subscription credentials directly in third-party software, modify or bypass the runtime, turn it into
a raw model proxy or external inference backend, or share, pool or resell personal entitlements.
[Google's terms](https://antigravity.google/terms/), applicable enterprise agreements and selected model
terms govern service use. Tasks may expose files and history to logging and human review. You control
permissions and are responsible for actions and costs. Read [Security and privacy](docs/SECURITY.md) first.

## How it works

```mermaid
flowchart TD
  Start(["Send a task in OpenCode"]) --> Plugin["Agyvora · local plugin"]
  Plugin -->|ACP| CLI["Official AGY CLI"]
  CLI -->|Model request| Cloud["Google service · selected model"]
  CLI -->|MCP tool request| Gate{"OpenCode allows it?"}
  Gate -->|Yes| Run["Run local tool"]
  Gate -->|No| Stop["Return denial"]
  Cloud --> Reply["AGY processes results"]
  Run --> Reply
  Stop --> Reply
  Reply --> End(["OpenCode shows replies and changes"])
```

The server plugin checks the host and official executable, discovers models and translates a turn
into ACP messages over standard input/output. AGY handles authentication, model access and agent
decisions. The plugin associates sessions with the project and connection, streams results back and
relays cancellation. A session-specific MCP bridge lets AGY request OpenCode tools under host permissions.
AGY's own actions use its own controls. Build can edit workspace files automatically. Plan is no sandbox.
History, attachments and tool results can travel with a turn, including on replay or model changes.
The TUI extension adds commands and display details without replacing OpenCode's chat or model picker.

## Requirements

Install Node.js 22.13.0 or later, [OpenCode V2](https://opencode.ai/docs/) and the
[official Antigravity CLI](https://antigravity.google/docs/getting-started/).
The release archive requires no npm install, Python, global TypeScript or standalone Bun installation.
OpenCode provides the terminal runtime. A supported Node LTS is recommended.

| Component | Minimum | Recovery version |
| --- | --- | --- |
| OpenCode | 2.6.7 | 2.7.0 |
| AGY | 1.6.5 | 1.6.7 |

OpenCode must expose `session.context` and `session.form` (`create`, `get`, `cancel`).
If any are missing, use the recovery version above.

Stable patch and minor updates are accepted within the supported major when required interfaces still work.
Optional features such as forking, extra context counters and image input depend on the host and ACP capabilities.
An incompatible host, known broken version, unsupported major, invalid version or mismatched ACP v1 handshake
stops AGY operation. Use the recovery version shown above or install a compatible plugin release.
The plugin never upgrades either program. Updating AGY can also require refreshing your binary pin.

| Platform | Executable | Verification | File editing |
| --- | --- | --- | --- |
| macOS | `agy` | Known digest, Google signature and notarization for unknown builds, or operator pin | Host and ACP |
| Linux | `agy` | Operator pin | OpenCode host tools |
| Windows | `agy.exe` | Operator pin | OpenCode host tools |

Release checks target macOS arm64, Linux x64 and Windows x64. Other upstream architectures remain unverified.
Linux and Windows use native OpenCode tools for edits. Only macOS supports direct ACP writes.
Windows uses local named pipes. Network shares and device paths are unsupported.

In Plan, the OpenCode bridge allows file reads, glob and text searches, read-only language queries
and authorized Git inspection. It blocks commands, edits, delegation and unknown tools. AGY's own
actions and other servers have separate controls. If host events stop, run `/reload` to restore prompts and menu actions.

## Install

### Recommended: one command (OpenCode 2.7.0)

Check the npm publisher and the [release](https://github.com/aether-dev365/opencode-agyvora/releases/tag/v1.0.0) first. Use the public npm registry and the version marked as verified there.

```sh
opencode plugin add opencode-agyvora@1.0.0
```

OpenCode installs the plugin globally. No separate download or JSON edit is needed. For an independent check, compare `npm view opencode-agyvora@1.0.0 dist.integrity --registry=https://registry.npmjs.org/` with the release SHA-512 before installing. Stop if missing or different.

1. Verify the official AGY executable and sign in using `agy` (steps 2–3 below). Run `/reload` and `/agy-doctor` in a trusted, empty project.
2. `/connect` → **AGY Agent** → `/models`. The default `confirmProject` is `false`: project context can be sent without another prompt. For confirmation, replace the global entry with the example in step 4 before connecting. Keep only one entry.

**Before sharing:** Google may retain and review interactions. Switching providers can expose history, attachments and tool results. Keep secrets out. Build can edit files automatically; Plan is not a sandbox. Check permissions in both tools. Delegated work can consume extra quota.

### Alternative: configuration or verified local archive

Already installed via CLI? Skip step 1 and avoid adding another entry.

**Direct npm archive URL** · [Download the package](https://registry.npmjs.org/opencode-agyvora/-/opencode-agyvora-1.0.0.tgz)

```text
https://registry.npmjs.org/opencode-agyvora/-/opencode-agyvora-1.0.0.tgz
```

**Download with npm** in an empty directory, or use the archive attached to the GitHub Release.

```sh
npm pack opencode-agyvora@1.0.0 --ignore-scripts --registry=https://registry.npmjs.org/
```

1. **GitHub:** download the archive from the [GitHub Release](https://github.com/aether-dev365/opencode-agyvora/releases/tag/v1.0.0) even if npm is unavailable.
   **npm only:** check the publisher and wait for the release to confirm npm verification. For either archive:
   Compare the archive's SHA-256 with [opencode-agyvora-1.0.0.tgz.sha256](https://github.com/aether-dev365/opencode-agyvora/releases/download/v1.0.0/opencode-agyvora-1.0.0.tgz.sha256).
   Use `shasum -a 256` on macOS, `sha256sum` on Linux or `Get-FileHash -Algorithm SHA256` in PowerShell. Stop on mismatch.
   **npm:** OpenCode fetches the pinned version in step 4 from your configured registry. Use the same public registry you verified.
   **Manual:** to load the exact bytes you checked, extract with `tar -xzf opencode-agyvora-1.0.0.tgz` and use the directory in step 4.
2. Sign in with `agy` in a terminal. Authentication, quotas and billing stay with the official CLI.
3. Verify the AGY executable as described below. Set process environment variables on the machine running
   the OpenCode service. A desktop service may have a different environment from a terminal.
4. Merge one entry into `plugins` in your trusted OpenCode `opencode.jsonc`. For a manual install only,
   replace the package specifier with the absolute path of the extracted `package` directory
   (e.g. `C:/Tools/Agyvora/package`). Do not register both copies.

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "opencode-agyvora@1.0.0",
      "options": { "locale": "en", "confirmProject": true }
    }
  ]
}
```

5. Use `/reload` if needed, then `/connect` → **AGY Agent**, `/models` → a concrete AGY model, and
   `/variants` to adjust effort. Ask a question, press Esc to cancel, or use `/sessions` to return later.
   A real prompt may consume subscription quota. Cancellation cannot undo completed operations.

### Verify the executable

`AGYVORA_PATH` selects an absolute CLI path. Otherwise the plugin checks the user's `.local/bin`
and absolute PATH directories. `AGYVORA_NODE` selects an absolute, trusted Node executable for helpers
when OpenCode embeds Bun. Standard Node locations are checked by default.

For a manual pin, download the matching archive from the
[official AGY releases](https://github.com/google-antigravity/antigravity-cli/releases).
Check the **archive** hash against the upstream SHA-256 before extracting in a private directory.
Then calculate the **executable** hash offline from that verified extraction. Set `AGYVORA_SHA256`
to the 64 hexadecimal digits for the executable. Set both variables before launching the service.

```sh
# macOS or Linux, after archive verification
export AGYVORA_PATH="/absolute/path/to/verified/agy"
export AGYVORA_SHA256="$(shasum -a 256 "$AGYVORA_PATH" | cut -d ' ' -f1)"
```

```powershell
# Windows, after archive verification
$env:AGYVORA_PATH = 'C:\Tools\verified\agy.exe'
$env:AGYVORA_SHA256 = (Get-FileHash $env:AGYVORA_PATH -Algorithm SHA256).Hash
```

Linux users without `shasum` can substitute `sha256sum`. Never trust a digest calculated from an unverified
installation. An explicit pin takes precedence and a mismatch stops loading. Repeat verification after a CLI
update. Do not place trust settings in project configuration.

## Options and behavior

| Option | Default | Effect |
| --- | --- | --- |
| `locale` | `en` | `zh-CN` selects Simplified Chinese plugin messages. Other values use English. |
| `confirmProject` | `false` | Ask before sharing project context. Recommended for interactive use. |
| `append` | empty | Append guidance to AGY instructions. |
| `agents` | `{}` | Map OpenCode role names to verified AGY role names. |
| `defaultCustomizations` | `false` | Enable the CLI's default customizations when needed. |
| `compactHost` | `false` | Use a reduced AGY role for top-level Build and Plan sessions. |
| `compactHostScope` | `project` | Select the `project` or `user` role template. |
| `childIdleMs` | `15000` | Idle timeout for child sessions, 1000–300000 milliseconds. |

Additional options (all in milliseconds): `sessionIdleMs`, `warmIdleMs`, `modelCacheMs`, `usageCacheMs`,
`queryTimeoutMs`, `requestTimeoutMs`, `taskIdleMs`, `taskTimeoutMs`, `formTimeoutMs` and `cancelTimeoutMs`.
For example, add `"modelCacheMs": 300000, "queryTimeoutMs": 20000` to the plugin's `options` to refresh
the catalog after five minutes and allow 20 seconds for CLI queries. Invalid timers stop startup.
Project options cannot disable executable verification or raise safety limits.

For `compactHost`, inspect the output of `node host-profile.mjs` from the plugin directory. Save the exact
UTF-8 output with LF endings as `.agents/agents/opencode-host-v1.md` in the project or
`.gemini/config/agents/opencode-host-v1.md` under your home directory. Explicit role mappings take precedence.
Disable the option if the template or tool bridge is unavailable. The optional `opencode-hook.mjs` is an
AGY PreToolUse helper for directing built-in requests to host tools. It is never installed automatically.

`/fork` uses a native AGY fork when supported and safe. Otherwise the plugin starts a new conversation with
bounded visible history. Orchestrator pairings are experimental and available only when the CLI advertises
the required models and effort levels. The plugin cannot verify which internal executor a remote service used.

If another chat takes over a linked AGY conversation, automatic resume starts a fresh conversation
with this chat's visible history or stops if the conversation is busy. `requestTimeoutMs` also limits
each wait for project storage. A pending write keeps its place in that workspace's queue.

### Troubleshooting

The footer shows the cache hit rate when space allows. Widen the terminal if the reading disappears.
Moving a chat to another workspace clears the previous context and cache readings.

If `plugin add` is unavailable, use the configuration example above. Register only one copy.
`queryTimeoutMs` includes the wait for CLI verification. If discovery times out, check `agy models` in the service environment before retrying.
Use `/new` if a linked AGY conversation is missing. On connection failure check the service environment,
`agy --version`, `agy models`, the hash or signature, and the version table before reconnecting.
Keep previous release directories separate. To roll back, restore the previous path and reload.

### First checks and FAQ

On macOS check `command -v agy` and the signature or pin; on Linux check `command -v agy` and
the executable pin; on Windows use `Get-Command agy.exe` and the pin in PowerShell. WSL has its own
Linux paths and environment. Run `node -v`, `opencode --version`, `agy --version` and `agy acp --help`
on the service machine. Open a trusted empty project. Try these V2 terminal commands before sending data:

| Command | What to expect |
| --- | --- |
| `/agy` | Open help. `/agy-help` is an alias. `/help` remains available. |
| `/agy-status` | Whether AGY is selected. No login probe. |
| `/agy-doctor` | Local host version check and manual CLI checks. |
| `/agy-usage` | Explicit [CLI quota query](https://antigravity.google/docs/cli/reference/) via `agy usage --json`, possibly cached. No model turn. |
| `/agy-about` | License and service notice. |

These commands ship in the TUI. They are separate from repository Markdown commands.
If missing, check the plugin root, `/reload`, and the V2 terminal version. If quota is unavailable,
verify login in the official CLI and check that your version supports JSON usage. No automatic retry
through a chat prompt occurs. For permission issues review both tools' rules and local hooks.

**Upgrade or roll back:** change the pinned npm version or point to a separately verified archive
directory, reload and repeat the checks. **Uninstall:** remove the plugin entry and reload. Remove
only manually installed plugin files and any dedicated hook or role. This preserves CLI login and histories.

## Development

Run `npm run docs:sync` to find documentation updates required by the current changes.

Maintainers run `npm run upstream` to check public GitHub release tags against the repository's
OpenCode and AGY targets. The installed plugin contains no update checker or usage reporting for this purpose.

See docs/SECURITY.md, docs/CONTRIBUTING.md, docs/configuration.md and docs/architecture.md in the source checkout.
Contributors use `npm ci --ignore-scripts`, `npm run check` (includes `npm run lint` and `npm run typecheck`),
`npm test` and `npm run pack:check`. Use `npm run docs:check` for document checks, `npm run ready` and
`npm run review` to preview changes, and `npm run verify` with a commit range and review evidence.
Use `npm run format` to rewrite public JS/TSX, `npm run format:check` to check style and workflow
syntax, `npm run coverage` for coverage thresholds and `npm run audit:dev` for dependency advisories.
