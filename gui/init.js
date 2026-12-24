// Antigravity ACP GUI plugin for OpenCode Desktop (Psychoscript / Rune, contract 1.22).
// Composer status pill + quick-controls popover (approval mode, ACP mode, model reload,
// session reset) + /agy-reset and /agy-reload palette commands.
// Adapted from AnotiaWang/opencode-antigravity-acp PR #6 by ynamlu (MIT); see NOTICE.md.
// Styled after OpenCode Desktop 2.6.x native chrome: compact pill, recessed segmented
// tracks, hairline dividers, quiet footer actions.
//
// Menu freshness model (contract 1.22/1.23 gives neither composer-pill menus nor plugin
// popovers an open/close callback — the host retains their Memo entries across
// close/reopen, and the built-in Goal pill refreshes via server push, which this backend
// does not provide):
//   1. session/directory target change  -> forced getState (pill menu + RoutedChanged)
//   2. server (re)connect               -> forced getState of the routed session
//   3. every user action                -> applies its fresh state response
//   4. starting sessions                -> bounded-backoff poll until settled
//   5. cooldown expiry                  -> one forced getState
//   6. while the controls popover is being rendered -> a 20s keep-warm timer refetches
//      its target, so a long-open menu never shows state older than one keep-warm
//      window, without render-coupled fetch loops.
//      The timer re-checks the composer provider and the menu target when it fires and
//      is cancelled when the pill hides or the visible composer changes, so it can
//      never fetch (or leave a starting poll) behind a non-ACP or switched-away
//      target. Failed refreshes notify, so an open menu re-arms and retries on the
//      next window while a closed menu stays limited to its trailing attempt.
//   7. opening the popover (Popover.IsOpen was false) -> one forced getState, so a
//      same-session close/reopen never serves the retained surface's stale state.
//      Toggling an open menu closed fetches nothing.
//   8. when the pill hides or the route moves away -> per-session starting/cooldown
//      timers pause (no background RPC behind a hidden pill); the visible target
//      re-arms its own timers through ensureReady.
//
// Shared composer row: this plugin provides `antigravity-acp.composer-row` and, when
// the AI Usage plugin exposes a compatible `ai-usage.composer-accessory`, owns the
// single row above the composer — ACP pill left, AI Usage pill right. AI Usage hides
// its own slot while this row host is active. Invalid, absent or foreign-version
// contracts fall back to each plugin's standalone surface.
const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")
const {
  PROVIDER_ID,
  RPC_ID,
  MODE_OPTIONS,
  CODE_MODE_OPTIONS,
  cooldownSeconds,
  statusKey,
  statusText,
  bridgeTagText,
  composerPill,
  fmtErr,
} = require("./format.js")
const { createAcpGuiStore } = require("./state.js")

const LINE_MED = Object.freeze({ size: 13, weight: "medium", lineHeight: 16, tracking: -0.04 })
const SUB = Object.freeze({ size: 12, weight: "regular", lineHeight: 16, tracking: -0.02 })
const SUB_MED = Object.freeze({ size: 12, weight: "medium", lineHeight: 16, tracking: -0.02 })
const MICRO = Object.freeze({ size: 11, weight: "regular", lineHeight: 14, tracking: 0.01 })
const TAG_TEXT = Object.freeze({ size: 11, weight: "medium", lineHeight: 12, tracking: 0.02, noWrap: true })

const STATUS_DOT = Object.freeze({ w: 6, h: 6, radius: 3, shrink: false })
const STATUS_RING = Object.freeze({ w: 6, h: 6, radius: 3, borderWidth: 1, shrink: false })
const HAIRLINE = Object.freeze({ w: "full", h: 0.5, fill: "border-base" })

const SEGMENT_TRACK = Object.freeze({
  role: "group",
  w: "full",
  pad: 2,
  gap: 2,
  radius: 7,
  fill: "surface-2",
})

// Proportional flex weights so the four-character "Accept edits" label never
// truncates in the popover's fixed width.
const MODE_WEIGHTS = Object.freeze({ auto: 0.92, "accept-edits": 1.42, default: 0.84, plan: 0.84 })

const FOOTER_ACTION = Object.freeze({
  role: "button",
  h: 26,
  px: 8,
  gap: 6,
  align: "center",
  radius: 5,
  hover: "surface-hover",
  press: "surface-press",
  hoverTransition: "instant",
})

