import { msg } from "../shared/messages.mjs"
import { createHash, randomUUID } from "node:crypto"
import { deadline } from "../shared/deadline.mjs"
import { historyLimit, instructionChange, instructionUpdates } from "../session/context.mjs"

const thoughtMetadata = { "agy-agent": { thought: true } }
// Some host conversions drop provider metadata. Keep only bounded, chat-scoped
// fingerprints for those parts, never a second copy of the transcript.
const thoughts = new Set()
function fingerprint(sessionID, text) {
  return createHash("sha256").update(sessionID).update("\0").update(text.trim()).digest("hex")
}
function recordThought(sessionID, text) {
  if (!sessionID || !text) return
  const key = fingerprint(sessionID, text)
  thoughts.delete(key)
  thoughts.add(key)
  if (thoughts.size > 512) thoughts.delete(thoughts.values().next().value)
}
export function isAgyThought(sessionID, part) {
  if (part.type !== "reasoning") return false
  return (
    [part.metadata, part.providerMetadata, part.providerOptions].some((m) => m?.["agy-agent"]?.thought === true) ||
    (sessionID && typeof part.text === "string" && thoughts.has(fingerprint(sessionID, part.text)))
  )
}

// Display-only records have a separate ID space and never take a continuation
// ticket. Only fixed fields are projected into the saved OpenCode transcript.
function record(info) {
  // OpenCode's serialized recent context keeps inputs but drops tool IDs.
  // A nested source survives there without becoming an inline tool label.
  const source = { providerID: "agy-agent" }
  if (info.kind === "plan") {
    const { completed, total, step, summary } = info
    return { name: "Plan", input: { progress: `${completed}/${total}`, ...(step && { step }), source }, summary }
  }
  if (info.kind === "tool") {
    const { title, path } = info
    return { name: "Activity", input: { title, path, source }, summary: title }
  }
}

// OpenCode 2.7 uses the SDK's input + output as the compaction baseline.
// A turn can process the same history many times. Reuse a breakdown only
// when it describes the measured window; otherwise send just the occupancy.
function windowUsage(window, lastCall) {
  const split =
    lastCall && (!window || window.used === lastCall.inputTokens + lastCall.outputTokens) ? lastCall : undefined
  const cacheRead = split?.cachedReadTokens,
    cacheWrite = split?.cachedWriteTokens
  // The adapter records noCache + cacheRead + cacheWrite, ignoring total on
  // its own. With no matching split, put the entire window in one component.
  const total = split?.inputTokens ?? window?.used
  const noCache = total === undefined ? undefined : total - (cacheRead ?? 0) - (cacheWrite ?? 0)
  return {
    inputTokens: { total, noCache, cacheRead, cacheWrite },
    outputTokens: { total: split?.outputTokens, reasoning: split?.thoughtTokens },
  }
}

// One OpenCode step can start several independent tools. The first call
// opens a fixed window; calls arriving after dispatch wait for the next step.
const batchMs = 12
function boundedAnswers(ids) {
  return ids.length <= historyLimit ? ids : [ids[0], ...ids.slice(1 - historyLimit)]
}

const completedImage = (row) => row.source === "generate_image" && row.state === "completed"

