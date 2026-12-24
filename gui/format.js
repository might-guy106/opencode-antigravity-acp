// Pure helpers and option tables for the Antigravity ACP GUI plugin.
// CommonJS (Psychoscript loads gui/*.js directly); no host imports, so bun tests can require it.
// Mirrors src/rpc.ts (AcpMode / AcpSessionState) and the legacy composer pill copy.

const PROVIDER_ID = "antigravity-acp"
const RPC_ID = "antigravity-acp"
const ERROR_BACKOFF_MS = 10_000

/** @typedef {"auto" | "accept-edits" | "default" | "plan"} AcpMode */

const MODE_LABELS = /** @type {Record<string, string>} */ ({
  auto: "Auto",
  "accept-edits": "Accept edits",
  default: "Ask",
  plan: "Plan",
})

const MODE_OPTIONS = [
  { id: "auto", label: "Auto", detail: "Approves edits and shell commands automatically." },
  { id: "accept-edits", label: "Accept edits", detail: "Approves file edits; prompts before shell commands." },
  { id: "default", label: "Ask", detail: "Prompts before file edits and shell commands." },
  { id: "plan", label: "Plan", detail: "Creates a plan before executing changes." },
]

const CODE_MODE_OPTIONS = [
  {
    id: "on",
    label: "+ Code Mode",
    detail:
      "Default: attaches only the single 'oc' Code Mode MCP server (zero prompt injection; switching reconnects with a plain-text handoff of conversation context).",
  },
  {
    id: "off",
    label: "Pure ACP",
    detail:
      "mcpServers [] — zero bridged MCPs, 100% native agy acp (switching reconnects with a plain-text handoff of conversation context).",
  },
]

/** @typedef {"standby" | "starting" | "connected" | "running" | "error" | "cooldown"} GuiStatusKey */

const STATUS_TEXT = {
  standby: "Standby",
  starting: "Starting...",
  connected: "Connected",
  running: "Running",
  error: "Error",
  cooldown: "Cooldown",
}

/** @param {any} state @param {number} now */
function cooldownSeconds(state, now) {
  const until = state && typeof state.cooldownUntil === "number" ? state.cooldownUntil : 0
  const remaining = until - now
  return remaining > 0 ? Math.ceil(remaining / 1000) : 0
}

/** @param {any} state @param {number} now @returns {GuiStatusKey} */
function statusKey(state, now) {
  if (!state) return "standby"
  if (state.busy) return "running"
  if (state.starting) return "starting"
  if (cooldownSeconds(state, now) > 0) return "cooldown"
  if (state.lastError) return "error"
  if (state.connected) return "connected"
  return "standby"
}

/** @param {any} state @param {number} now */
function statusText(state, now) {
  const key = statusKey(state, now)
  if (key === "cooldown") return `Cooldown · ${cooldownSeconds(state, now)}s`
  return STATUS_TEXT[key]
}

/** @param {any} state @param {number} now */
function pillLabel(state, now) {
  const modeLabel = MODE_LABELS[(state && state.mode) || "auto"] || "Auto"
  const key = statusKey(state, now)
  if (key === "standby") return `ACP · ${modeLabel}`
  if (key === "cooldown") return `ACP · Cooldown · ${cooldownSeconds(state, now)}s`
  return `ACP · ${modeLabel} · ${STATUS_TEXT[key]}`
}

/** @param {any} state @param {number} now @returns {Tone | undefined} */
function pillTone(state, now) {
  const key = statusKey(state, now)
  if (key === "running" || key === "connected") return "success"
  if (key === "cooldown") return "warning"
  if (key === "error") return "danger"
  return undefined
}

/** @param {any} state */
function bridgeTagText(state) {
  if (!state || state.codeModeEnabled !== false) {
    const relayed = state && state.relayedToolCount
    return typeof relayed === "number" && relayed > 0 ? `Code Mode (${relayed})` : "Code Mode"
  }
  return "Pure ACP"
}

/**
 * The composer pill view for the composer's selected model. `undefined` hides the
 * pill — and with it every fetch and warm — for non-ACP models.
 * @param {{ providerId?: string } | null | undefined} model
 * @param {any} state
 * @param {number} now
 */
function composerPill(model, state, now) {
  if (!model || model.providerId !== PROVIDER_ID) return undefined
  return {
    icon: "brain",
    label: pillLabel(state, now),
    title: "Antigravity ACP",
    tone: pillTone(state, now),
  }
}

/** @param {unknown} e */
function fmtErr(e) {
  if (e instanceof Error) return e.message
  if (typeof e === "string") return e
  try {
    const s = JSON.stringify(e)
    return s === undefined ? String(e) : s
  } catch {
    return String(e)
  }
}

module.exports = {
  PROVIDER_ID,
  RPC_ID,
  ERROR_BACKOFF_MS,
  MODE_LABELS,
  MODE_OPTIONS,
  CODE_MODE_OPTIONS,
  STATUS_TEXT,
  cooldownSeconds,
  statusKey,
  statusText,
  pillLabel,
  pillTone,
  bridgeTagText,
  composerPill,
  fmtErr,
}
