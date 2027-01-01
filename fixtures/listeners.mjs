import { once } from "node:events"
import { mkdtempSync, rmSync } from "node:fs"
import { createConnection, createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { randomUUID } from "node:crypto"

export async function stopHost(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode) return
  const exited = once(child, "exit", { signal: AbortSignal.timeout(3000) })
  const force = setTimeout(() => child.kill("SIGKILL"), 1000)
  try {
    child.kill()
    await exited
  } finally {
    clearTimeout(force)
  }
}

// Check the OS capability independently. A failure in the real bridge or
// OpenCode server, even EPERM, must still fail the test after this succeeds.
export async function canListen(t, tcp = false, strict = process.env.AGYVORA_REQUIRE_HOST === "1") {
  const dir = mkdtempSync(join(tmpdir(), "oc-"))
  const server = createServer((socket) => socket.end("1"))
  let client
  try {
    const path = process.platform === "win32" ? `\\\\.\\pipe\\test-${randomUUID()}` : join(dir, "s")
    server.listen(tcp ? { host: "127.0.0.1", port: 0 } : path)
    await once(server, "listening")
    client = createConnection(tcp ? { host: "127.0.0.1", port: server.address().port } : server.address())
    await once(client, "data", { signal: AbortSignal.timeout(3000) })
    return true
  } catch (error) {
    if (strict || !["EPERM", "EACCES"].includes(error.code)) throw error
    t.skip(`Sandbox denied ${tcp ? "loopback TCP" : "local IPC"} (${error.code})`)
    return false
  } finally {
    client?.destroy()
    if (server.listening) await new Promise((resolve) => server.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  }
}
