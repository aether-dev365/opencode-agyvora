// @ts-check
import { msg } from "./messages.mjs"
import { createHash } from "node:crypto"

/** @param {string} _ @param {unknown} value */
function sortedKeys(_, value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, Reflect.get(value, key)]),
  )
}

// Only the idle timer moves. The absolute timer also bounds noisy peers.
/** @param {number} idleMinutes @param {number} maxMinutes @param {(reason: string) => void} expire */
export function deadline(idleMinutes, maxMinutes, expire) {
  /** @type {NodeJS.Timeout | undefined} */
  let idle
  let stopped = false
  const snapshots = new Map()
  const limit = setTimeout(() => fire(msg("total")), maxMinutes * 60_000)
  limit.unref?.()
  function stop() {
    stopped = true
    clearTimeout(idle)
    clearTimeout(limit)
  }
  /** @param {string} reason */
  function fire(reason) {
    if (stopped) return
    stop()
    expire(reason)
  }
  /** @param {unknown} [snapshot] */
  function progress(snapshot, source = "current") {
    if (stopped) return false
    // Streaming text is additive. Replacement metadata must actually change.
    if (snapshot !== undefined) {
      const digest = createHash("sha256").update(JSON.stringify(snapshot, sortedKeys)).digest("hex")
      if (snapshots.get(source) === digest) return false
      snapshots.set(source, digest)
    }
    clearTimeout(idle)
    idle = setTimeout(() => fire(msg("idle")), idleMinutes * 60_000)
    idle.unref?.()
    return true
  }
  if (idleMinutes < maxMinutes) progress()
  return { stop, progress }
}
