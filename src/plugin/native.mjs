import { msg, localized } from "../shared/messages.mjs"
import { randomUUID } from "node:crypto"
import {
  agentProfile,
  agentRef,
  attachmentRef,
  backgroundReports,
  compactVisible,
  instructionNotice,
  isAgyDisplay,
  normalizedImageRefs,
  resolveSteerInput,
} from "../session/context.mjs"
import { steeringFits } from "../shared/output.mjs"
import { hostTurn, isAgyThought } from "./turn.mjs"
import { chatTitle } from "../session/display.mjs"
import { checkpoint, summarize } from "../session/compaction.mjs"
import { wakeForm } from "./forms.mjs"

export const providerID = "agy-agent"
const scope = { providerID }
const header = "x-opencode-agy-chat"
const pkg = "aisdk:" + import.meta.url

function menuModel({ id, name, variants = [], presets }, context = 200_000) {
  return {
    id,
    modelID: id,
    providerID,
    name,
    variants: variants.map((id) => ({ id, settings: presets ? {} : { effort: id } })),
    capabilities: { tools: true, input: ["text", "image", "pdf"], output: ["text"] },
    cost: [],
    status: "active",
    enabled: true,
    time: { released: 0 },
    limit: { context, output: 0 },
  }
}

export function sameModel(a, b) {
  return (
    a?.providerID === providerID &&
    b?.providerID === providerID &&
    a.id === b.id &&
    (a.variant ?? "default") === (b.variant ?? "default")
  )
}

// In 2.6.7 foreground automatic compaction can cover the very prompt that
// triggered it. The next context then contains only the checkpoint. Keep
// the resolved trailing admissions on their one-use queue entries; never
// recover text, attachments or permission from a serialized checkpoint.
function captureAdmissions(queue, stored, projected) {
  const cp = stored?.at(-1)
  if (!queue?.size || cp?.type !== "compaction" || cp.status !== "running" || cp.reason !== "auto" || !cp.id) return
  const ids = new Set(projected.filter((m) => m.role === "user").map((m) => m.id))
  for (let i = stored.length - 2; i >= 0; --i) {
    const record = stored[i]
    if (record.type !== "user") break
    const ref = record.metadata?.agyAdmission
    const item = queue.get(record.id)
    if (!item || item.steerFor || !ids.has(record.id) || ref?.messageID !== record.id || ref.token !== item.token) break
    item.compacted = { id: cp.id, index: i, record }
  }
}

// With background compaction OpenCode prepares the summary *before* the
// next question is admitted. Its durable inbox events still carry the
// resolved prompt. Require delivery before the automatic compaction starts.
function observeInbox(queue, type, { inboxID, item, reason }, index, imageDrafts) {
  const row = queue.get(inboxID)
  if (type === "session.inbox.enqueued") {
    const ref = item?.payload?.metadata?.agyAdmission
    const draft = imageDrafts.get(ref)
    if (draft) imageDrafts.delete(ref)
    if (
      row &&
      !row.inbox &&
      !row.steerFor &&
      item?.type === "user" &&
      item.delivery === "queue" &&
      ref?.messageID === inboxID &&
      ref.token === row.token
    ) {
      if (draft && draft.sessionID === row.sessionID && draft.messageID === inboxID) {
        row.fileRefs = normalizedImageRefs(row.fileRefs, draft.prompt?.files, item.payload.files)
      }
      row.inbox = { record: { ...item.payload, type: "user", id: inboxID } }
    }
  } else if (type === "session.inbox.delivered" && row?.inbox) {
    row.inbox.index = index
  } else if (type === "session.compaction.started") {
    for (const entry of queue.values()) {
      if (entry.inbox) entry.inbox.folding = !!entry.inbox.index && reason === "auto"
    }
  }
}

