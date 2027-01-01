# Agyvora changelog

## 1.0.0

Initial MIT-licensed distribution for OpenCode V2 using the official AGY CLI.

- Install from npm with `opencode plugin add opencode-agyvora@1.0.0` or use a verified GitHub archive.
- Select the `agy-agent` provider for streaming replies, attachments, session continuity and host tools.
- Use `/agy` for help, status, diagnostics and quota commands in English or Simplified Chinese.
- Verify the official executable and check compatibility on macOS, Linux and Windows.
- Keep ACP callbacks bound to their originating turn and limit how long interactive forms can wait.
- Show cache usage in the selected interface language and bound session discovery.
- Keep streamed text within its prompt and preserve provider attribution when switching models.
- Enforce CLI probe deadlines and resend incomplete instruction updates.
- Check host session context support at startup and localize fallback session titles.
- Restrict the Plan bridge to read-only operations and use host editing on Linux and Windows.
- Bound cold catalog queries and reject incomplete session lists with repeated cursors.
- Drain final replies on CLI exit, reject incomplete output and stop session operations when host events end.
- Isolate host event interruptions to AGY and cancel pending startup when a session closes.
- Clear branch metadata when host read permission is denied in Build or Plan.
- Keep interrupts, session deletion and event stream shutdown responsive during credential changes.
- Order project consent checks behind pending revocations across module reloads.
- Restore the previous peer effort when returning to Default in a live or resumed conversation.
- Retry failed project revocations before reusing consent and clear footer readings on workspace moves.
- Retry failed chat unlinks after a runtime reload before loading the previous ACP conversation.
- Preserve user-selected Plan after failed ownership updates and require host form APIs at registration.
- Recheck the verified CLI file identity after preparing ACP launches and inventory queries.
- Prevent automatic resume from using a conversation transferred to another chat.
- Apply same-session configuration and compaction updates across prompt boundaries.
- Isolate project storage queues by workspace and bound waits without releasing unfinished writes.
- Prevent a delayed write during an upgrade from invalidating a newly accepted conversation transfer.
- Restore both chats after an interrupted transfer and retry failed cleanup before resuming.
- Keep older runtimes from reading a refused transfer while storage recovers.
- Resume interrupted transfer cleanup on reload even if the previous storage adapter stops working.
- Preserve other providers' prompt metadata across session selection changes.
- Keep session lifecycle events responsive during automatic compaction.
- Read installation, project consent and data handling guidance in six languages.