const DRAFT_HINT = "Controls apply per session. Send a message to start the Antigravity ACP session."

const MENU_KEEPWARM_MS = 20_000

const ROW_HOST_ID = "antigravity-acp.composer-row"
const ROW_HOST_VERSION = 1
const ACCESSORY_ID = "ai-usage.composer-accessory"
const ACCESSORY_VERSION = 1

const POPOVER_WIDTH = 340

// The imperative `Popover.Open`/`Toggle` path ignores the popover spec's width and
// draws no chrome, so the menu root carries the width and the native popover card
// styling itself.
const POPOVER_CARD = Object.freeze({
  w: POPOVER_WIDTH,
  pad: 12,
  radius: 10,
  fill: "bg-base",
  border: "border-weak",
  borderWidth: 1,
  shadow: "overlay",
})

/** @param {string} key @param {SemanticToken} dot @param {boolean} [hollow] */
function statusDot(key, dot, hollow) {
  if (hollow) return ui.box(STATUS_RING, { key, border: dot })
  return ui.box(STATUS_DOT, { key, fill: dot })
}

/** @param {string} text @param {"warning" | "danger" | undefined} [tone] */
function flatTag(text, tone) {
  return ui.row(
    {
      h: 16,
      px: 5,
      radius: 3,
      align: "center",
      shrink: false,
      fill:
        tone === "danger"
          ? "status-danger-bg"
          : tone === "warning"
            ? "status-warning-bg"
            : "surface-3",
    },
    [
      ui.text(text, TAG_TEXT, {
        color:
          tone === "danger"
            ? "status-danger-strong"
            : tone === "warning"
              ? "status-warning"
              : "text-muted",
      }),
    ],
  )
}

/**
 * Recessed OpenCode-native segmented track (`surface-2` bed + raised `bg-base` thumb).
 * @param {string} key
 * @param {readonly { id: string, label: string, detail?: string }[]} options
 * @param {string} activeId
 * @param {string | null} savingId
 * @param {boolean} disabled
 * @param {(id: string) => void} onSelect
 * @param {Record<string, number>} [weights]
 */
function segmentedTrack(key, options, activeId, savingId, disabled, onSelect, weights) {
  return ui.row(
    SEGMENT_TRACK,
    { key },
    options.map((opt) => {
      const active = activeId === opt.id
      const isSaving = savingId === opt.id
      const isDisabled = disabled || isSaving
      return ui.row(
        {
          key: `${key}-${opt.id}`,
          role: "button",
          label: opt.label,
          help: opt.detail,
          helpSide: "top",
          h: 24,
          px: 4,
          grow: (weights && weights[opt.id]) || 1,
          shrink: true,
          minW: 0,
          center: true,
          gap: 4,
          radius: 5,
          fill: active ? "bg-base" : undefined,
          border: active ? "border-weak" : undefined,
          borderWidth: active ? 0.5 : undefined,
          shadow: active ? "raised" : undefined,
          hover: active || isDisabled ? undefined : "surface-hover",
          press: active || isDisabled ? undefined : "surface-press",
          hoverTransition: "instant",
          opacity: disabled && !active && !isSaving ? 0.55 : undefined,
          disabled: isDisabled,
          onPress: isDisabled ? undefined : () => onSelect(opt.id),
        },
        [
          isSaving ? ui.loader({ size: 11 }) : null,
          ui.text(opt.label, active ? SUB_MED : SUB, {
            color: active ? "text-chrome" : "text-muted",
            noWrap: true,
            truncate: true,
          }),
        ],
      )
    }),
  )
}

/** @param {string} title */
function sectionTitle(title) {
  return ui.text(title, MICRO, { color: "text-faint" })
}

/** @param {"warning" | "danger"} tone @param {string} text */
function alertRow(tone, text) {
  return ui.row(
    {
      role: "alert",
      label: text,
      w: "full",
      px: 8,
      py: 6,
      gap: 6,
      radius: 6,
      align: "start",
      fill: tone === "danger" ? "status-danger-bg" : "status-warning-bg",
    },
    [
      ui.icon(tone === "danger" ? "circle-exclamation" : "warning", {
        size: 14,
        tone: tone === "danger" ? "danger" : "warning",
        shrink: false,
      }),
      ui.text(text, SUB, {
        color: tone === "danger" ? "status-danger-strong" : "status-warning",
        wrap: true,
        shrink: true,
        minW: 0,
      }),
    ],
  )
}

