// @ts-check
import { msg } from "../shared/messages.mjs"

// Default, minimum and maximum in milliseconds. Keep transport and permission
// limits outside this table: a project must not be able to relax them.
export const TIMING_RULES = /** @type {const} */ ({
  sessionIdleMs: [1_800_000, 1_000, 7_200_000],
  childIdleMs: [15_000, 1_000, 300_000],
  warmIdleMs: [60_000, 1_000, 300_000],
  modelCacheMs: [900_000, 1_000, 3_600_000],
  usageCacheMs: [60_000, 1_000, 300_000],
  queryTimeoutMs: [15_000, 1_000, 120_000],
  requestTimeoutMs: [60_000, 1_000, 300_000],
  taskIdleMs: [1_800_000, 1_000, 7_200_000],
  taskTimeoutMs: [7_200_000, 1_000, 7_200_000],
  formTimeoutMs: [900_000, 1_000, 900_000],
  cancelTimeoutMs: [3_000, 500, 10_000],
})

/** @typedef {keyof typeof TIMING_RULES} TimingKey */
/** @typedef {Readonly<Record<TimingKey, number>>} Timings */

/** @param {Record<string, unknown>} [options] @returns {Timings} */
export function timings(options = {}) {
  /** @param {TimingKey} key */
  function value(key) {
    const [fallback, min, max] = TIMING_RULES[key]
    if (!Object.hasOwn(options, key) || options[key] === undefined) return fallback
    const requested = options[key]
    if (typeof requested !== "number" || !Number.isSafeInteger(requested) || requested < min || requested > max) {
      throw new RangeError(msg("timing", key, min, max))
    }
    return requested
  }
  const result = Object.freeze({
    sessionIdleMs: value("sessionIdleMs"),
    childIdleMs: value("childIdleMs"),
    warmIdleMs: value("warmIdleMs"),
    modelCacheMs: value("modelCacheMs"),
    usageCacheMs: value("usageCacheMs"),
    queryTimeoutMs: value("queryTimeoutMs"),
    requestTimeoutMs: value("requestTimeoutMs"),
    taskIdleMs: value("taskIdleMs"),
    taskTimeoutMs: value("taskTimeoutMs"),
    formTimeoutMs: value("formTimeoutMs"),
    cancelTimeoutMs: value("cancelTimeoutMs"),
  })
  if (result.taskIdleMs > result.taskTimeoutMs) throw new RangeError(msg("limits"))
  return result
}