// A fork's first queued prompt is preceded by a separate synthetic step.
// Failing that step would invalidate the real prompt still in the inbox.
async function isForkNotice(ctx, sessionID, last) {
  const text = last?.content?.[0]?.text
  if (last?.role !== "user" || typeof text !== "string" || !text.startsWith("<fork-notice>")) return false
  const chat = await ctx.session.get({ sessionID })
  if (!chat.fork?.sessionID) return false
  const saved = (await ctx.session.context({ sessionID })).at(-1)
  return saved?.type === "synthetic" && saved.description === "Fork notice" && saved.text === text
}

// In a serialized checkpoint the host no longer provides providerExecuted
// or call IDs. Generic tool names alone could belong to a different provider.
function includesDisplay(text) {
  if (typeof text !== "string") return false
  if (/\bagy_(?:plan|tool|usage|view_[a-f0-9]{32})\b/.test(text)) return true
  for (const [, input] of text.matchAll(/^\[Assistant tool call\]: (?:Plan|Activity|Image)\((\{.{0,4096}\})\)\r?$/gm)) {
    try {
      if (JSON.parse(input).source?.providerID === providerID) return true
    } catch {
      /* A truncated tool input is not proof of origin. */
    }
  }
  return false
}

// Provider-executed results live in the *assistant* record. Some other
// providers reject these parts. Strip only our display records from their
// outgoing context; leave the stored transcript and actual host tools intact.
async function omitActivity(ctx, event) {
  if (event.model?.providerID === providerID) return
  // OpenCode 2.6.7 can discard providerMetadata when rebuilding the prompt.
  // After reload or cache eviction, consult the original, attributed records.
  const saved = new Set(),
    otherMessages = new Set(),
    summaries = new Map()
  const wrapped = (m) => m.role === "user" && m.id && m.content?.[0]?.text?.startsWith("<conversation-checkpoint>")
  if (
    event.sessionID &&
    ctx.session.context &&
    event.messages.some(
      (m) =>
        wrapped(m) ||
        (m.role === "assistant" && m.content.some((p) => p.type === "reasoning" && !isAgyThought(undefined, p))),
    )
  ) {
    const wrappers = new Map(event.messages.filter(wrapped).map((m) => [m.id, m.content[0].text]))
    for (const m of await ctx.session.context({ sessionID: event.sessionID })) {
      if (checkpoint(m) && wrappers.has(m.id)) {
        // keepID-based checkpoints may have a reconstructed tail only in
        // the projection. Only trust wrappers matching a stored checkpoint.
        const projected = wrappers.get(m.id)
        const at = projected.indexOf("<recent-context>")
        if (
          m.model?.providerID === providerID ||
          m.metadata?.agySummary ||
          includesDisplay(m.metadata?.recent) ||
          (at >= 0 && includesDisplay(projected.slice(at)))
        )
          summaries.set(m.id, m.summary)
      }
      if (m.type !== "assistant") continue
      if (m.model?.providerID !== providerID) {
        if (m.id && m.model?.providerID) otherMessages.add(m.id)
        continue
      }
      for (const p of m.content) {
        if (p.type === "reasoning" && typeof p.text === "string") saved.add(p.text.trim())
      }
    }
  }
  let changed = false
  const messages = event.messages.flatMap((message) => {
    // Old checkpoints may carry a raw recent-context independently of
    // their summary. Never replay that tail into a different provider.
    if (wrapped(message) && summaries.has(message.id)) {
      const text = summarize([{ role: "summary", text: summaries.get(message.id) }])
      changed = true
      return [
        {
          ...message,
          content: [
            {
              type: "text",
              text: `<conversation-checkpoint>\n<summary>\n${text}\n</summary>\n</conversation-checkpoint>`,
            },
          ],
        },
      ]
    }
    if (message.role !== "assistant" && message.role !== "tool") return [message]
    const other = otherMessages.has(message.id)
    const content = message.content.filter(
      (p) =>
        !isAgyThought(other ? undefined : event.sessionID, p) &&
        !(!other && p.type === "reasoning" && typeof p.text === "string" && saved.has(p.text.trim())) &&
        !((p.type === "tool-call" || p.type === "tool-result") && isAgyDisplay(p)),
    )
    if (content.length === message.content.length) return [message]
    changed = true
    return content.length ? [{ ...message, content }] : []
  })
  if (changed) event.messages = messages
}

