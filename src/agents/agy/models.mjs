// The CLI exposes only two planner presets. Keep these short executor
// names stable: OpenCode saves them as part of the selected variant ID.
export const efforts = ["none", "low", "medium", "high", "xhigh", "max"]
export const planners = new Map([
  ["gemini-pro-orchestrator-neon", { id: "gemini-4-neon", name: "Neon" }],
  ["gemini-pro-orchestrator", { id: "gemini-4-carbon", name: "Carbon" }],
])
export const executors = new Map([
  ["helium", { id: "gemini-helium", name: "Gemini Helium" }],
  ["hydrogen", { id: "gemini-4-hydrogen", name: "Gemini Hydrogen" }],
  ["neon", { id: "gemini-4-neon", name: "Gemini Neon" }],
  ["sonnet", { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" }],
])
