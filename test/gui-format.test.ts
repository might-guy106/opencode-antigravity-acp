import { describe, expect, test } from "bun:test"
import { AcpRpc, type AcpSessionState } from "../src/rpc.js"
import {
  CODE_MODE_OPTIONS,
  ERROR_BACKOFF_MS,
  MODE_LABELS,
  MODE_OPTIONS,
  PROVIDER_ID,
  RPC_ID,
  bridgeTagText,
  cooldownSeconds,
  composerPill,
  fmtErr,
  pillLabel,
  pillTone,
  statusKey,
  statusText,
} from "../gui/format.js"

function stateOf(overrides: Partial<AcpSessionState> = {}): AcpSessionState {
  return {
    sessionID: overrides.sessionID ?? "s1",
    mode: overrides.mode ?? "auto",
    codeModeEnabled: overrides.codeModeEnabled ?? true,
    starting: overrides.starting ?? false,
    acpSessionId: overrides.acpSessionId ?? null,
    connected: overrides.connected ?? false,
    busy: overrides.busy ?? false,
    modelCount: overrides.modelCount ?? 0,
    relayedToolCount: overrides.relayedToolCount ?? 0,
    lastError: overrides.lastError ?? null,
    cooldownUntil: overrides.cooldownUntil ?? null,
  }
}