export async function registerNative(ctx, runtime, reportToolError) {
  const pending = new Map()
  // The local inbox event carries the original admission object. A copied
  // marker cannot authorize a conversion. Never put draft bytes in the queue.
  const imageDrafts = new WeakMap()
  const checkpoints = new WeakMap()
  const lookups = new WeakMap()
  async function resolveCheckpoint(queue, folded, { sessionID, text }) {
    const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(1000)])
    lookups.set(queue, signal)
    const entries = folded.map((row) => ({ row, inbox: row.inbox, index: row.inbox.index }))
    const rows = await ctx.session.context({ sessionID }, { signal })
    if (signal.aborted || lookups.get(queue) !== signal || pending.get(sessionID) !== queue) return
    const cp = rows.at(-1)
    if (!checkpoint(cp) || cp.reason !== "auto" || cp.summary !== text) return
    for (const { row, inbox, index } of entries) {
      if (queue.get(row.messageID) === row && row.inbox === inbox && inbox.index === index && !row.compacted)
        row.compacted = { id: cp.id, index, record: inbox.record }
    }
    const waiting = checkpoints.get(queue)
    if (waiting?.id === cp.id) waiting.resolve()
  }
  const active = new Map()
  const delivered = new Set()
  let generation = 0
  function remember(reports) {
    for (const row of reports ?? []) delivered.add(row.id)
    while (delivered.size > 1024) delivered.delete(delivered.values().next().value)
  }
  function remove(sessionID, messageID) {
    const queue = pending.get(sessionID)
    queue?.delete(messageID)
    if (!queue?.size) pending.delete(sessionID)
  }
  // Title hooks receive synthesized text without the original message ID.
  // A picker change alone must not release the last AGY input for titling.
  const localTitles = new Map()
  const stop = new AbortController()
  await ctx.integration.transform(
    localized(ctx, (editor) => {
      editor.update(providerID, (entry) => {
        entry.name = "AGY Agent"
      })
      editor.method.update({
        integrationID: providerID,
        method: {
          type: "external",
          id: "agy-login",
          label: msg("external"),
        },
      })
    }),
  )
  await runtime.restoreLimits?.()
  await ctx.provider.transform((editor) => {
    editor.add({
      info: { id: providerID, name: "AGY Agent", activation: "auto", package: pkg },
      sourceConnection: runtime.sourceConnection,
      models: (runtime.catalog ?? [])
        .filter((row) => row.id !== "current")
        .map((row) => menuModel(row, runtime.contextLimit?.(row.id))),
    })
  })
  await ctx.session.hook("context", (event) => omitActivity(ctx, event))
  // Transient requests and compactions have their own transcript hooks.
  await ctx.session.hook("generate", (event) => omitActivity(ctx, event))

  // Later prompt hooks may still edit the text. Keep a one-use reference
  // to the user record, never the SDK's assembled system or tool messages.
  await ctx.session.hook(
    "prompt",
    localized(ctx, async (event) => {
      const { sessionID, messageID, prompt } = event
      if (stop.signal.aborted) {
        if ((await ctx.session.get({ sessionID })).model?.providerID === providerID) throw Error(msg("eventsLost"))
        return
      }
      const queue = pending.get(sessionID) ?? new Map()
      pending.set(sessionID, queue)
      const original = event.metadata
      // Even if interrupted during lookup, this draft must not later look like
      // an ordinary message from a different model in the shared transcript.
      event.metadata = { ...original, agyAdmission: { messageID } }
      const chat = await ctx.session.get({ sessionID })
      if (chat.model?.providerID !== providerID) {
        event.metadata = original
        if (pending.get(sessionID) === queue) {
          pending.delete(sessionID)
          localTitles.delete(sessionID)
        }
        return
      }
      if (stop.signal.aborted) throw Error(msg("eventsLost"))
      if (pending.get(sessionID) !== queue) return
      // Bind an explicit steer to the turn whose native tools are in flight.
      const turn = active.get(sessionID)
      const steerFor =
        event.delivery === "steer" &&
        turn?.canSteer &&
        !prompt.files?.length &&
        !prompt.skills?.length &&
        !prompt.agents?.length &&
        typeof prompt.text === "string" &&
        prompt.text.trim() &&
        steeringFits([prompt.text])
          ? turn.item.token
          : undefined
      if (!steerFor) event.delivery = "queue"
      if (!localTitles.has(sessionID)) localTitles.set(sessionID, chatTitle(sessionID, prompt.text))
      const token = randomUUID()
      const agents = (prompt.agents ?? []).map(agentRef)
      const skills = (prompt.skills ?? []).map((s) => s.id)
      const fileRefs = (prompt.files ?? []).map(attachmentRef)
      const supported =
        agents.every(Boolean) && skills.every((id) => typeof id === "string" && id) && fileRefs.every(Boolean)
      event.metadata = { ...event.metadata, agyAdmission: { messageID, token } }
      if (supported && fileRefs.some((ref) => ref.mime?.startsWith("image/"))) {
        imageDrafts.set(event.metadata.agyAdmission, event)
      }
      queue.set(messageID, {
        sessionID,
        messageID,
        token,
        fileRefs,
        agents,
        skills,
        supported,
        steerFor,
        cwd: chat.location.directory,
        model: chat.model,
        agent: chat.agent,
        parent: chat.parentID,
      })
    }),
  )
  await ctx.session.hook(
    "context",
    localized(ctx, async (event) => {
      // Register the queue before any lookup. A connection change, interruption
      // or session switch invalidates it; a late lookup may never reinstall it.
      const epoch = generation
      const queue = pending.get(event.sessionID) ?? new Map()
      pending.set(event.sessionID, queue)
      const validate = () => {
        if (stop.signal.aborted || generation !== epoch || pending.get(event.sessionID) !== queue) {
          throw Error(msg("oldInput"))
        }
      }
      const admissions = event.messages.flatMap((message) => {
        const ref = message.metadata?.agyAdmission
        const item = ref && queue?.get(ref.messageID)
        return item && message.role === "user" && item.token === ref.token ? [item] : []
      })
      let item = admissions.at(-1)
      const turn = active.get(event.sessionID)
      const last = event.messages.findLast((message) => !instructionNotice(message))
      if (!turn && !item && queue.size && last?.role === "user" && last.id) {
        const cp = (await ctx.session.context({ sessionID: event.sessionID })).at(-1)
        validate()
        if (checkpoint(cp) && cp.reason === "auto" && cp.id === last.id) {
          if (![...queue.values()].some((row) => row.compacted?.id === cp.id)) {
            // The hook and the ordered event stream run independently. Bound
            // the wait; missing delivery evidence must never release a prompt.
            let timer
            const waiting = Promise.withResolvers()
            checkpoints.set(queue, { id: cp.id, ...waiting })
            try {
              timer = setTimeout(waiting.resolve, 1000)
              await waiting.promise
            } finally {
              clearTimeout(timer)
              if (checkpoints.get(queue)?.promise === waiting.promise) checkpoints.delete(queue)
            }
            validate()
          }
          const folded = [...queue.values()].filter((row) => row.compacted?.id === cp.id)
          admissions.push(...folded.sort((a, b) => a.compacted.index - b.compacted.index))
          item = admissions.at(-1)
        }
      }
      const reports = await backgroundReports(ctx, event, delivered)
      validate()
      if (!turn && !item && reports.length) {
        const chat = await ctx.session.get({ sessionID: event.sessionID })
        validate()
        item = {
          sessionID: event.sessionID,
          messageID: reports.at(-1).id,
          token: randomUUID(),
          cwd: chat.location.directory,
          model: chat.model,
          agent: chat.agent,
          parent: chat.parentID,
          supported: true,
        }
        queue.set(item.messageID, item)
      }
      let token = "blocked"
      if (turn && item) {
        let resume
        if (
          turn.canSteer &&
          sameModel(turn.item.model, event.model) &&
          turn.item.agent === event.agent &&
          admissions.every(
            (a) =>
              a.steerFor === turn.item.token &&
              a.supported &&
              sameModel(a.model, event.model) &&
              a.agent === event.agent &&
              a.parent === turn.item.parent &&
              a.cwd === turn.item.cwd,
          )
        ) {
          try {
            const live = await ctx.session.get({ sessionID: event.sessionID })
            const stored = await ctx.session.context({ sessionID: event.sessionID })
            validate()
            const steered = admissions.map((a) => resolveSteerInput(stored, a))
            const ids = new Set(steered.map((row) => row.messageID))
            const ordered = stored.filter((m) => ids.has(m.id))
            if (
              active.get(event.sessionID) === turn &&
              turn.canSteer &&
              sameModel(live.model, item.model) &&
              live.agent === item.agent &&
              live.parentID === item.parent &&
              live.location.directory === item.cwd &&
              ordered.length === admissions.length &&
              admissions.every((a, i) => queue.get(a.messageID) === a && ordered[i].id === a.messageID) &&
              steeringFits(
                steered.map((row) => row.text),
                reports,
              )
            ) {
              resume = turn.match(event.messages, event.tools, reports, steered)
            }
          } catch {
            validate()
          }
        }
        if (resume) token = resume
        else {
          turn.abort()
          for (const admission of admissions) remove(event.sessionID, admission.messageID)
          token = "batch"
        }
      } else if (turn) {
        const resume =
          sameModel(turn.item.model, event.model) &&
          event.agent === turn.item.agent &&
          turn.match(event.messages, event.tools, reports)
        if (resume) token = resume
        else turn.abort()
      } else if (!item && (await isForkNotice(ctx, event.sessionID, last))) {
        token = "fork-notice"
      } else if (
        admissions.some(
          (a) =>
            !sameModel(a.model, event.model) ||
            a.agent !== event.agent ||
            a.parent !== item.parent ||
            a.cwd !== item.cwd,
        )
      ) {
        for (const { messageID } of admissions) remove(event.sessionID, messageID)
      } else if (
        item &&
        (last?.metadata?.agyAdmission?.token === item.token ||
          (item.compacted && item.compacted.id === last?.id) ||
          reports.length) &&
        sameModel(item.model, event.model) &&
        event.agent === item.agent
      ) {
        token = item.token
        item.tools = event.tools
        item.reports = reports
        item.earlier = admissions.slice(0, -1)
        for (const prior of item.earlier) remove(event.sessionID, prior.messageID)
        Object.assign(item, await agentProfile(ctx, event))
        validate()
      }
      event.system = []
      event.messages = [{ role: "user", content: [{ type: "text", text: token }] }]
    }),
    scope,
  )
  await ctx.session.hook(
    "model.request",
    (event) => {
      event.headers[header] = event.kind === "primary" ? event.sessionID : ""
    },
    scope,
  )
  await ctx.session.hook(
    "retry",
    (event) => {
      event.decision = { retry: false }
    },
    scope,
  )
  for (const name of ["title", "compaction"]) {
    await ctx.session.hook(
      name,
      localized(ctx, async (event) => {
        const localTitle = name === "title" && localTitles.has(event.sessionID)
        if (
          !localTitle &&
          event.model.providerID !== providerID &&
          (await ctx.session.get({ sessionID: event.sessionID })).model?.providerID !== providerID
        ) {
          if (name === "compaction") return omitActivity(ctx, event)
          return
        }
        if (name === "title") {
          event.result = localTitles.get(event.sessionID) ?? chatTitle(event.sessionID)
          return
        }
        const queue = pending.get(event.sessionID)
        const stored = await ctx.session.context?.({ sessionID: event.sessionID })
        if (queue && queue === pending.get(event.sessionID) && !active.has(event.sessionID)) {
          captureAdmissions(queue, stored, event.messages)
        }
        // OpenCode otherwise reconstructs unfiltered user/tool text after
        // the hook, including the input that triggered auto compaction.
        event.result = { summary: compactVisible(event.messages, stored), metadata: { keepID: null, agySummary: 1 } }
      }),
    )
  }
  await ctx.aisdk.hook(
    "sdk",
    (event) => {
      event.sdk = {
        languageModel: (modelID) => ({
          provider: providerID,
          modelId: modelID,
          specificationVersion: "v3",
          supportedUrls: {},
          doGenerate: localized(ctx, async () => {
            throw new Error(msg("generate"))
          }),
          doStream: localized(ctx, async ({ headers, prompt, abortSignal }) => {
            if (stop.signal.aborted) throw Error(msg("eventsLost"))
            const sessionID = headers?.[header]
            const token = prompt?.at(-1)?.content?.at(-1)?.text
            if (sessionID && token === "fork-notice") {
              const notice = hostTurn({}, () => {})
              return notice.stream(abortSignal, async ({ host }) => {
                host.activity({ kind: "tool", toolKind: "other", title: msg("forked") })("completed")
              })
            }
            if (sessionID && token === "batch") throw new Error(msg("batch"))
            const current = active.get(sessionID)
            if (current && token && current.ticket === token && current.item.model.id === modelID) {
              return current.stream(abortSignal)
            }
            const item = Array.from(pending.get(sessionID)?.values() ?? []).find((row) => row.token === token)
            if (!item || item.model.id !== modelID) {
              throw new Error(msg("noTask"))
            }
            remove(sessionID, item.messageID)
            abortSignal?.throwIfAborted()
            stop.signal.throwIfAborted()
            if (active.has(sessionID)) throw new Error(msg("wait"))
            const turn = hostTurn(
              item,
              () => {
                if (active.get(sessionID) === turn) active.delete(sessionID)
              },
              (error) => {
                if (active.get(sessionID) === turn) {
                  void ctx.session.interrupt?.({ sessionID, resume: false }).catch(() => {})
                  if (error) void reportToolError?.(sessionID, error).catch(() => {})
                }
              },
              remember,
              (rows) => {
                if (active.get(sessionID) !== turn) return
                for (const row of rows) remove(sessionID, row.messageID)
                void runtime.advanceCursor?.(sessionID, rows.at(-1).messageID)?.catch(() => {})
              },
            )
            active.set(sessionID, turn)
            return turn.stream(abortSignal, async ({ signal, emit, thought, host }) => {
              const chat = await ctx.session.get({ sessionID })
              signal.throwIfAborted()
              if (
                chat.parentID !== item.parent ||
                chat.agent !== item.agent ||
                chat.location.directory !== item.cwd ||
                item.cwd !== ctx.location.directory ||
                !sameModel(item.model, chat.model)
              )
                throw new Error(msg("identity"))
              if (!item.supported || item.earlier.some((a) => !a.supported)) throw new Error(msg("validInput"))
              const completed = await runtime.turn({
                ...item,
                signal,
                emit,
                thought,
                host,
                deliveredReports: delivered,
              })
              if (completed !== false && !signal.aborted) remember(item.reports)
            })
          }),
        }),
      }
    },
    scope,
  )

  // Older hosts may not expose the optional idle hook. The runtime also
  // has a normal inactivity timer in that case.
  try {
    await ctx.session.hook("experimental.idle", (event) => {
      if (Array.isArray(event.background) && !event.background.length) runtime.retireChild?.(event.sessionID)
    })
  } catch {}

  // The 2.6.7 AI SDK bridge does not pass an AbortSignal while awaiting a
  // streamed chunk. The native interrupt event also cancels a waiting form.
  const types = [
    "session.deleted",
    "session.moved",
    "session.archived",
    "session.execution.interrupted",
    "session.execution.failed",
    "session.model.selected",
    "session.agent.selected",
    "session.inbox.cancelled",
    "credential.switched",
    "session.inbox.enqueued",
    "session.inbox.delivered",
    "session.compaction.started",
    "session.compaction.ended",
    "session.compaction.failed",
    "session.tool.progress",
    "permission.asked",
    "form.replied",
    "form.cancelled",
  ]
  async function changeConnection(epoch) {
    try {
      // The runtime closes peers and queues revocation before its first await.
      await runtime.connectionChanged?.()
    } catch {
      if (!stop.signal.aborted && generation === epoch) runtime.close()
    }
  }
  void (async () => {
    let index = 0
    for await (const event of ctx.event.subscribe({ types, signal: stop.signal })) {
      if (event.type === "credential.switched") {
        if (event.data.integrationID === providerID) {
          generation++
          pending.clear()
          localTitles.clear()
          for (const owner of active.values()) owner.abort()
          void changeConnection(generation)
        }
        continue
      }
      const { sessionID } = event.data
      if (event.type === "form.replied" || event.type === "form.cancelled") {
        wakeForm(ctx, event.data)
        continue
      }
      if (event.type === "permission.asked") {
        runtime.permissionAsked?.(event.data)
        continue
      }
      if (event.type === "session.tool.progress") {
        active.get(sessionID)?.progress(event.data)
        continue
      }
      if (event.type === "session.inbox.cancelled") {
        remove(sessionID, event.data.inboxID)
        continue
      }
      if (event.type.startsWith("session.inbox.") || event.type.startsWith("session.compaction.")) {
        const queue = pending.get(sessionID)
        if (!queue?.size) continue
        if (event.type.startsWith("session.compaction.")) lookups.delete(queue)
        observeInbox(queue, event.type, event.data, ++index, imageDrafts)
        if (event.type === "session.compaction.ended" || event.type === "session.compaction.failed") {
          const folded = [...queue.values()].filter((row) => row.inbox?.folding && !row.compacted)
          for (const row of folded) row.inbox.folding = false
          if (folded.length && event.type === "session.compaction.ended" && event.data.reason === "auto") {
            // A slow host lookup must not block unrelated lifecycle events.
            void resolveCheckpoint(queue, folded, event.data).catch(() => {})
          }
        }
        continue
      }
      const interrupted = event.type === "session.execution.interrupted" || event.type === "session.execution.failed"
      // Invalidate any in-flight lookup. A validated steer is still a user
      // message until a successful write to the owning MCP socket.
      const retained = interrupted && Array.from(pending.get(sessionID) ?? []).filter(([, row]) => row.steerFor)
      if (retained?.length) pending.set(sessionID, new Map(retained))
      else pending.delete(sessionID)
      const turn = active.get(sessionID)
      if (interrupted) turn?.interrupted()
      else turn?.abort()
      if (["session.deleted", "session.moved", "session.archived"].includes(event.type)) {
        localTitles.delete(sessionID)
        runtime.close(sessionID)
        // unlink queues storage work synchronously behind grantIO. Keep the
        // event stream responsive; resume retries failed removals in order.
        try {
          void runtime.unlink?.(sessionID)?.catch(() => {})
        } catch {}
      } else runtime.interrupt?.(sessionID)
      if (event.type === "session.model.selected" && event.data.model?.providerID === providerID) {
        void runtime.warm?.(sessionID)?.catch(() => {})
      }
    }
  })()
    .then(
      () => dispose(false),
      () => dispose(false),
    )
    .catch(() => {})
  // Leave the integration available for /connect while the catalog loads.
  void runtime.start?.().catch(() => {})
  return () => dispose(true)
  function dispose(reload) {
    if (stop.signal.aborted) return
    stop.abort()
    for (const turn of active.values()) turn.abort()
    pending.clear()
    delivered.clear()
    localTitles.clear()
    if (reload && runtime.suspend) runtime.suspend()
    else if (runtime.disable) runtime.disable()
    else runtime.close()
  }
}
