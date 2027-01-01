import { StringDecoder } from "node:string_decoder"

const maxFrameBytes = 32 * 1024 * 1024

// Newline-delimited UTF-8. Scan each chunk once, counting bytes before
// decoding. A partial frame belongs to the task that saw its first byte.
export function frameReader(receive, overflow, owner) {
  const decoder = new StringDecoder("utf8")
  let bytes = 0,
    buffer = "",
    task,
    stopped = false
  return (chunk) => {
    for (let start = 0; !stopped && start < chunk.length;) {
      if (!bytes) task = owner?.()
      const newline = chunk.indexOf(10, start)
      const part = chunk.subarray(start, newline < 0 ? chunk.length : newline)
      bytes += part.length
      if (bytes > maxFrameBytes) {
        stopped = true
        buffer = ""
        task = undefined
        return overflow()
      }
      if (newline < 0) {
        buffer += decoder.write(part)
        return
      }
      const line = buffer + decoder.end(part)
      bytes = 0
      buffer = ""
      start = newline + 1
      if (receive(line, task) === false) stopped = true
      task = undefined
    }
  }
}
