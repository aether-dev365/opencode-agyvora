# Agyvora security and privacy

## Supported releases

Security fixes target the latest stable Agyvora 1.x release. Include the exact version or source
revision in reports. Older builds may require an upgrade.
Only install an npm version after confirming the publisher, release and matching archive checksum.
For `opencode plugin add`, use the public npm registry and check that the GitHub release reports a
successful byte comparison with npm for that exact version. The release publishes SHA-512 in npm
`dist.integrity` format for comparison without a separate download. This checks registry metadata;
it does not verify the bytes in a local cache or a mirror. If you need to inspect the exact bytes,
compare the downloaded archive against the release SHA-256 and load the verified directory instead.
Stop if verification is missing or fails. Verify the AGY executable separately.
The repository's upstream version check is maintainer tooling and is excluded from the plugin.

## Service boundary

This unofficial MIT plugin is neither endorsed nor certified by Google. MIT grants no service rights.
Check the live [Google terms](https://antigravity.google/terms/) (§§1–9), [general terms](https://policies.google.com/terms)
and [privacy policy](https://policies.google.com/privacy) before connecting. This summary does not
certify compliance. If your organization restricts code sharing, get approval before connecting.
Gemini for business and Google Cloud access follows the applicable administrator agreement; Marketplace
has separate treatment. Third-party and open-source main models carry their own terms, including
[Anthropic commercial terms](https://www.anthropic.com/legal/commercial-terms) where applicable.

Section 6 permits an unmodified official harness via supported interfaces: an
[ACP client](https://antigravity.google/docs/ide/extensions/acp/), tool or subagent, headless CLI,
or supported extensions such as custom agents, MCP, rules, skills and hooks. Never use service credentials
directly in third-party clients, modify or bypass the runtime, expose raw inference to another agent loop
or backend, or share, pool or resell individual benefits. Violations can suspend access.

The provider presents complete agent turns over local stdio. Keep planning and tool selection inside AGY.
The per-session MCP bridge executes authorized host tools; a PreToolUse hook can redirect requests.
Inspect shell hooks, MCP servers and their destinations before opening a project. Optional `compactHost`
reduces built-ins for top-level Build/Plan via a custom role. Template checks cannot prove effective
role selection. Experimental Orchestrator choices cannot prove downstream model routing. Leave these
features off if your agreement or runtime support is unclear. Reuse and fork only within one user's
trusted workspace; delegated sessions can share files and spend additional quota. Never offer a shared
provider service. You supervise actions, access, suitability, production impact and charges.
Review any skills you enable for suitability and supervise their use (§7). When redistributing the
plugin, retain the MIT copyright and permission notice. The plugin is supplied without warranty.

## Data handling

Google records interactions (including metadata and feedback) while running. Employees and contractors
may review data for product and model improvement. Avoid confidential material. Check telemetry preferences;
Gemini for business Team plans default out of improvement use. Disabling telemetry still permits processing
for service delivery, feedback and safety. Certain consumer models require telemetry and 30-day provider
safety retention without zero data retention. See §3 for deletion requests (antigravity-support@google.com).
Manage local OpenCode history, ACP logs and tool output separately; redact all before sharing.

Use only trusted local projects and verified installations of Node, OpenCode and AGY. The official CLI
handles login, storage and billing. The plugin passes task content, instructions, selected skills, attachments
and necessary conversation history to AGY. OpenCode stores text, reasoning and tool activity. Other providers
can receive visible history and tool results when switching models. Subagents share project files.

Build requests AGY Accept edits, allowing automatic edits inside the project. Plan requests planning;
do not rely on it as a filesystem sandbox.
In Plan, the bridge restricts native tools to `read`, `grep`, `glob` and read-only `lsp` queries.
Tool discovery and authorized Git inspection remain available. Shell commands, writes, subagents
and unknown tools are blocked. Git branch names require read permission for `.git/refs/heads`.
OpenCode governs tools dispatched through its bridge. AGY native actions, other MCP servers and project hooks
also have their own controls. Check both permission systems; a prompt or optional hook is insufficient for isolation.
Do not run untrusted instructions or share credentials in chat. Prefer `confirmProject: true`.
The one-command installation uses the default `false`. To request confirmation, replace the package
entry in global configuration before connecting. A remembered grant can suppress later prompts.
This setting controls project consent; it does not approve individual tools or disable telemetry.

Linux and Windows require an explicit executable SHA-256 pin. Only macOS accepts matching private
trust records or a known macOS binary digest without a pin. New trust is never written by
this plugin. Timed-out verification and inventory subprocesses are forcibly stopped. A cancelled
query stops waiting for shared verification; the probe retains its own 30-second per-command limit.
When a query is stopped, the plugin closes its output pipes even if another process inherited them.
On Linux and Windows, use native OpenCode editing tools. Direct ACP writes are disabled to avoid
replacing files with different ownership or access controls. Use local drives and a private installation directory.
The plugin rechecks the verified executable's file identity before starting ACP or a CLI query.
The check and process creation are separate operations. Keep the installation directory protected
from concurrent changes and stop the plugin before replacing the executable.
Review permissions and metadata before editing shared files on any platform.

Report sensitive problems through the repository's private GitHub security advisories if enabled, or contact
a maintainer privately. Include affected versions, platform, expected behavior and minimal synthetic steps.
Remove account details, credentials, personal paths, prompts, project files and session identifiers.
Do not open a public issue containing sensitive material.
