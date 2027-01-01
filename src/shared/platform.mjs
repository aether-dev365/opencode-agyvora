import { randomUUID } from "node:crypto"
import { win32, posix } from "node:path"

export const executable = (name, os = process.platform) => (os === "win32" ? `${name}.exe` : name)

export function channel(dir, os = process.platform) {
  return os === "win32" ? `\\\\.\\pipe\\agy-${randomUUID()}` : posix.join(dir, "s")
}

// Reject drive-relative names, alternate streams, device paths and aliases
// that Windows would silently trim or resolve as built-in device names.
export function isLocal(path, os = process.platform) {
  if (typeof path !== "string" || /[\x00-\x1f\x7f]/.test(path)) return false
  if (os !== "win32") return posix.isAbsolute(path)
  return (
    /^[a-z]:[\\/]/i.test(path) &&
    !/[<>:"|?*]/.test(path.slice(2)) &&
    !path
      .slice(3)
      .split(/[\\/]/)
      .some((part) => /[. ]$/.test(part) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))
  )
}

export function contains(root, target, os = process.platform) {
  const paths = os === "win32" ? win32 : posix
  const local = paths.relative(root, target)
  return !paths.isAbsolute(local) && local !== ".." && !local.startsWith(`..${paths.sep}`)
}

export function toolEnv(home, source, os = process.platform) {
  if (os !== "win32") {
    const dirs = ["/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"]
    if (os === "darwin") dirs.unshift("/opt/homebrew/bin")
    if (isLocal(home, os) && !home.includes(":")) dirs.unshift(posix.join(home, ".local/bin"))
    return { HOME: home, PATH: dirs.join(":") }
  }
  const windows = source.SystemRoot ?? source.SYSTEMROOT ?? "C:\\Windows"
  if (!isLocal(windows, os) || windows.includes(";")) throw Error("Invalid Windows system root.")
  const env = {
    HOME: home,
    USERPROFILE: home,
    SystemRoot: windows,
    WINDIR: windows,
    PATH: [win32.join(windows, "System32"), windows].join(";"),
  }
  for (const name of ["TEMP", "TMP", "APPDATA", "LOCALAPPDATA", "ProgramData"]) {
    if (isLocal(source[name], os)) env[name] = source[name]
  }
  return env
}