export function hostTurn(item, dispose, interrupt, onReports, onSteered) {
  const owner = new AbortController()
  const { signal } = owner
  let output,
    ticket,
    timer,
    flushTimer,
    size = 0,
    ended = false
  const queued = [],
    waiting = new Map()
  const buffered = []
  // OpenCode retains finish metadata across forks. Ordinary prompts need
  // only their IDs. An input folded away by auto compaction has no row
  // left in context, so its successful answer carries a bounded excerpt.
  let answeredMessageIDs = boundedAnswers([...(item.earlier ?? []), item].map((row) => row.messageID).filter(Boolean))
  const host = {
    get answeredMessageIDs() {
      return answeredMessageIDs
    },
    tools: item.tools,
    imageReports: (item.reports ?? []).filter(completedImage),
    preview(files) {
      if (files.length && !ended && !signal.aborted) output?.preview(files)
    },
    instructionState: instructionChange(item.dynamicInstructions).state,
    activity(info) {
      if (ended || signal.aborted) return
      if (output) return output.activity(info)
      // Preserve the order of sanitized activity, text and reasoning even
      // while OpenCode owns the stream for a batch of native tool calls.
      if (waiting.size)
        return (status, detail) => {
          if (status === "completed" || status === "failed") push("activity", { info, status, detail })
        }
    },
    failTool(error) {
      // The tool-call step is already closed. Stop the host tool before
      // generic bridge cleanup discards the reason for the failure.
      if (waiting.size || queued.length) stop({ cancel: true, error })
    },
    async call(name, input, taskSignal) {
      signal.throwIfAborted()
      taskSignal?.throwIfAborted()
      if (ended || !Object.hasOwn(host.tools, name)) throw Error(msg("toolUnavailable"))
      const id = "agy_" + randomUUID().replaceAll("-", "")
      const result = Promise.withResolvers()
      const call = { type: "tool-call", toolCallId: id, toolName: name, input: JSON.stringify(input) }
      const cancel = () => abort()
      taskSignal?.addEventListener("abort", cancel, { once: true })
      queued.push({ call, result, detach: () => taskSignal?.removeEventListener("abort", cancel) })
      schedule()
      return result.promise
    },
  }
  function push(kind, value) {
    if (!value || ended || signal.aborted) return
    if (output && kind === "activity") output.activity(value.info)?.(value.status, value.detail)
    else if (output) output.chunk(kind, value)
    else if ((size += kind === "activity" ? JSON.stringify(value).length : value.length) <= 64_000)
      buffered.push([kind, value])
    else abort()
  }
  const emit = (text) => push("text", text)
  const thought = (text) => push("reasoning", text)
  function schedule() {
    if (!output || !queued.length || flushTimer) return
    flushTimer = setTimeout(flush, batchMs)
    flushTimer.unref?.()
  }
  function flush() {
    flushTimer = undefined
    if (ended || !output) return
    for (const entry of queued.splice(0)) {
      const { toolCallId, toolName } = entry.call
      if (!Object.hasOwn(host.tools, toolName)) {
        entry.detach()
        entry.result.reject(Error(msg("toolUnavailable")))
      } else waiting.set(toolCallId, entry)
    }
    if (!waiting.size) return
    timer = deadline(15, 60, abort)
    host.onStep?.()
    finishStep(Array.from(waiting.values(), (entry) => entry.call))
  }
  function finishStep(calls, error) {
    const step = output
    output = undefined
    step?.finish(calls, error)
  }
  function stop({ cancel = false, hostStopped = false, error } = {}) {
    if (ended) return
    ended = true
    clearTimeout(flushTimer)
    timer?.stop()
    // The closed provider stream does not own the running host tool fibers.
    if (waiting.size && (!ticket || error) && !hostStopped) interrupt?.(error)
    for (const entry of [...waiting.values(), ...queued]) {
      entry.detach()
      entry.result.reject(error ?? Error(msg("toolStopped")))
    }
    waiting.clear()
    queued.length = 0
    if (cancel) owner.abort()
    finishStep(undefined, error)
    dispose()
  }
  function abort() {
    stop({ cancel: true })
  }
  function progress({ id, metadata }) {
    if (ticket || !waiting.has(id) || !metadata || !Object.keys(metadata).length) return
    if (timer.progress(metadata, id)) host.onProgress?.()
  }
  function match(messages, tools, reports = [], steered = []) {
    if (!waiting.size || ticket || ended) return
    const results = new Map()
    for (const message of messages) {
      if (message.role !== "tool") continue
      for (const part of message.content) {
        if (part.type !== "tool-result" || !waiting.has(part.id)) continue
        if (
          results.has(part.id) ||
          part.name !== waiting.get(part.id).call.toolName ||
          part.running ||
          part.providerExecuted ||
          !part.result
        )
          return
        results.set(part.id, part.result)
      }
    }
    if (results.size !== waiting.size) return
    host.tools = tools
    host.onToolsChanged?.()
    for (const [id, entry] of waiting) entry.reply = results.get(id)
    const instructions = instructionChange(instructionUpdates(messages), host.instructionState)
    if (reports.length || instructions.patch || steered.length) {
      const recipient = [...waiting.values()].find((e) => e.reply.type !== "error") ?? waiting.values().next().value
      // Resolving the Promise merely starts dispatch validation. Commit
      // updates only once the response has left the owning MCP socket.
      let sent = false
      recipient.reply = {
        ...recipient.reply,
        ...instructions.patch,
        ...(reports.length && { reports }),
        ...(steered.length && { userMessages: steered.map((row) => row.text) }),
        delivered({ dynamicInstructionsTruncated } = {}) {
          if (sent || ended || signal.aborted) return
          sent = true
          if (instructions.patch)
            host.instructionState = dynamicInstructionsTruncated
              ? { resetDynamicInstructions: true }
              : instructions.state
          if (reports.length) {
            host.imageReports.push(...reports.filter(completedImage))
            onReports?.(reports)
          }
          if (steered.length) {
            answeredMessageIDs = boundedAnswers(answeredMessageIDs.concat(steered.map((row) => row.messageID)))
            onSteered?.(steered)
          }
        },
      }
    }
    ticket = randomUUID()
    return ticket
  }
  function stream(abortSignal, start) {
    signal.throwIfAborted()
    abortSignal?.throwIfAborted()
    const open = new Set()
    const stream = new ReadableStream({
      start(controller) {
        let block,
          sequence = 0,
          visible = false
        const write = (part) => controller.enqueue(part)
        function endBlock() {
          if (!block) return
          if (block.kind === "reasoning") recordThought(item.sessionID, block.text)
          write({ type: `${block.kind}-end`, ...block.info })
          block = undefined
        }
        function display(toolName, input) {
          visible = true
          const tool = { toolCallId: "agy_view_" + randomUUID().replaceAll("-", ""), toolName, providerExecuted: true }
          endBlock()
          write({ type: "tool-call", ...tool, input: JSON.stringify(input) })
          return tool
        }
        abortSignal?.addEventListener("abort", abort, { once: true })
        write({ type: "stream-start", warnings: [] })
        output = {
          chunk(kind, delta) {
            if (kind === "text" && /\S/.test(delta)) visible = true
            if (block?.kind !== kind) {
              endBlock()
              const info =
                kind === "reasoning"
                  ? { id: `thought-${++sequence}`, providerMetadata: thoughtMetadata }
                  : { id: `answer-${++sequence}` }
              block = { kind, info, text: "" }
              write({ type: `${kind}-start`, ...info })
            }
            if (kind === "reasoning") block.text += delta
            write({ type: `${kind}-delta`, ...block.info, delta })
          },
          // A typed content result gives the host its native viewer. No tool
          // is requested from OpenCode or the ACP peer for this display.
          preview(files) {
            const tool = display("Image", { source: { providerID: "agy-agent" } })
            write({ type: "tool-result", ...tool, result: { type: "content", value: files } })
          },
          activity(info) {
            const row = record(info)
            if (!row) return
            const tool = display(row.name, row.input)
            const end = (status, detail) => {
              if (!open.delete(end)) return
              endBlock()
              const handoff = status === "handoff" && info.kind === "tool"
              const state = handoff
                ? msg("handoff")
                : status === "completed"
                  ? msg("completed")
                  : status === "failed"
                    ? msg("failed")
                    : msg("interrupted")
              const extra = info.kind === "tool" && detail ? `\n${detail}` : ""
              const result = info.kind === "plan" ? row.summary : `${row.summary} · ${state}${extra}`
              write({ type: "tool-result", ...tool, result, isError: !handoff && status !== "completed" })
            }
            open.add(end)
            return end
          },
          finish(calls, error) {
            abortSignal?.removeEventListener("abort", abort)
            // OpenCode retries a stop with neither nonblank text nor tools,
            // even after the previous step has already executed the tool.
            if (!visible && !calls && !error && !signal.aborted) {
              this.activity({ kind: "tool", title: msg("noBody") })("completed")
            }
            for (const end of open) end(calls && !error ? "handoff" : "interrupted")
            endBlock()
            if (error) {
              write({ type: "error", error })
              controller.close()
              return
            }
            for (const call of calls ?? []) write(call)
            const completed = !calls && !signal.aborted
            write({
              type: "finish",
              finishReason: { unified: calls ? "tool-calls" : "stop" },
              ...(completed &&
                answeredMessageIDs.length && {
                  providerMetadata: {
                    "agy-agent": {
                      answeredMessageIDs,
                      ...(host.contextWindow && { contextWindow: host.contextWindow }),
                      ...(host.turnUsage && { turnUsage: host.turnUsage }),
                      ...(host.foldedInput && { foldedInput: host.foldedInput }),
                    },
                  },
                }),
              usage: completed ? windowUsage(host.contextWindow, host.lastCall) : windowUsage(),
            })
            controller.close()
          },
        }
        if (start) {
          void start({ signal, emit, thought, host }).then(
            () => stop(),
            (error) => {
              stop({ error: error instanceof Error ? error : new Error(msg("failedRequest")) })
            },
          )
        } else {
          timer.stop()
          ticket = undefined
          host.onProgress?.()
          for (const [kind, text] of buffered) push(kind, text)
          buffered.length = size = 0
          for (const entry of waiting.values()) {
            entry.detach()
            entry.result.resolve(entry.reply)
          }
          waiting.clear()
          schedule()
        }
      },
      cancel() {
        abortSignal?.removeEventListener("abort", abort)
        open.clear()
        output = undefined
        abort()
      },
    })
    return { stream }
  }
  return {
    item,
    match,
    stream,
    progress,
    abort,
    interrupted: () => stop({ cancel: true, hostStopped: true }),
    get canSteer() {
      return Boolean(waiting.size && !ticket && !ended && !signal.aborted)
    },
    get ticket() {
      return ticket
    },
  }
}
