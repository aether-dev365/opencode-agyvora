import { msg } from "../../shared/messages.mjs"
import { CompatibilityError } from "../../config/compatibility.mjs"

// Only local, fixed messages may reach the host. execFile errors can include
// command lines, stderr and paths from the user's installation.
export class CliError extends Error {}
export const diagnoses = () => ({
  missing: msg("missing"),
  permission: msg("permissions"),
  timeout: msg("timeout"),
  signature: msg("signature"),
  version: msg("version"),
  verify: msg("verify"),
  launch: msg("launch"),
  format: msg("format"),
  query: msg("query"),
  safety: msg("safety"),
  location: msg("location"),
})
const promptFailures = new Map([
  ["The response was blocked by content safety filters.", "safety"],
  ["This feature is not available in your location.", "location"],
])

export function cliFailure(error, stage = "query") {
  if (error instanceof CliError || error instanceof CompatibilityError) return error
  if (error?.code === "ENOENT") stage = "missing"
  if (error?.code === "EACCES" || error?.code === "EPERM") stage = "permission"
  if (error?.code === "ETIMEDOUT" || error?.killed) stage = "timeout"
  return new CliError(diagnoses()[stage])
}

export function responseError(error, sessionId) {
  const code = Number.isInteger(error.code) ? error.code : -1
  // Only ordinary prompts have a pending sessionId. Keep protocol errors
  // (especially auth, missing session and cancellation) authoritative.
  const serverError = code === -32603 || (code >= -32099 && code < -32000 && code !== -32002)
  const diagnosis = sessionId && serverError ? promptFailures.get(error.message) : undefined
  const text = code === -32000 ? msg("login") : diagnosis ? diagnoses()[diagnosis] : msg("refused", code)
  return Object.assign(new Error(text), { code, ...(diagnosis && { diagnosis }) })
}
