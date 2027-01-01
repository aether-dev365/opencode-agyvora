export const modelRows = [
  "gemini-one-low\tGemini One (Low)",
  "gemini-one-high\tGemini One (High)",
  "gemini-two\tGemini Two",
  "gemini-pro-orchestrator-neon\tOrchestrator (Neon)",
  "gemini-pro-orchestrator\tOrchestrator (Carbon)",
  "gemini-4-neon-high\tGemini Neon (High)",
  "gemini-4-carbon-medium\tGemini Carbon (Medium)",
  "gemini-helium-low\tGemini Helium (Low)",
].join("\n")

// Native host tests open several transports against one synthetic provider.
const defaultSequence = { value: 0 }

// In-memory peer behind the production Session.connect transport boundary.
export function peer(session, record = () => {}, sessions, sequence = defaultSequence) {
  const config = [
    {
      type: "select",
      id: "model",
      currentValue: "gemini-one",
      options: [
        { value: "gemini-one", name: "Gemini One" },
        { value: "gemini-two", name: "Gemini Two" },
        { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
        { value: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
      ],
    },
    {
      type: "select",
      id: "thought_level",
      currentValue: "low",
      options: [
        { value: "low", name: "Low" },
        { value: "high", name: "High" },
      ],
    },
    {
      type: "select",
      id: "mode",
      currentValue: "default",
      options: [
        { value: "default", name: "Default" },
        { value: "accept-edits", name: "Accept edits" },
        { value: "auto", name: "Auto" },
        { value: "plan", name: "Plan" },
      ],
    },
  ]
  let history = []
  const update = (update) => session.update({ sessionId: session.id, update })
  const say = (text) => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } })
  return {
    notify(method) {
      record(method)
    },
    close() {
      record("closed")
    },
    async request(method, params, apply) {
      record(method, params)
      let result
      switch (method) {
        case "initialize":
          result = {
            protocolVersion: 1,
            agentInfo: { name: "Antigravity ACP Server", version: "1.6.5" },
            authMethods: [{ id: "oauth-personal" }],
            agentCapabilities: {
              loadSession: true,
              promptCapabilities: { image: true, embeddedContext: true },
              sessionCapabilities: { list: {}, ...(sessions && { fork: {} }) },
            },
          }
          break
        case "session/list":
          result = { sessions: [{ sessionId: "previous", cwd: session.cwd, title: "Previous" }] }
          break
        case "session/load":
          say("DO NOT REPLAY")
          history = ["resumed"]
          result = { configOptions: config }
          break
        case "session/new":
          history = []
          result = { sessionId: `fake-${sessions ? sessions.size + 1 : ++sequence.value}`, configOptions: config }
          sessions?.set(result.sessionId, history)
          break
        case "session/fork":
          if (!sessions?.has(params.sessionId)) throw Object.assign(Error("missing parent"), { code: -32002 })
          history = sessions.get(params.sessionId).slice()
          result = { sessionId: `fork-${sessions.size + 1}`, configOptions: config }
          sessions.set(result.sessionId, history)
          break
        case "session/set_config_option":
          config.find((item) => item.id === params.configId).currentValue = params.value
          result = {
            configOptions: config[0].currentValue.startsWith("gemini-pro-orchestrator")
              ? config.filter((o) => o.id !== "thought_level")
              : config,
          }
          break
        case "session/prompt": {
          const text = params.prompt[0].text
          if (text === "/usage") {
            say("### Quota\n- **Gemini Models**\n  - Weekly Limit Remaining: 70%\n  - Five Hour Limit Remaining: 55%")
          } else {
            if (text === "edit" || text === "scoped") {
              const outcome = await session.permission({
                sessionId: session.id,
                toolCall: { title: "Edit", rawInput: { file: "example.js" } },
                options: [
                  { kind: "allow_once", optionId: "allow" },
                  { kind: "reject_once", optionId: "deny" },
                  ...(text === "scoped"
                    ? [{ kind: "allow_always", name: "Allow edits to example.js", optionId: "specific" }]
                    : []),
                ],
              })
              record("permission", outcome)
              say(`decision: ${outcome.optionId ?? "cancelled"}`)
              if (outcome.optionId === "allow")
                update({
                  sessionUpdate: "tool_call_update",
                  toolCallId: "edit",
                  title: "Edit example.js",
                  status: "completed",
                  content: [{ type: "diff", path: "example.js", oldText: "original", newText: "updated" }],
                })
            }
            if (text === "mode check") say(`mode: ${config[2].currentValue}`)
            update({ sessionUpdate: "tool_call", toolCallId: "read", title: "Read example", status: "completed" })
            history.push(text)
            say("AGY: ")
            say(history.join("|"))
            say(` (${config[0].currentValue}/${config[1].currentValue})`)
          }
          result = { stopReason: "end_turn" }
          break
        }
        default:
          throw Error(`unexpected ${method}`)
      }
      apply?.(result)
      return result
    },
  }
}
