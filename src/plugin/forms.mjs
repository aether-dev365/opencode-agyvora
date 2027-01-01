import { msg } from "../shared/messages.mjs"
import { timings } from "../config/options.mjs"
const waiters = new WeakMap()
const formKey = (sessionID, id) => JSON.stringify([sessionID, id])

// The event only indicates a state change. Always verify the answer against
// the session's stored form, including when notification delivery races get().
export function wakeForm(ctx, { sessionID, id }) {
  waiters.get(ctx)?.get(formKey(sessionID, id))?.()
}

// A form is owned by the originating chat, including when the user changes tabs.
export async function ask(ctx, sessionID, { title, message, options, timeoutMs }, signal) {
  const answer = await askFields(
    ctx,
    sessionID,
    {
      title,
      timeoutMs,
      fields: [{ key: "choice", type: "string", title, description: message, required: true, options }],
    },
    signal,
  )
  return answer?.choice
}

function validAnswer(fields, answer) {
  if (!answer || typeof answer !== "object" || Array.isArray(answer) || Object.keys(answer).length !== fields.length)
    return false
  return fields.every(({ key, type, options, maxLength = 1000 }) => {
    if (!Object.hasOwn(answer, key)) return false
    const value = answer[key]
    const listed = (v) => options?.some((option) => option.value === v)
    if (type === "multiselect")
      return Array.isArray(value) && value.length && new Set(value).size === value.length && value.every(listed)
    return (
      type === "string" &&
      typeof value === "string" &&
      (options ? listed(value) : value.trim() && value.length <= maxLength)
    )
  })
}

// Some hosts do not interrupt a pending form operation on abort.
async function untilAbort(operation, signal) {
  const stop = Promise.withResolvers()
  signal.addEventListener("abort", stop.reject, { once: true })
  try {
    if (signal.aborted) stop.reject(signal.reason)
    return await Promise.race([operation, stop.promise])
  } finally {
    signal.removeEventListener("abort", stop.reject)
  }
}

function dismiss(form, target) {
  void Promise.resolve()
    .then(() => form.cancel(target))
    .catch(() => {})
}

export async function askFields(
  ctx,
  sessionID,
  { title, fields, timeoutMs = timings(ctx.options).formTimeoutMs },
  signal,
) {
  if (signal.aborted) return
  if (
    !Array.isArray(fields) ||
    fields.length < 1 ||
    fields.length > 4 ||
    new Set(fields.map((f) => f.key)).size !== fields.length
  )
    throw Error(msg("fields"))
  const form = ctx.session.form
  const timeout = new AbortController()
  const wait = AbortSignal.any([signal, timeout.signal])
  const timer = setTimeout(() => timeout.abort(), timeoutMs)
  timer.unref?.()
  let target,
    key,
    settled = false,
    interval = 150
  if (!waiters.has(ctx)) waiters.set(ctx, new Map())
  const pending = waiters.get(ctx)
  try {
    const creation = Promise.resolve(
      form.create({
        sessionID,
        title,
        metadata: { source: "local.agyvora" },
        fields,
      }),
    )
    const { id: formID } = await untilAbort(creation, wait).catch((error) => {
      if (wait.aborted) void creation.then(({ id }) => dismiss(form, { sessionID, formID: id })).catch(() => {})
      throw error
    })
    target = { sessionID, formID }
    key = formKey(sessionID, formID)
    while (!wait.aborted) {
      const wake = Promise.withResolvers()
      pending.set(key, wake.resolve)
      const { state } = await untilAbort(form.get(target, { signal: wait }), wait)
      if (wait.aborted) return
      if (state.status !== "pending") {
        settled = true
        if (state.status === "answered" && validAnswer(fields, state.answer)) return state.answer
        return
      }
      // A lost event or an older host must still allow the form to settle.
      const poll = setTimeout(wake.resolve, interval)
      wait.addEventListener("abort", wake.resolve, { once: true })
      try {
        await wake.promise
      } finally {
        clearTimeout(poll)
        wait.removeEventListener("abort", wake.resolve)
      }
      interval = Math.min(interval * 2, 1000)
    }
  } catch (error) {
    if (!wait.aborted) throw error
  } finally {
    clearTimeout(timer)
    if (key) pending.delete(key)
    if (target && !settled) dismiss(form, target)
  }
}
