// This helper only transports stdio. All decisions stay in the originating
// OpenCode process; the AGY child never receives an OpenCode API credential.
import { createConnection } from "node:net"

const key = process.env.AGYVORA_CHANNEL
delete process.env.AGYVORA_CHANNEL
if (!key || !process.argv[2]) process.exit(1)
const socket = createConnection({ path: process.argv[2] })
socket.on("error", () => process.exit(1))
socket.once("close", () => process.exit())
socket.once("connect", () => {
  socket.write(key + "\n")
  process.stdin.pipe(socket)
  socket.pipe(process.stdout)
})
