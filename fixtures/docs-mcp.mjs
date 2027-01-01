import { createInterface } from "node:readline"

const samplePng = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC"

for await (const line of createInterface({ input: process.stdin })) {
  const { method, id, params } = JSON.parse(line)
  if (id == null) continue
  let result
  if (method === "initialize")
    result = {
      protocolVersion: params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "docs", version: "1" },
    }
  if (method === "tools/list")
    result = {
      tools: [
        {
          name: "lookup",
          description: "Test catalog",
          inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
        },
      ],
    }
  if (method === "tools/call" && params.name === "lookup") {
    result =
      params.arguments.query === "screenshot"
        ? {
            content: [
              { type: "text", text: "docs screenshot" },
              { type: "image", data: samplePng, mimeType: "image/png" },
            ],
          }
        : { content: [{ type: "text", text: `docs fixture: ${params.arguments.query}` }] }
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: result ?? {} }) + "\n")
}
