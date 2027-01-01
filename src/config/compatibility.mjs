// @ts-check
import { msg } from "../shared/messages.mjs"
/** @typedef {"opencode" | "agy"} Component */
/** @typedef {[string, string]} BlockedRange */
// Ranges in blocked are [first broken version, first repaired version).
/** @type {Record<Component, {name: string, minimum: string, target: string, blocked: BlockedRange[]}>} */
export const policy = {
  opencode: { name: "OpenCode", minimum: "2.6.7", target: "2.7.0", blocked: [] },
  agy: { name: "AGY", minimum: "1.6.5", target: "1.6.7", blocked: [] },
}

export class CompatibilityError extends Error {
  /** @param {Component} component */
  constructor(component) {
    const { name, target } = policy[component]
    super(msg("incompatible", name, name, target))
  }
}

/** @param {string} a @param {string} b */
function compare(a, b) {
  const parts = b.split(".")
  return (
    a
      .split(".")
      .map((v, i) => Number(v) - Number(parts[i]))
      .find(Boolean) ?? 0
  )
}

/** @param {Component} component @param {unknown} version @param {BlockedRange[]} [blocked] */
export function requireVersion(component, version, blocked = policy[component].blocked) {
  const { minimum } = policy[component]
  if (
    typeof version !== "string" ||
    !/^[1-9]\d{0,8}(\.(0|[1-9]\d{0,8})){2}$/.test(version) ||
    version.split(".")[0] !== minimum.split(".")[0] ||
    compare(version, minimum) < 0 ||
    blocked.some(([start, end]) => compare(version, start) >= 0 && compare(version, end) < 0)
  ) {
    throw new CompatibilityError(component)
  }
  return version
}

/** @param {import("@opencode/plugin").Plugin.Context} ctx */
export function checkHost(ctx) {
  requireVersion("opencode", ctx.app?.version)
  const required = [
    ctx.integration?.transform,
    ctx.integration?.connection?.active,
    ctx.provider?.transform,
    ctx.provider?.reload,
    ctx.session?.get,
    ctx.session?.context,
    ctx.session?.form?.create,
    ctx.session?.form?.get,
    ctx.session?.form?.cancel,
    ctx.session?.hook,
    ctx.permission?.assert,
    ctx.aisdk?.hook,
    ctx.event?.subscribe,
    ctx.rpc?.register,
    ctx.storage?.get,
    ctx.storage?.set,
    ctx.storage?.remove,
  ]
  if (!ctx.location?.directory || required.some((method) => typeof method !== "function")) {
    throw new CompatibilityError("opencode")
  }
}
