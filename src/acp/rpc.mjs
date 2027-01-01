import { constants as osConstants } from "node:os"
import { requirePipes } from "../shared/node-runtime.mjs"
import { msg } from "../shared/messages.mjs"
import { deadline } from "../shared/deadline.mjs"
import { frameReader } from "./frames.mjs"
import { timings } from "../config/options.mjs"

const allowed = new Set([
  "initialize",
  "session/new",
  "session/load",
  "session/resume",
  "session/fork",
  "session/list",
  "session/set_config_option",
  "session/prompt",
  "session/close",
])
const cancelled = { outcome: "cancelled" }

export class Rpc {
  #next = 0
  #pending = new Map()
  #closed = false
  #exited = false
  #killTimer
  #eof
  #drain
  #exitFailure
  #lifetime = new AbortController()

  get signal() {
    return this.#lifetime.signal
  }

  constructor(child, handlers, diagnostics, timing = timings()) {
    this.timing = timing
    this.diagnostics = diagnostics
    requirePipes(child)
    this.child = child
    this.cliVersion = child.cliVersion
    this.handlers = handlers
    const lost = () => this.close(new Error(msg("lost")))
    child.once("error", (error) => this.close(this.diagnostics.cliFailure(error, "launch")))
    const exited = (code, signal) => {
      this.#exited = true
      clearTimeout(this.#killTimer)
      const reason = Number.isInteger(code)
        ? msg("exitCode", code)
        : typeof signal === "string" && Object.hasOwn(osConstants.signals, signal)
          ? signal
          : undefined
      const failure = new Error(reason ? msg("exit", reason) : msg("lost"))
      if (this.#closed) return
      if (this.#eof || !this.#pending.size || child.stdout.readableEnded) return this.close(failure)
      // Node can report exit before buffered stdout is delivered. Revoke access
      // now and accept only responses for requests that were already sent.
      this.#exitFailure = failure
      this.#drain = setTimeout(() => this.close(failure), 100)
      this.#lifetime.abort()
    }
    child.once("exit", exited)
    child.once("close", (code, signal) => {
      if (!this.#exited) exited(code, signal)
      if (this.#exitFailure) this.close(this.#exitFailure)
    })
    child.stdin.on("error", lost)
    child.stdout.on("error", lost)
    // Revoke callbacks now. Only the diagnostic waits for a possible exit code.
    const eof = () => {
      if (this.#closed || this.#eof) return
      if (this.#exitFailure) return this.close(this.#exitFailure)
      this.#eof = setTimeout(lost, 50)
      this.#lifetime.abort()
    }
    child.stdout.once("end", eof)
    child.stdout.once("close", eof)
    child.stdout.on(
      "data",
      frameReader(
        (line, owner) => {
          if (this.#closed || this.#eof) return false
          if (!line.trim()) return
          try {
            this.#receive(JSON.parse(line), owner)
          } catch {
            this.close(new Error(msg("malformed")))
          }
          return !this.#closed
        },
        () => this.close(new Error(msg("frame"))),
        handlers.owner,
      ),
    )
  }

  async request(method, params, apply, onError) {
    if (this.#closed || this.#exited || this.#eof || !allowed.has(method)) throw new Error(msg("unavailable"))
    const id = ++this.#next
    return new Promise((resolve, reject) => {
      const task = method === "session/prompt" && params.prompt?.[0]?.text !== "/usage"
      const { taskIdleMs, taskTimeoutMs, requestTimeoutMs } = this.timing
      const timer = deadline(
        (task ? taskIdleMs : requestTimeoutMs) / 60_000,
        (task ? taskTimeoutMs : requestTimeoutMs) / 60_000,
        (reason) => this.close(new Error(msg("elapsed", reason))),
      )
      this.#pending.set(id, { resolve, reject, timer, apply, onError, sessionId: task ? params.sessionId : undefined })
      this.#write({ id, method, params })
    })
  }

  progress(sessionId, update) {
    if (!sessionId) return
    for (const call of this.#pending.values()) {
      if (sessionId !== call.sessionId) continue
      if (update === undefined) {
        call.timer.progress()
        continue
      }
      const type = update.sessionUpdate
      if (type === "agent_message_chunk" || type === "agent_thought_chunk") {
        if (update.content?.type === "text" && typeof update.content.text === "string" && update.content.text) {
          call.timer.progress()
        }
      } else if (
        (type === "tool_call" || type === "tool_call_update") &&
        typeof update.toolCallId === "string" &&
        update.toolCallId.trim() &&
        (update.status || update.title || update.content?.length || update.rawOutput != null)
      ) {
        const { title, status, content, rawOutput } = update
        call.timer.progress({ title, status, content, rawOutput }, `tool:${update.toolCallId}`)
      } else if (type === "plan" && Array.isArray(update.entries) && update.entries.length) {
        call.timer.progress(update.entries)
      }
    }
  }

  notify(method, params) {
    if (method === "session/cancel") this.#write({ method, params })
  }

  #write(frame) {
    if (this.#closed || this.#exited || this.#eof) return
    try {
      this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n")
    } catch {
      this.close(new Error(msg("pipe")))
    }
  }

  async #file(id, method, params) {
    this.progress(params?.sessionId)
    try {
      const result = await this.handlers.fs(method, params)
      this.#write({ id, result })
    } catch (error) {
      const invalid = error?.code === -32602
      const storage = method === "fs/write_text_file" && error?.code === -32603
      this.#write({
        id,
        error: {
          code: invalid ? -32602 : storage ? -32603 : -32000,
          message: invalid ? "Invalid file request" : storage ? "File write failed" : "File access denied",
        },
      })
    }
  }

  #callback({ id, method, params }, owner) {
    if (owner !== this.handlers.owner?.()) {
      if (id !== undefined) this.#write({ id, error: { code: -32000, message: "Inactive turn" } })
      // Session.update checks the session ID. These notifications remain valid
      // across turns, but cannot advance the new turn's idle deadline.
      else if (
        method === "session/update" &&
        ["config_option_update", "compaction_update"].includes(params?.update?.sessionUpdate)
      ) {
        this.handlers.update?.(params)
      }
      return
    }
    if (id === undefined) {
      if (method === "session/update") {
        if (params?.update) this.progress(params.sessionId, params.update)
        this.handlers.update?.(params)
      }
      return
    }
    if ((method === "fs/read_text_file" || method === "fs/write_text_file") && this.handlers.fs) {
      void this.#file(id, method, params)
      return
    }
    if (method === "session/request_permission") {
      Promise.resolve()
        .then(() => (owner === this.handlers.owner?.() ? this.handlers.permission?.(params) : cancelled))
        .catch(() => cancelled)
        .then((outcome) => this.#write({ id, result: { outcome: outcome ?? cancelled } }))
      return
    }
    this.#write({ id, error: { code: -32601, message: "Method not supported" } })
  }

  #receive(frame, owner) {
    const { jsonrpc, id, method, error, result } = frame
    if (jsonrpc !== "2.0") throw new Error("ACP version")
    // Once callbacks are revoked, a dropped update would make an otherwise
    // valid terminal response falsely acknowledge an incomplete turn.
    if (method === "session/update" && this.#exited) return this.close(this.#exitFailure)
    if (method) return this.#exited ? undefined : this.#callback(frame, owner)
    const pending = this.#pending.get(id)
    if (!pending) return
    this.#pending.delete(id)
    pending.timer.stop()
    if (error) {
      pending.reject(this.diagnostics.responseError(error, pending.sessionId))
      pending.onError?.()
    } else {
      // Apply protocol state before the next line, including lines in the same read.
      try {
        pending.apply?.(result)
        pending.resolve(result)
      } catch (err) {
        pending.reject(err)
      }
    }
  }

  close(error) {
    if (this.#closed) return
    this.#closed = true
    clearTimeout(this.#eof)
    clearTimeout(this.#drain)
    this.#lifetime.abort()
    this.child.stdout.destroy()
    for (const { timer, reject } of this.#pending.values()) {
      timer.stop()
      reject(error ?? new Error(msg("closed")))
    }
    this.#pending.clear()
    this.child.stdin.end()
    if (!this.#exited) {
      this.#killTimer = setTimeout(() => {
        if (!this.#exited) this.child.kill("SIGKILL")
      }, 2000)
      this.#killTimer.unref?.()
      this.child.kill("SIGTERM")
    }
    if (error) this.handlers.lost?.(error)
  }
}
