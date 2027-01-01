// Keep only idle conversations between plugin instances in the same process.
// Dropping a stale timer or disconnect must never expire a replacement.
export function createPool({ graceMs = 5_000 } = {}) {
  const items = new Map()
  function take(key) {
    const slot = items.get(key)
    if (!slot) return
    items.delete(key)
    clearTimeout(slot.timer)
    return slot.value
  }
  function park(key, value, close) {
    items.get(key)?.expire()
    const slot = {
      value,
      expire() {
        if (items.get(key) === slot) close(take(key))
      },
    }
    slot.timer = setTimeout(slot.expire, graceMs)
    slot.timer.unref?.()
    items.set(key, slot)
    return slot.expire
  }
  function clear(matches = () => true) {
    for (const slot of items.values()) if (matches(slot.value)) slot.expire()
  }
  function some(matches) {
    for (const slot of items.values()) if (matches(slot.value)) return true
    return false
  }
  return {
    park,
    take,
    clear,
    some,
    get size() {
      return items.size
    },
  }
}

// A location reload re-evaluates the plugin modules in the same JS realm.
// Different installs and incompatible pool versions must never share entries.
// v1 sessions neither negotiated tokenUsage nor delivered contextUsage.
const key = Symbol.for(`local.agyvora.pool.v2:${new URL("../../", import.meta.url).href}`)
export const defaultPool = (globalThis[key] ??= createPool())
