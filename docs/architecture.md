# Architecture

OpenCode loads `server.mjs` and `tui.tsx` directly through the two package exports. The external
`host-profile.mjs` and `opencode-hook.mjs` scripts provide optional role and tool customization.
The package includes the English README, five localized guides under `docs/i18n/` and
`docs/SECURITY.md`. Community and maintenance material stays in the repository.

The ACP reader records the active turn when a frame starts. Text, permissions and file callbacks
stay with that turn. Configuration and compaction notifications can span a turn boundary; the
session checks the remote ID before applying them. Form deadlines cover creation and reads; cleanup
is best effort even when the host responds late. Reloading with a different interface language
opens a fresh peer so asynchronous messages use the selected locale.
Session discovery stops with an error beyond 100 pages or 10,000 scanned entries. Model discovery
groups base rows and effort variants independently of their order.
The prompt response ends streaming before subsequent frames in the same read. Stored assistant
IDs distinguish providers when reasoning text coincides. The terminal observes host frames until
footer disposal so a replaced usage row can receive the cache suffix.
Both successful and failed prompt responses close the stream synchronously. Truncated MCP instruction
updates request a full refresh on the next continuation instead of persisting an incomplete baseline.
Registration requires session context and the host's form creation, lookup and cancellation APIs.
If retiring a managed Plan flag fails, replacement runtimes in the same host treat the saved flag
as unconfirmed and preserve a user-selected Plan.
A terminal response stops new callbacks immediately;
cleanup reports the prompt outcome to the host before cancelling outstanding tools.
Plan filters the advertised tools and checks each dispatch independently, including generic tool
calls. Only macOS advertises ACP writes. Loss of the event stream ends active turns and prevents
new prompts until the plugin reloads. Inline attachment references are bounded before decoding.
Query deadlines include waiting for shared CLI verification. A cancelled waiter leaves the bounded
probe available to other sessions. Repeated session-list cursors fail without returning a partial list.
After a peer exits, pending replies have up to 100 ms to drain. New calls are rejected immediately.
If an undelivered session update appears during that interval, the pending turn fails so its
history cursor cannot advance past missing output.
An interrupted host event stream disables Agyvora menu operations and AGY prompts until reload.
Other providers remain usable. A session closed during executable verification cannot start an ACP process.
When a session lookup completes after a selection change, other providers keep their original
prompt metadata. The stale lookup cannot clear a newer admission queue.
Automatic compaction resolves stored checkpoints outside the shared event loop. A result must
match the current queue, delivery and compaction within one second to restore a folded prompt.
Each turn checks host read permission for `.git/refs/heads` before looking up the branch. A denial
clears the previous environment value. Credential switches immediately close peers and queue grant
revocation. The event stream continues during storage and provider refresh; only the latest live
switch can start catalog discovery after reload.
Runtime modules in the same JavaScript realm share a storage queue per canonical workspace.
Cancellation and `requestTimeoutMs` bound the wait while queued writes keep their order. A stalled
revocation still blocks consent reuse in that workspace across reloads. Other workspaces proceed.
During an upgrade, an unfinished write in the old shared queue has no workspace identifier.
While that queue drains, sessions that require confirmation ask again before using remembered consent.
Manual selection without fork support requires the old queue to be idle before loading.
The runtime saves the previous owner and the selecting chat's link, then checks for legacy
work through both storage writes. Legacy operations queued during the transfer wait for the
writes and any cleanup. Current workspaces retain independent queues. New conversations and
native forks have their own IDs and can proceed.
If the transfer is interrupted, cleanup restores only records that still contain its unique
binding. If either repair fails, the old shared queue stays closed until both records are safe.
This can delay all older operations during a storage outage. The current runtime retries in
workspace order before trusting a chat and also schedules a retry without requiring another
turn. Retries back off from one to thirty seconds. They do not keep the process alive.
Pending repairs survive runtime reloads in the same JavaScript realm, but not a host process
restart. A replacement runtime checks for a repair after earlier storage calls in that
workspace settle. It uses its own storage adapter even if no new turn arrives. If a call never
settles, later writes must wait to avoid overwriting a newer owner. A failed catalog refresh
after commit is retried on the next turn; authentication errors still revoke remembered consent.
For ordinary model variants, the session link records the peer effort before an explicit override.
Default restores that value only when the model and override still match and the peer still offers it.
If storage fails during revocation, the running host retains the project key in memory and retries
revocation before accepting a saved grant. The footer only uses readings since the last workspace move.
Failed chat unlinks remain pending across runtime reloads in the same host, keyed by workspace and
chat. A returning chat must finish removal before resuming, and forks ignore pending links.
Automatic resume checks the conversation binding before and after loading. A transfer to another
chat triggers a fresh conversation with local history or a refusal if the conversation is busy.
Live turns revalidate the binding before sending and before saving a link.

| Area | Responsibility |
| --- | --- |
| `src/plugin` | Host registration, event routing, tool permissions, form and terminal integration, runtime coordination. |
| `src/session` | Session ownership, replay, ACP requests, compaction, display state and reload pool. |
| `src/agents/agy` | Official CLI discovery and trust, model and usage parsing, AGY-specific diagnostics and transport binding. |
| `src/acp` | JSON-RPC framing, request lifecycle, cancellation, timeouts and response dispatch. |
| `src/bridge` | Per-session local MCP channel, tool catalog, stdio worker and cleanup. |
| `src/config` | Supported version policy and validated timing defaults. |
| `src/shared` | Message catalog, text limits, platform primitives, label sanitation and timers. |

Host code assembles the implementation. Shared modules never import business layers. ACP imports
only config and shared utilities. AGY supplies CLI and response diagnostics to the transport. The
session and bridge layers do not import plugin registration. `npm run check` traces local imports
and worker URLs, rejects cycles, invalid dependency directions, unused runtime modules and path case drift.

The host owns tools and permissions. Each live turn binds a specific session, connection and workspace;
late traffic cannot acquire a new turn's authorization. The local IPC worker receives a private channel
key. The official CLI retains its own permission system. Missing optional capabilities use safe fallbacks.
For new agent support first establish the upstream contract and add offline lifecycle and rejection tests.
Only AGY is implemented today.

TypeScript checks the TSX entrypoint and checked JS server/config boundaries with strict mode and
the host's declarations. Other ESM modules use runtime validation and regression tests. Migrate one
boundary at a time with JSDoc and `@ts-check` as external payloads gain explicit validation.