describe("gui format helpers", () => {
  test("option tables stay aligned with the AcpRpc schema", () => {
    const modeEnum = (
      (AcpRpc.methods.setMode.input as { properties: { mode: { enum: string[] } } }).properties.mode.enum
    )
    expect(MODE_OPTIONS.map((o) => o.id)).toEqual(["auto", "accept-edits", "default", "plan"])
    expect(modeEnum).toEqual(["auto", "accept-edits", "default", "plan"])
    expect(Object.keys(MODE_LABELS)).toEqual(["auto", "accept-edits", "default", "plan"])
    for (const option of MODE_OPTIONS) {
      expect(MODE_LABELS[option.id]).toBe(option.label)
      expect(option.detail.length).toBeGreaterThan(0)
    }
    expect(CODE_MODE_OPTIONS.map((o) => o.id)).toEqual(["on", "off"])
    expect(CODE_MODE_OPTIONS.map((o) => o.label)).toEqual(["+ Code Mode", "Pure ACP"])
    expect(PROVIDER_ID).toBe("antigravity-acp")
    expect(RPC_ID).toBe("antigravity-acp")
    expect(ERROR_BACKOFF_MS).toBe(10_000)
  })

  test("statusKey ranks Running, Starting, Cooldown, Error, Connected, Standby", () => {
    const now = 1_000_000
    expect(statusKey(null, now)).toBe("standby")
    expect(statusKey(stateOf(), now)).toBe("standby")
    expect(statusKey(stateOf({ connected: true }), now)).toBe("connected")
    expect(statusKey(stateOf({ starting: true }), now)).toBe("starting")
    expect(statusKey(stateOf({ busy: true, starting: true }), now)).toBe("running")
    expect(statusKey(stateOf({ busy: true, connected: true }), now)).toBe("running")
    expect(statusKey(stateOf({ cooldownUntil: now + 30_000 }), now)).toBe("cooldown")
    expect(statusKey(stateOf({ connected: true, cooldownUntil: now + 30_000 }), now)).toBe("cooldown")
    expect(statusKey(stateOf({ lastError: "boom" }), now)).toBe("error")
    expect(statusKey(stateOf({ connected: true, lastError: "boom" }), now)).toBe("error")
    expect(statusKey(stateOf({ cooldownUntil: now - 1 }), now)).toBe("standby")
  })

  test("statusText renders the six states and live cooldown countdown", () => {
    const now = 1_000_000
    expect(statusText(null, now)).toBe("Standby")
    expect(statusText(stateOf(), now)).toBe("Standby")
    expect(statusText(stateOf({ starting: true }), now)).toBe("Starting...")
    expect(statusText(stateOf({ connected: true }), now)).toBe("Connected")
    expect(statusText(stateOf({ busy: true }), now)).toBe("Running")
    expect(statusText(stateOf({ lastError: "quota" }), now)).toBe("Error")
    expect(statusText(stateOf({ cooldownUntil: now + 42_500 }), now)).toBe("Cooldown · 43s")
    expect(statusText(stateOf({ cooldownUntil: now + 1000 }), now)).toBe("Cooldown · 1s")
    expect(statusText(stateOf({ cooldownUntil: now - 1000 }), now)).toBe("Standby")
  })

  test("cooldownSeconds rounds up and treats past/expired windows as zero", () => {
    const now = 5_000_000
    expect(cooldownSeconds(null, now)).toBe(0)
    expect(cooldownSeconds(stateOf(), now)).toBe(0)
    expect(cooldownSeconds(stateOf({ cooldownUntil: now + 1 }), now)).toBe(1)
    expect(cooldownSeconds(stateOf({ cooldownUntil: now + 90_100 }), now)).toBe(91)
    expect(cooldownSeconds(stateOf({ cooldownUntil: now - 90_000 }), now)).toBe(0)
  })

  test("pill label pairs the approval mode with the connection state", () => {
    const now = 2_000_000
    expect(pillLabel(null, now)).toBe("ACP · Auto")
    expect(pillLabel(stateOf(), now)).toBe("ACP · Auto")
    expect(pillLabel(stateOf({ mode: "plan", connected: true }), now)).toBe("ACP · Plan · Connected")
    expect(pillLabel(stateOf({ mode: "accept-edits", busy: true }), now)).toBe(
      "ACP · Accept edits · Running",
    )
    expect(pillLabel(stateOf({ mode: "default", starting: true }), now)).toBe("ACP · Ask · Starting...")
    expect(pillLabel(stateOf({ mode: "plan", lastError: "x" }), now)).toBe("ACP · Plan · Error")
    expect(pillLabel(stateOf({ cooldownUntil: now + 5000 }), now)).toBe("ACP · Cooldown · 5s")
  })

  test("pill tone follows the state", () => {
    const now = 2_000_000
    expect(pillTone(null, now)).toBeUndefined()
    expect(pillTone(stateOf({ starting: true }), now)).toBeUndefined()
    expect(pillTone(stateOf({ connected: true }), now)).toBe("success")
    expect(pillTone(stateOf({ busy: true }), now)).toBe("success")
    expect(pillTone(stateOf({ cooldownUntil: now + 5000 }), now)).toBe("warning")
    expect(pillTone(stateOf({ lastError: "x" }), now)).toBe("danger")
  })

  test("bridge tag reflects Code Mode vs Pure ACP and relayed tools", () => {
    expect(bridgeTagText(null)).toBe("Code Mode")
    expect(bridgeTagText(stateOf())).toBe("Code Mode")
    expect(bridgeTagText(stateOf({ relayedToolCount: 3 }))).toBe("Code Mode (3)")
    expect(bridgeTagText(stateOf({ codeModeEnabled: false }))).toBe("Pure ACP")
    expect(bridgeTagText(stateOf({ codeModeEnabled: false, relayedToolCount: 2 }))).toBe("Pure ACP")
  })

  test("composerPill hides for every non-ACP provider so agy is never warmed", () => {
    const now = 3_000_000
    const st = stateOf({ connected: true, mode: "plan" })
    expect(composerPill(undefined, st, now)).toBeUndefined()
    expect(composerPill(null, st, now)).toBeUndefined()
    expect(composerPill({ providerId: "anthropic" }, st, now)).toBeUndefined()
    expect(composerPill({ providerId: "opencode" }, null, now)).toBeUndefined()

    const view = composerPill({ providerId: "antigravity-acp" }, st, now)
    expect(view).toEqual({
      icon: "brain",
      label: "ACP · Plan · Connected",
      title: "Antigravity ACP",
      tone: "success",
    })
    expect(composerPill({ providerId: "antigravity-acp" }, null, now)).toEqual({
      icon: "brain",
      label: "ACP · Auto",
      title: "Antigravity ACP",
      tone: undefined,
    })
  })

  test("fmtErr unwraps Error, strings and plain objects", () => {
    expect(fmtErr(new Error("boom"))).toBe("boom")
    expect(fmtErr("plain")).toBe("plain")
    expect(fmtErr({ code: 429 })).toBe('{"code":429}')
    expect(fmtErr(undefined)).toBe("undefined")
    const circular: Record<string, unknown> = {}
    circular.self = circular
    expect(fmtErr(circular)).toBe("[object Object]")
  })
})