/**
 * The AI Usage accessory descriptor AI Usage provides over
 * `ai-usage.composer-accessory`. `open` stays provider-owned: ACP only calls it.
 * @typedef {object} ComposerAccessory
 * @property {number} version
 * @property {{ text: string, icon: string, label: string }} pill
 * @property {() => void} open
 */

/**
 * Accept only a same-version, fully-shaped composer accessory. Anything else —
 * including a foreign-version descriptor — falls back to the standalone surfaces.
 * @param {unknown} value
 * @returns {ComposerAccessory | null}
 */
function validAccessory(value) {
  if (typeof value !== "object" || value === null) return null
  const acc = /** @type {Record<string, unknown>} */ (value)
  if (acc.version !== ACCESSORY_VERSION) return null
  const pill = acc.pill
  if (!pill || typeof pill !== "object") return null
  const fields = /** @type {Record<string, unknown>} */ (pill)
  if (typeof fields.text !== "string" || !fields.text) return null
  if (typeof fields.icon !== "string" || !fields.icon) return null
  if (typeof fields.label !== "string" || !fields.label) return null
  if (typeof acc.open !== "function") return null
  return /** @type {ComposerAccessory} */ (value)
}

module.exports = plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server")
  const Composer = ctx.GetService("Composer")
  const Sessions = ctx.GetService("Sessions")
  const Toast = ctx.GetService("Toast")
  const Popover = ctx.GetService("Popover")
  const Contracts = ctx.GetService("Contracts")
  const changed = ctx.CreateSignal()

  let disposed = false
  let lastSessionId = ""
  let lastDirectory = ""
  let reloading = false
  /** @type {string | null} */
  let lastMenuTarget = null
  let menuSessionId = ""
  let menuDirectory = ""
  let visibleSessionId = ""
  /** @type {TaskHandle | null} */
  let menuKeepWarmHandle = null
  let menuKeepWarmTarget = ""  // Pending actions and action errors are keyed by session: a slow or failed
  // action in one session must never disable or error another session's menu.
  /** @type {Map<string, { mode: string | null, codeMode: boolean, resetting: boolean }>} */
  const savingBySession = new Map()
  /** @type {Map<string, string>} */
  const actionErrorBySession = new Map()

  // Optional contracts (contract 1.22). The row host tells AI Usage to drop its own
  // composer slot; the accessory live carries its pill descriptor and open closure.
  // A missing or foreign-version contract falls back to the standalone surfaces.
  /** @type {Live<unknown> | null} */
  let accessoryLive = null
  try {
    Contracts.Provide(ROW_HOST_ID, { version: ROW_HOST_VERSION })
  } catch {}
  try {
    accessoryLive = Contracts.Use(ACCESSORY_ID)
    accessoryLive.Changed.Connect(() => {
      if (!disposed) changed.Fire()
    })
  } catch {
    accessoryLive = null
  }

  function cancelMenuKeepWarm() {
    if (menuKeepWarmHandle !== null) {
      try {
        task.cancel(/** @type {TaskHandle} */ (menuKeepWarmHandle))
      } catch {}
      menuKeepWarmHandle = null
    }
    menuKeepWarmTarget = ""
  }

  const store = createAcpGuiStore({
    call: rpc,
    schedule: (ms, fn) => task.delay(ms / 1000, fn),
    cancel: (handle) => {
      try {
        task.cancel(/** @type {TaskHandle} */ (handle))
      } catch {}
    },
    notify: () => {
      if (!disposed) changed.Fire()
    },
  })

  ctx.Disposing.Connect(() => {
    disposed = true
    cancelMenuKeepWarm()
    store.dispose()
  })

  /**
   * Call an antigravity-acp server RPC method. The server wraps results as `{ output }`.
   * @param {string} method
   * @param {Record<string, unknown>} input
   * @param {string} [directory]
   */
  async function rpc(method, input, directory) {
    const res = await Server.RpcAsync(RPC_ID, method, input || {}, directory ? { directory } : undefined)
    const body = res && res.json
    if (!res || !res.ok) {
      let msg = (res && (res.error || res.text)) || "RPC request failed"
      if (body && typeof body === "object" && typeof body.message === "string" && body.message) {
        msg = body.message
      }
      throw new Error(String(msg))
    }
    if (body && typeof body === "object" && "_tag" in body && body._tag === "RpcError") {
      throw new Error(String(body.message || "RPC error"))
    }
    return body && typeof body === "object" && "output" in body ? body.output : body
  }

  function activeTarget() {
    let sessionID = ""
    let directory = ""
    try {
      const routed = Sessions.Routed()
      if (routed) {
        sessionID = routed.id || ""
        directory = routed.directory || ""
      }
    } catch {}
    if (!directory) {
      try {
        directory = Composer.Directory() || ""
      } catch {}
    }
    if (!sessionID) sessionID = lastSessionId
    if (!directory) directory = lastDirectory
    return { sessionID, directory }
  }

  /**
   * The currently routed session only — no historical fallback. Explicit commands
   * must never act on a past session with a draft's directory.
   */
  function routedTarget() {
    let sessionID = ""
    let directory = ""
    try {
      const routed = Sessions.Routed()
      if (routed) {
        sessionID = routed.id || ""
        directory = routed.directory || ""
      }
    } catch {}
    if (!directory) {
      try {
        directory = Composer.Directory() || ""
      } catch {}
    }
    return { sessionID, directory }
  }

  /**
   * The AI Usage accessory for the row, validated afresh on every read. Reading the
   * generation inside a render keeps the slot tracked, so the row redraws when the
   * contract appears, changes or goes away.
   */
  function accessoryValue() {
    if (!accessoryLive) return null
    try {
      accessoryLive.Generation()
      if (accessoryLive.State() !== "active") return null
      return validAccessory(accessoryLive.Get())
    } catch {
      return null
    }
  }

  /** @param {View} view @param {{ pill: { text: string, icon: string, label: string } }} accessory */
  function aiUsagePill(view, accessory) {
    return ui.pill({
      key: "ai-usage-open",
      text: accessory.pill.text,
      icon: accessory.pill.icon,
      label: accessory.pill.label,
      onPress: view.Handler(() => openAiUsage()),
    })
  }

  // The `open` closure belongs to the AI Usage plugin and runs in its VM. Re-read
  // the proxy at press time (a reload swaps it) and no-op if the contract has
  // vanished or the closure throws behind a disable.
  function openAiUsage() {
    const accessory = accessoryValue()
    if (!accessory) return
    try {
      accessory.open()
    } catch {}
  }

  /** @param {string} sessionID @returns {{ mode: string | null, codeMode: boolean, resetting: boolean }} */
  function savingOf(sessionID) {
    let s = savingBySession.get(sessionID)
    if (!s) {
      s = { mode: null, codeMode: false, resetting: false }
      savingBySession.set(sessionID, s)
    }
    return s
  }

  /** @param {string} sessionID */
  function settleSaving(sessionID) {
    const s = savingBySession.get(sessionID)
    if (s && s.mode === null && !s.codeMode && !s.resetting) savingBySession.delete(sessionID)
  }

  /** @param {string} sessionID @param {string} mode */
  function selectMode(sessionID, mode) {
    if (!sessionID || disposed || savingOf(sessionID).mode !== null) return
    actionErrorBySession.delete(sessionID)
    savingOf(sessionID).mode = mode
    changed.Fire()
    task.spawn(async () => {
      try {
        await store.runAction(sessionID, "setMode", { mode })
      } catch (err) {
        actionErrorBySession.set(sessionID, fmtErr(err))
      } finally {
        const s = savingBySession.get(sessionID)
        if (s) s.mode = null
        settleSaving(sessionID)
        changed.Fire()
      }
    })
  }

  /** @param {string} sessionID @param {boolean} nextCodeMode */
  function selectCodeMode(sessionID, nextCodeMode) {
    if (!sessionID || disposed || savingOf(sessionID).codeMode) return
    const current = store.get(sessionID)
    if (current && current.codeModeEnabled === nextCodeMode) return
    actionErrorBySession.delete(sessionID)
    savingOf(sessionID).codeMode = true
    changed.Fire()
    task.spawn(async () => {
      try {
        await store.runAction(sessionID, "setCodeMode", { codeModeEnabled: nextCodeMode })
        if (!disposed) {
          Toast.Success(
            "ACP mode updated",
            nextCodeMode
              ? "Code Mode MCP attached ('oc' server). Switching reconnects with a plain-text handoff of conversation context."
              : "Pure ACP — 100% native agy acp, zero bridged MCPs. Switching reconnects with a plain-text handoff of conversation context.",
          )
        }
      } catch (err) {
        actionErrorBySession.set(sessionID, fmtErr(err))
      } finally {
        const s = savingBySession.get(sessionID)
        if (s) s.codeMode = false
        settleSaving(sessionID)
        changed.Fire()
      }
    })
  }

  /**
   * Reload the model catalog. The active directory scopes the request to the
   * right workspace on the server; afterwards only the active session's state
   * is refreshed in that same workspace (its model count), never every
   * historical session.
   * @param {string | undefined} sessionID
   * @param {string | undefined} directory
   */
  function reloadModels(sessionID, directory) {
    if (reloading || disposed) return
    reloading = true
    changed.Fire()
    task.spawn(async () => {
      try {
        const res = await rpc("reloadModels", {}, directory || undefined)
        const count = res && typeof res.modelCount === "number" ? res.modelCount : null
        if (sessionID) store.fetch(sessionID, directory || undefined, true)
        if (!disposed) {
          Toast.Success(
            "Antigravity models refreshed",
            count !== null ? `${count} models available` : undefined,
          )
        }
      } catch (err) {
        if (!disposed) Toast.Error("Antigravity model reload failed", fmtErr(err))
      } finally {
        reloading = false
        changed.Fire()
      }
    })
  }

  /**
   * @param {string} sessionID
   * @param {string} [directory]
   */
  function resetSession(sessionID, directory) {
    if (!sessionID || disposed || savingOf(sessionID).resetting) return
    actionErrorBySession.delete(sessionID)
    savingOf(sessionID).resetting = true
    changed.Fire()
    task.spawn(async () => {
      try {
        await store.runAction(sessionID, "resetSession", {}, directory || undefined)
        if (!disposed) Toast.Success("Antigravity ACP session reset")
      } catch (err) {
        actionErrorBySession.set(sessionID, fmtErr(err))
        if (!disposed) Toast.Error("Antigravity ACP session reset failed", fmtErr(err))
      } finally {
        const s = savingBySession.get(sessionID)
        if (s) s.resetting = false
        settleSaving(sessionID)
        changed.Fire()
      }
    })
  }

  // A composer pill's renderMenu popover has no open/close callback (contract 1.22;
  // `Popover.IsOpen` only covers `ctx.AddPopover` popovers — which this one is), and
  // the host retains the popover's Memo entries across close/reopen. Instead: fetch
  // on target change, force one refresh on opening (`openMenu`, via IsOpen), and keep
  // a single bounded keep-warm timer per target — armed by each renderMenu, firing
  // every 20s while the menu keeps being rendered (plus one trailing fetch after it
  // closes). That bounds a long-open menu's staleness to one window without any
  // render-coupled loop: the timer is the only thing it re-arms, never a
  // fetch-from-redraw.
  /** @param {string} sessionID @param {string} directory */
  function armMenuKeepWarm(sessionID, directory) {
    if (disposed) return
    const target = `${sessionID}\u0000${directory}`
    if (menuKeepWarmHandle !== null && menuKeepWarmTarget === target) return
    cancelMenuKeepWarm()
    menuKeepWarmTarget = target
    menuKeepWarmHandle = task.delay(MENU_KEEPWARM_MS / 1000, () => {
      menuKeepWarmHandle = null
      if (disposed) return
      // Gate at fire time too: since this was armed, the menu may have closed,
      // moved to another session/directory, or the composer may have switched to
      // a non-ACP model. A stale timer must never fetch — and never leave a
      // starting poll running — for a target that is no longer on screen.
      const model = Composer.Model()
      if (!model || model.providerId !== PROVIDER_ID) return
      if (lastMenuTarget !== target) return
      // Defense in depth: the router may have moved on without a renderMenu in
      // between (a missed RoutedChanged); never fetch a target the current
      // route has left.
      let routed = null
      try {
        routed = Sessions.Routed()
      } catch {}
      if (routed && routed.id) {
        if (routed.id !== sessionID) return
        if (routed.directory && routed.directory !== directory) return
      }
      store.fetch(sessionID, directory, true)
    })
  }

  /** @param {string} sessionID @param {string} [directory] */
  function refreshMenuTarget(sessionID, directory) {
    const target = `${sessionID}\u0000${directory || ""}`
    const targetChanged = target !== lastMenuTarget
    lastMenuTarget = target
    if (targetChanged) store.fetch(sessionID, directory || undefined, true)
    armMenuKeepWarm(sessionID, directory || "")
  }

  /**
   * @param {string} sessionID
   * @param {string} [directory]
   */
  function buildMenu(sessionID, directory) {
    const draft = !sessionID
    const e = sessionID ? store.entry(sessionID) : null
    const st = e && e.state
    const now = Date.now()
    const key = statusKey(st, now)
    const secs = cooldownSeconds(st, now)
    const activeMode = (st && st.mode) || "auto"
    const codeModeEnabled = st ? st.codeModeEnabled !== false : true
    const activeModeMeta = MODE_OPTIONS.find((m) => m.id === activeMode) || MODE_OPTIONS[0]
    const activeCodeMeta = codeModeEnabled ? CODE_MODE_OPTIONS[0] : CODE_MODE_OPTIONS[1]
    const saving = sessionID ? savingOf(sessionID) : null
    const sessionError = sessionID ? actionErrorBySession.get(sessionID) || null : null
    // Session controls wait only on their own session's pending action; the global
    // model-catalog reload never blocks unrelated sessions' controls.
    const busy = Boolean(saving && (saving.mode !== null || saving.codeMode || saving.resetting))
    // Draft composers have no session to act on: session-specific controls are
    // disabled with an explanation instead of silently no-oping.
    const disabled = busy || draft

    /** @type {{ tone: "warning" | "danger", text: string } | null} */
    let alert = null
    if (sessionError) alert = { tone: "danger", text: sessionError }
    else if (key === "cooldown") {
      alert = {
        tone: "warning",
        text: `Circuit breaker paused requests for ${secs}s after an upstream error${st && st.lastError ? `: ${st.lastError}` : "."}`,
      }
    } else if (st && st.lastError) alert = { tone: "danger", text: st.lastError }

    const dotColor =
      key === "running" || key === "starting"
        ? "accent"
        : key === "connected"
          ? "status-success"
          : key === "cooldown"
            ? "status-warning"
            : key === "error"
              ? "status-danger"
              : "icon-weaker"

    return ui.col({ w: "full", gap: 10 }, [
      ui.row({ key: "agy-status", w: "full", gap: 7, align: "center", minW: 0 }, [
        statusDot("agy-status-dot", dotColor, key === "standby"),
        ui.text(statusText(st, now), LINE_MED, { color: "text-strong", noWrap: true }),
        ui.spacer({ grow: 1 }),
        flatTag(bridgeTagText(st), st && st.lastError ? "danger" : undefined),
      ]),
      alert ? alertRow(alert.tone, alert.text) : null,
      draft ? ui.text(DRAFT_HINT, MICRO, { color: "text-weaker", wrap: true }) : null,
      ui.col({ key: "agy-mode-sec", w: "full", gap: 6 }, [
        sectionTitle("Approval mode"),
        segmentedTrack(
          "agy-mode",
          MODE_OPTIONS,
          activeMode,
          saving ? saving.mode : null,
          disabled,
          (id) => selectMode(sessionID, id),
          MODE_WEIGHTS,
        ),
        ui.text(activeModeMeta.detail, MICRO, { color: "text-weaker", wrap: true }),
      ]),
      ui.col({ key: "agy-bridge-sec", w: "full", gap: 6 }, [
        sectionTitle("ACP mode"),
        segmentedTrack(
          "agy-bridge",
          CODE_MODE_OPTIONS,
          codeModeEnabled ? "on" : "off",
          saving && saving.codeMode ? (codeModeEnabled ? "off" : "on") : null,
          disabled,
          (id) => selectCodeMode(sessionID, id === "on"),
        ),
        ui.text(activeCodeMeta.detail, MICRO, { color: "text-weaker", wrap: true }),
      ]),
      ui.box(HAIRLINE),
      ui.row({ key: "agy-actions", w: "full", gap: 6, justify: "between" }, [
        ui.row(
          FOOTER_ACTION,
          {
            key: "agy-reload",
            label: "Reload models from agy acp",
            disabled: busy || reloading,
            opacity: busy || reloading ? (reloading ? undefined : 0.55) : undefined,
            onPress: busy || reloading ? undefined : () => reloadModels(sessionID || undefined, directory || undefined),
          },
          [
            reloading ? ui.loader({ size: 11 }) : ui.icon("refresh", { size: 13, color: "icon-weak", shrink: false }),
            ui.text(
              `Reload models${st && typeof st.modelCount === "number" ? ` (${st.modelCount})` : ""}`,
              SUB,
              { color: "text-muted", noWrap: true },
            ),
          ],
        ),
        ui.row(
          FOOTER_ACTION,
          {
            key: "agy-reset",
            label: "Dispose and reset the ACP session",
            disabled: disabled,
            opacity: disabled && !draft && !saving?.resetting ? 0.55 : undefined,
            onPress: disabled ? undefined : () => resetSession(sessionID),
          },
          [
            saving?.resetting
              ? ui.loader({ size: 11 })
              : ui.icon("reset", { size: 13, color: "icon-weak", shrink: false }),
            ui.text("Reset session", SUB, { color: "text-muted", noWrap: true }),
          ],
        ),
      ]),
    ])
  }

  // Placement: the host renders `composer.before` slots inside the dock, directly
  // above the composer body (shell/view/composer/dock.rs `plugin_before`). This slot
  // owns the single row above the composer: the ACP pill left, and — when AI Usage
  // provides a compatible composer-accessory — its pill right. AI Usage suppresses
  // its own order-40 slot while this row host is active, so the pills never stack.
  // The pill opens the controls popover via the Popover service, anchored to the
  // pill's own key (slots give us an anchor key; AddComposerPill capsules do not),
  // opening upward like the built-in composer menus.
  /** @param {string} sessionID @param {string} directory */
  function openMenu(sessionID, directory) {
    if (disposed) return
    menuSessionId = sessionID
    menuDirectory = directory || ""
    if (sessionID) lastSessionId = sessionID
    if (menuDirectory) lastDirectory = menuDirectory
    refreshMenuTarget(sessionID, menuDirectory)
    // A same-session reopen (closed -> open) must not serve the retained surface's
    // stale state: force one refresh on opening only. Toggling an open menu closed
    // fetches nothing.
    if (!popoverOpen()) store.fetch(sessionID, menuDirectory || undefined, true)
    Popover.Toggle({
      id: "controls",
      anchorKey: "agy-controls-pill",
      side: "top",
      align: "start",
      gap: 8,
    })
  }

  function popoverOpen() {
    try {
      return Popover.IsOpen("controls") === true
    } catch {
      return false
    }
  }

  ctx.AddPopover({
    id: "controls",
    title: "Antigravity ACP",
    width: POPOVER_WIDTH,
    render(view) {
      refreshMenuTarget(menuSessionId, menuDirectory)
      // Directory joins the memo identity: drafts all share an empty session ID,
      // so a /draft-one -> /draft-two move on the retained surface must rebuild
      // the tree (and its handler closures) instead of reusing the old directory.
      return view.Memo("menu", `${menuSessionId}\u0000${menuDirectory}:${changed.Version()}`, () =>
        ui.col({ key: "agy-menu-card", ...POPOVER_CARD }, [buildMenu(menuSessionId, menuDirectory)]),
      )
    },
  })

  ctx.AddSlot({
    id: "controls",
    at: "composer.before",
    order: 30,
    render(view, props) {
      changed.Version()
      const model = Composer.Model()
      const sessionID = props.sessionId || ""
      const directory = props.directory || ""
      const accessory = accessoryValue()
      // Gate on the selected provider before any fetch or warm: the server spawns a
      // real `agy acp` process for warmSession, so non-ACP models must not trigger it.
      const state = model && model.providerId === PROVIDER_ID ? store.get(sessionID) : null
      const pillView = composerPill(model, state, Date.now())
      if (!pillView) {
        // The pill hides (non-ACP model): the armed keep-warm timer and every
        // per-session starting/cooldown timer must stop, or they would keep
        // fetching behind the hidden pill.
        cancelMenuKeepWarm()
        store.pauseAll()
        if (!accessory) return null
        // Non-ACP model with the accessory present: one right-aligned AI Usage
        // row, no ACP placeholder.
        return ui.row({ key: "ai-usage-row", w: "full", justify: "end" }, [
          aiUsagePill(view, accessory),
        ])
      }
      if (sessionID) lastSessionId = sessionID
      if (directory) lastDirectory = directory
      // The armed keep-warm target no longer matches the visible composer (the
      // user switched sessions): drop it; the next menu re-arms its own.
      if (menuKeepWarmTarget !== `${sessionID}\u0000${directory}`) cancelMenuKeepWarm()
      // The route moved: the previously visible session's timers pause; the new
      // target resumes its own below.
      if (visibleSessionId && visibleSessionId !== sessionID) store.pause(visibleSessionId)
      visibleSessionId = sessionID
      store.ensureReady(sessionID, directory)
      const pills = [
        ui.pill({
          key: "agy-controls-pill",
          text: pillView.label,
          icon: pillView.icon,
          label: pillView.title,
          tone: pillView.tone,
          onPress: view.Handler(() => openMenu(sessionID, directory)),
        }),
      ]
      if (!accessory) {
        return ui.row({ key: "agy-pill-row", w: "full", justify: "start" }, pills)
      }
      // Compatible AI Usage accessory: one coordinated row, ACP left, AI Usage right.
      pills.push(aiUsagePill(view, accessory))
      return ui.row({ key: "agy-pill-row", w: "full", justify: "between" }, pills)
    },
  })

  // Goal-plugin-style freshness wiring (this backend has no push events):
  // re-fetch the routed session when the window routes another session or the
  // server (re)connects. Gated on the composer showing an antigravity-acp model,
  // exactly like the pill, so non-ACP sessions are never fetched or warmed.
  try {
    if (Sessions.RoutedChanged != null) {
      Sessions.RoutedChanged.Connect((session) => {
        if (disposed) return
        // Routing moved: the open menu's target and its armed keep-warm timer are
        // stale. Invalidate both BEFORE the provider gate, so a non-ACP routing
        // change also drops them and no timer can fire for the old route. The
        // per-session starting/cooldown timers pause too; the pill's next render
        // resumes the now-visible target's own.
        cancelMenuKeepWarm()
        lastMenuTarget = null
        store.pauseAll()
        const model = Composer.Model()
        if (!model || model.providerId !== PROVIDER_ID) return
        const sid = session && session.id ? session.id : ""
        if (!sid) return
        const dir = session && session.directory ? session.directory : ""
        if (dir) lastDirectory = dir
        lastSessionId = sid
        // One forced getState for the new route (freshness model item 1), but its
        // starting/cooldown timers stay paused until the pill actually renders the
        // new target — no polling behind an unseen composer.
        store.fetch(sid, dir, true)
        store.pause(sid)
      })
    }
  } catch {}
  try {
    if (Server.Connected != null) {
      Server.Connected.Connect((up) => {
        if (disposed || !up) return
        const model = Composer.Model()
        if (!model || model.providerId !== PROVIDER_ID) return
        const target = activeTarget()
        if (target.sessionID) store.fetch(target.sessionID, target.directory, true)
      })
    }
  } catch {}

  ctx.AddCommand({
    id: "reset",
    title: "Antigravity ACP: Reset Session",
    description: "Dispose and reset the active Antigravity ACP session",
    keywords: "antigravity agy acp reset session restart",
    section: "session",
    requiresSession: true,
    slash: { name: "agy-reset" },
    run: () => {
      const target = routedTarget()
      if (!target.sessionID) {
        Toast.Error("Antigravity ACP", "No active session to reset.")
        return
      }
      // The routed directory must reach the RPC options: with no pill render yet
      // the store entry is unprimed and would otherwise send an empty workspace.
      resetSession(target.sessionID, target.directory)
    },
  })

  ctx.AddCommand({
    id: "reload",
    title: "Antigravity ACP: Reload Models",
    description: "Force live model & reasoning-effort discovery from agy acp",
    keywords: "antigravity agy acp reload models refresh",
    section: "model",
    slash: { name: "agy-reload" },
    run: () => {
      const target = routedTarget()
      reloadModels(target.sessionID || undefined, target.directory || undefined)
    },
  })
})
