import { describe, expect, test } from "bun:test"
import type { AcpSessionState } from "../src/rpc.js"

// ---------------------------------------------------------------------------
// Host mocks (Psychoscript VM stand-ins). Registered before gui/init.js loads.
// ---------------------------------------------------------------------------

type UiNode = {
  ui: string
  style?: Record<string, any>
  props?: Record<string, any>
  children?: UiNode[]
  textContent?: string
  name?: string
}

function uiNode(kind: string, args: any[]): UiNode {
  if (kind === "text") {
    const [content, a, b] = args
    return { ui: "text", textContent: String(content), props: (b !== undefined ? b : a) ?? {} }
  }
  if (kind === "icon") return { ui: "icon", name: String(args[0]), props: args[1] ?? {} }
  if (kind === "loader") return { ui: "loader", props: args[0] ?? {} }
  if (kind === "spacer") return { ui: "spacer", props: args[0] ?? {} }
  const [a, b, c] = args
  if (args.length >= 3) {
    return { ui: kind, style: a ?? {}, props: b ?? {}, children: (c ?? []).filter(Boolean) }
  }
  if (Array.isArray(b)) return { ui: kind, props: a ?? {}, children: b.filter(Boolean) }
  if (b !== undefined && typeof b === "object") {
    return { ui: kind, style: a ?? {}, props: b, children: [] }
  }
  if (Array.isArray(a)) return { ui: kind, props: {}, children: a.filter(Boolean) }
  return { ui: kind, props: a ?? {}, children: [] }
}

// A plain object (not a Proxy): the module loader copies own enumerable keys,
// so every ui.* function init.js can call must be an own property.
const uiStub: Record<string, any> = {
  box: (a?: any, b?: any, c?: any) => uiNode("box", [a, b, c].filter((v) => v !== undefined)),
  row: (a?: any, b?: any, c?: any) => uiNode("row", [a, b, c].filter((v) => v !== undefined)),
  col: (a?: any, b?: any, c?: any) => uiNode("col", [a, b, c].filter((v) => v !== undefined)),
  frame: (a?: any, b?: any, c?: any) => uiNode("frame", [a, b, c].filter((v) => v !== undefined)),
  text: (content: any, ...rest: any[]) => uiNode("text", [content, ...rest]),
  spacer: (a?: any) => uiNode("spacer", [a]),
  divider: (a?: any) => uiNode("divider", [a]),
  icon: (name: any, a?: any) => uiNode("icon", [name, a]),
  loader: (a?: any) => uiNode("loader", [a]),
  pill: (a?: any) => uiNode("pill", [a]),
  button: (a?: any) => uiNode("button", [a]),
  badge: (a?: any) => uiNode("badge", [a]),
}

let windowSetup: ((ctx: any) => void) | null = null

// The Psychoscript host provides `@opencode/plugin` and `@opencode/ui` as virtual
// modules; neither is resolvable from node_modules, so intercept them with a
// runtime plugin instead of bun's mock.module.
Bun.plugin({
  name: "agy-host-mocks",
  setup(build) {
    build.module("@opencode/plugin", () => ({
      exports: {
        defineWindow: (fn: (ctx: any) => void) => {
          windowSetup = fn
          return { __pluginHalf: true }
        },
      },
      loader: "object",
    }))
    build.module("@opencode/ui", () => ({ exports: uiStub, loader: "object" }))
  },
})

// The window half reads the ambient `task` global only inside callbacks.
type Timer = { handle: number; at: number; fn: () => void }
const timers: Timer[] = []
let taskClock = 0
let handleSeq = 0
;(globalThis as any).task = {
  spawn: (fn: (...args: any[]) => unknown, ...args: any[]) => {
    void (async () => fn(...args))()
    return { cancel() {} }
  },
  delay: (seconds: number, fn: () => void) => {
    const handle = ++handleSeq
    timers.push({ handle, at: taskClock + seconds * 1000, fn })
    return handle
  },
  cancel: (handle: unknown) => {
    const index = timers.findIndex((t) => t.handle === handle)
    if (index >= 0) timers.splice(index, 1)
  },
  wait: (seconds?: number) => new Promise((resolve) => setTimeout(resolve, (seconds ?? 0) * 1000)),
  signal: { aborted: false },
}

require("../gui/init.js")

function deferred<T = unknown>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeView() {
  const cache = new Map<string, { version: unknown; node: UiNode | null }>()
  return {
    Memo(key: string, version: unknown, build: () => UiNode | null | undefined): UiNode | null {
      const hit = cache.get(key)
      if (hit && hit.version === version) return hit.node
      const node = build() ?? null
      cache.set(key, { version, node })
      return node
    },
    Handler: (fn: any) => fn,
  }
}

async function drain(): Promise<void> {
  // Pump microtasks only: spawned plugin tasks stay pending until tests settle
  // their RPC deferreds, and blocking on them would deadlock.
  for (let i = 0; i < 100; i++) {
    await Promise.resolve()
  }
  await Promise.resolve()
}

async function flushTimers(ms = 0): Promise<void> {
  const deadline = taskClock + ms
  for (;;) {
    timers.sort((a, b) => a.at - b.at)
    const next = timers[0]
    if (!next || next.at > deadline) break
    timers.shift()
    taskClock = Math.max(taskClock, next.at)
    next.fn()
    await drain()
  }
  taskClock = Math.max(taskClock, deadline)
  await drain()
}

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

function makeHarness() {
  const serverCalls: { rpcId: string; method: string; input: any; options: any }[] = []
  const responders = new Map<string, (input: any, options: any) => Promise<unknown>>()
  const toasts: { kind: string; title: string; description?: string }[] = []
  const slots: any[] = []
  const popovers: any[] = []
  const popoverCalls: { fn: string; spec: any }[] = []
  const commands: any[] = []
  const routedChangedListeners: ((session: any) => void)[] = []
  const connectedListeners: ((up: boolean) => void)[] = []
  const lives = new Map<string, any>()
  const contracts: any = { provided: [] as { id: string; value: any }[], used: [] as string[] }
  let signalVersion = 0
  let routed: { id: string; directory: string } | null = null
  let composerModel: { providerId: string; modelId: string; name: string } | null = null
  let composerDirectory = ""
  let controlsOpen = false

  const ctx = {
    GetService(name: string) {
      switch (name) {
        case "Server":
          return {
            RpcAsync: (rpcId: string, method: string, input?: any, options?: any) => {
              serverCalls.push({ rpcId, method, input, options })
              const respond = responders.get(method)
              if (!respond) {
                return Promise.resolve({
                  ok: false,
                  status: 500,
                  text: `no responder: ${method}`,
                  error: `no responder: ${method}`,
                })
              }
              // The host wraps RPC results in a ServerResponse envelope.
              return respond(input, options).then(
                (value) => ({ ok: true, status: 200, json: value, text: JSON.stringify(value) }),
                (err: unknown) => ({ ok: false, status: 0, text: String(err), error: String(err) }),
              )
            },
            Connected: {
              Connect: (fn: (up: boolean) => void) => {
                connectedListeners.push(fn)
                return {}
              },
            },
          }
        case "Composer":
          return { Model: () => composerModel, Directory: () => composerDirectory }
        case "Sessions":
          return {
            Routed: () => routed,
            RoutedChanged: {
              Connect: (fn: (session: any) => void) => {
                routedChangedListeners.push(fn)
                return {}
              },
            },
          }
        case "Toast":
          return {
            Info: (title: string, description?: string) =>
              toasts.push({ kind: "info", title, description }),
            Success: (title: string, description?: string) =>
              toasts.push({ kind: "success", title, description }),
            Error: (title: string, description?: string) =>
              toasts.push({ kind: "error", title, description }),
          }
        case "Popover":
          return {
            Open: (spec: any) => {
              if (spec?.id === "controls") controlsOpen = true
              popoverCalls.push({ fn: "Open", spec })
            },
            Toggle: (spec: any) => {
              if (spec?.id === "controls") controlsOpen = !controlsOpen
              popoverCalls.push({ fn: "Toggle", spec })
            },
            Close: () => {
              controlsOpen = false
              popoverCalls.push({ fn: "Close", spec: null })
            },
            IsOpen: (id: string) => (id === "controls" ? controlsOpen : false),
          }
        case "Contracts":
          return {
            Provide: (id: string, value: any) => {
              contracts.provided.push({ id, value })
              return { Withdraw() {}, Refresh() {} }
            },
            Use: (id: string) => {
              contracts.used.push(id)
              let live = lives.get(id)
              if (!live) {
                const listeners: ((state: string) => void)[] = []
                live = {
                  state: "inactive",
                  value: null,
                  generation: 0,
                  State() {
                    return this.state
                  },
                  Get() {
                    return this.value
                  },
                  Generation() {
                    return this.generation
                  },
                  Changed: {
                    Connect: (fn: (state: string) => void) => {
                      listeners.push(fn)
                      return {}
                    },
                  },
                  set(state: string, value: any) {
                    this.state = state
                    this.value = value
                    this.generation += 1
                    for (const fn of listeners) fn(state)
                  },
                }
                lives.set(id, live)
              }
              return live
            },
          }
        default:
          throw new Error(`unexpected service: ${name}`)
      }
    },
    CreateSignal: () => ({
      Version: () => signalVersion,
      Fire: () => {
        signalVersion += 1
      },
    }),
    Disposing: { Connect: (_fn: () => void) => ({}) },
    AddSlot: (spec: any) => slots.push(spec),
    AddPopover: (spec: any) => popovers.push(spec),
    AddCommand: (spec: any) => commands.push(spec),
  }

  if (typeof windowSetup !== "function") throw new Error("gui/init.js window setup was not captured")
  // Fresh scheduler state per harness: the task mock's clock and timer list are
  // module-level and shared across tests in this file.
  timers.length = 0
  taskClock = 0
  windowSetup(ctx)

  return {
    serverCalls,
    responders,
    toasts,
    slots,
    popovers,
    popoverCalls,
    commands,
    contracts,
    makeView,
    drain,
    flushTimers,
    setRouted: (value: { id: string; directory: string } | null) => {
      routed = value
    },
    setModel: (value: { providerId: string; modelId: string; name: string } | null) => {
      composerModel = value
    },
    setDirectory: (value: string) => {
      composerDirectory = value
    },
    /** Provides (or withdraws) the AI Usage composer accessory contract. */
    setAccessory: (value: any) => {
      const live = lives.get("ai-usage.composer-accessory")
      if (!live) throw new Error("accessory contract was never used by gui/init.js")
      live.set(value === null || value === undefined ? "inactive" : "active", value ?? null)
    },
    closePopover: () => {
      controlsOpen = false
    },
    popoverOpen: () => controlsOpen,
    fireRoutedChanged: (session: { id: string; directory: string } | null) => {
      for (const fn of routedChangedListeners) fn(session)
    },
    fireServerConnected: (up: boolean) => {
      for (const fn of connectedListeners) fn(up)
    },
    signalVersion: () => signalVersion,
    timers,
    callsFor(method: string) {
      return serverCalls.filter((c) => c.method === method)
    },
  }
}

/**
 * Renders the composer.before slot (the pill row) for a session.
 */
function renderPill(h: ReturnType<typeof makeHarness>, sessionId: string | undefined, directory: string): UiNode {
  const slot = h.slots[0]
  return slot.render(h.makeView(), { sessionId, directory })
}

/**
 * Presses the pill and renders the controls popover, returning its menu tree.
 * Models the real host: the popover starts closed (press toggles it open, which is
 * the closed -> open edge that forces a refresh), and the surface is retained.
 */
async function openMenuPanel(
  h: ReturnType<typeof makeHarness>,
  sessionId: string | undefined,
  directory: string,
): Promise<UiNode> {
  const node = renderPill(h, sessionId, directory)
  // The pill rendered; the user clicks a moment later — after in-flight state
  // fetches settle, matching real interaction timing.
  await h.drain()
  const pill = findByKey(node, "agy-controls-pill")
  if (!pill) throw new Error("ACP pill not rendered for the session")
  h.closePopover()
  pill.props!.onPress({ kind: "press" })
  await h.drain()
  if (!h.popoverOpen()) throw new Error("controls popover did not open")
  const popover = h.popovers.find((p) => p.id === "controls")
  if (!popover) throw new Error("controls popover not registered")
  return popover.render(h.makeView()) as UiNode
}

function walk(node: UiNode | null | undefined, visit: (n: UiNode) => void): void {
  if (!node) return
  visit(node)
  for (const child of node.children ?? []) walk(child, visit)
}

function findByKey(root: UiNode, key: string): UiNode | undefined {
  let found: UiNode | undefined
  walk(root, (n) => {
    if (!found && n.props?.key === key) found = n
  })
  return found
}

function buttons(root: UiNode): UiNode[] {
  const out: UiNode[] = []
  walk(root, (n) => {
    if (n.props?.role === "button" || n.style?.role === "button") out.push(n)
  })
  return out
}

function alertOf(root: UiNode): UiNode | undefined {
  let found: UiNode | undefined
  walk(root, (n) => {
    if (!found && n.props?.role === "alert") found = n
  })
  return found
}

function texts(root: UiNode): string[] {
  const out: string[] = []
  walk(root, (n) => {
    if (typeof n.textContent === "string") out.push(n.textContent)
  })
  return out
}

const ACP_MODEL = {
  providerId: "antigravity-acp",
  modelId: "gemini-4-hydrogen",
  name: "Gemini 4 Hydrogen",
}

const ACCESSORY_PILL = { text: "AI Usage", icon: "window-analytics", label: "Open AI Usage" }

function accessoryOf(open: () => void): any {
  return { version: 1, pill: ACCESSORY_PILL, open }
}

describe("gui init.js registration & placement", () => {
  test("the ACP control is the shared composer.before row slot, not a composer pill", () => {
    const h = makeHarness()
    // The placement regression this test pins: AddComposerPill pills render in the
    // activity lane ABOVE the composer dock; composer.before slots render inside the
    // dock, directly above the composer. The control must use the slot.
    expect(h.slots.length).toBe(1)
    const slot = h.slots[0]
    expect(slot.id).toBe("controls")
    expect(slot.at).toBe("composer.before")
    // Order 30 keeps the slot registered before AI Usage's own order-40 slot; AI
    // Usage suppresses that slot while this row host is active, so the pills share
    // one row instead of stacking.
    expect(slot.order).toBe(30)
    expect(slot.order).toBeLessThan(40)
    // The controls popover is registered once, and no AddComposerPill remains.
    expect(h.popovers.length).toBe(1)
    expect(h.popovers[0].id).toBe("controls")
    expect(h.popovers[0].width).toBe(340)
  })

  test("the plugin provides the row host contract and consumes the accessory", () => {
    const h = makeHarness()
    expect(h.contracts.provided).toEqual([
      { id: "antigravity-acp.composer-row", value: { version: 1 } },
    ])
    expect(h.contracts.used).toEqual(["ai-usage.composer-accessory"])
  })

  test("the slot renders a native pill row, left-aligned when standalone", async () => {
    const h = makeHarness()
    h.setModel(ACP_MODEL)
    h.responders.set("getState", (input) =>
      Promise.resolve(stateOf({ sessionID: input.sessionID, connected: true })),
    )
    let node = renderPill(h, "s1", "/w")
    await h.drain()
    // The host re-renders the slot when the store's signal fires: the pill then
    // reflects the fetched state.
    node = renderPill(h, "s1", "/w")
    expect(node.ui).toBe("row")
    expect(node.props?.w).toBe("full")
    expect(node.props?.justify).toBe("start")
    const pill = findByKey(node, "agy-controls-pill")
    expect(pill).toBeDefined()
    expect(pill!.props!.text).toBe("ACP · Auto · Connected")
    expect(pill!.props!.label).toBe("Antigravity ACP")
    expect(pill!.props!.tone).toBe("success")
  })

  test("pressing the pill toggles the controls popover anchored to the pill, opening upward", async () => {
    const h = makeHarness()
    h.setModel(ACP_MODEL)
    h.responders.set("getState", (input) =>
      Promise.resolve(stateOf({ sessionID: input.sessionID, connected: true })),
    )
    const node = renderPill(h, "s1", "/w")
    findByKey(node, "agy-controls-pill")!.props!.onPress({ kind: "press" })
    await h.drain()
    // Opens upward from the pill with the built-in composer menu gap: the row sits
    // directly above the composer, so a downward popover would cover it.
    expect(h.popoverCalls).toEqual([
      {
        fn: "Toggle",
        spec: { id: "controls", anchorKey: "agy-controls-pill", side: "top", align: "start", gap: 8 },
      },
    ])
    // Opening refreshes the menu target for the pressed session.
    const gets = h.callsFor("getState")
    expect(gets.length).toBeGreaterThanOrEqual(1)
  })

  test("the pill hides for non-ACP providers so agy is never fetched or warmed", () => {
    const h = makeHarness()
    h.setModel({ providerId: "anthropic", modelId: "claude-x", name: "Claude X" })
    const node = renderPill(h, "s1", "/w")
    expect(node).toBeNull()
    expect(h.callsFor("getState")).toHaveLength(0)
    expect(h.callsFor("warmSession")).toHaveLength(0)
  })
})

describe("shared composer row (Contracts)", () => {
  test("combined row: one row, ACP pill left, AI Usage pill right", async () => {
    const h = makeHarness()
    h.setModel(ACP_MODEL)
    h.setAccessory(accessoryOf(() => {}))
    h.responders.set("getState", (input) =>
      Promise.resolve(stateOf({ sessionID: input.sessionID, connected: true })),
    )
    const node = renderPill(h, "s1", "/w")
    await h.drain()
    expect(h.slots[0].order).toBe(30)
    expect(node.ui).toBe("row")
    expect(node.props?.w).toBe("full")
    expect(node.props?.justify).toBe("between")
    const pills = (node.children ?? []).filter((n) => n.ui === "pill")
    expect(pills).toHaveLength(2)
    expect(pills[0].props?.key).toBe("agy-controls-pill")
    expect(pills[1].props?.key).toBe("ai-usage-open")
    expect(pills[1].props?.text).toBe("AI Usage")
    expect(pills[1].props?.icon).toBe("window-analytics")
    expect(pills[1].props?.label).toBe("Open AI Usage")
  })

  test("pressing the AI Usage pill runs the contract's open closure with zero ACP RPC", async () => {
    const h = makeHarness()
    h.setModel(ACP_MODEL)
    const opened: number[] = []
    h.setAccessory(accessoryOf(() => opened.push(1)))
    h.responders.set("getState", (input) =>
      Promise.resolve(stateOf({ sessionID: input.sessionID, connected: true })),
    )
    const node = renderPill(h, "s1", "/w")
    await h.drain()
    const calls = h.serverCalls.length
    findByKey(node, "ai-usage-open")!.props!.onPress({ kind: "press" })
    await h.drain()
    expect(opened).toEqual([1])
    // The press itself triggers no RPC of any kind; the row render's own
    // ensureReady fetch is the only traffic.
    expect(h.serverCalls.length).toBe(calls)
  })

  test("the AI Usage pill re-reads the accessory proxy at press time", async () => {
    const h = makeHarness()
    h.setModel(ACP_MODEL)
    const first: number[] = []
    const second: number[] = []
    h.setAccessory(accessoryOf(() => first.push(1)))
    const node = renderPill(h, "s1", "/w")
    await h.drain()
    h.setAccessory(accessoryOf(() => second.push(1)))
    findByKey(node, "ai-usage-open")!.props!.onPress({ kind: "press" })
    await h.drain()
    expect(first).toEqual([])
    expect(second).toEqual([1])
  })

  test("AI-only row on a non-ACP model: right-aligned, no placeholder, zero ACP RPC", async () => {
    const h = makeHarness()
    h.setModel({ providerId: "anthropic", modelId: "claude-x", name: "Claude X" })
    const opened: number[] = []
    h.setAccessory(accessoryOf(() => opened.push(1)))
    const node = renderPill(h, "s1", "/w")
    expect(node.ui).toBe("row")
    expect(node.props?.justify).toBe("end")
    const pills = (node.children ?? []).filter((n) => n.ui === "pill")
    expect(pills).toHaveLength(1)
    expect(pills[0].props?.key).toBe("ai-usage-open")
    expect(findByKey(node, "agy-controls-pill")).toBeUndefined()
    findByKey(node, "ai-usage-open")!.props!.onPress({ kind: "press" })
    await h.drain()
    expect(opened).toEqual([1])
    expect(h.serverCalls).toHaveLength(0)
  })

  test("an absent, withdrawn or malformed accessory falls back to the standalone row", async () => {
    const h = makeHarness()
    h.setModel(ACP_MODEL)
    h.responders.set("getState", (input) =>
      Promise.resolve(stateOf({ sessionID: input.sessionID, connected: true })),
    )
    for (const bad of [null, "junk", { version: 2, pill: ACCESSORY_PILL, open: () => {} }, { version: 1, pill: ACCESSORY_PILL }]) {
      h.setAccessory(bad as any)
      const node = renderPill(h, "s1", "/w")
      await h.drain()
      expect(node.props?.justify).toBe("start")
      expect(findByKey(node, "ai-usage-open")).toBeUndefined()
    }
    h.setAccessory(accessoryOf(() => {}))
    expect(renderPill(h, "s1", "/w").props?.justify).toBe("between")
    h.setAccessory(null)
    expect(renderPill(h, "s1", "/w").props?.justify).toBe("start")
  })

  test("neither pill present returns null on a non-ACP model", () => {
    const h = makeHarness()
    h.setModel({ providerId: "anthropic", modelId: "claude-x", name: "Claude X" })
    expect(renderPill(h, "s1", "/w")).toBeNull()
    expect(h.serverCalls).toHaveLength(0)
  })
})

describe("gui init.js (host harness)", () => {
  test("menu redraws never refetch while open; close/reopen forces one refresh on opening", async () => {
    const h = makeHarness()
    h.setModel(ACP_MODEL)
    const pending = new Map<
      string,
      { resolve: (v: AcpSessionState) => void; reject: (e: unknown) => void }
    >()
    h.responders.set("getState", (input) => {
      const d = deferred<AcpSessionState>()
      pending.set(input.sessionID, d)
      return d.promise
    })
    h.responders.set("warmSession", (input) =>
      Promise.resolve(stateOf({ sessionID: input.sessionID, connected: true })),
    )
    // One retained popover surface, exactly like the host: close/reopen reuses
    // this View and its Memo entries.
    const popoverView = h.makeView()

    renderPill(h, "s1", "/w")
    await h.drain()
    await openMenuPanel(h, "s1", "/w")
    expect(h.callsFor("getState")).toHaveLength(1)

    pending.get("s1")!.resolve(stateOf({ sessionID: "s1", connected: true }))
    await h.drain()
    h.popovers[0].render(popoverView)
    await h.drain()
    expect(h.callsFor("getState")).toHaveLength(1)

    // Same-session close/reopen over the retained cache: exactly one forced
    // refresh, on opening — no 20s wait.
    h.closePopover()
    await openMenuPanel(h, "s1", "/w")
    expect(h.callsFor("getState")).toHaveLength(2)
    pending.get("s1")!.resolve(stateOf({ sessionID: "s1", connected: true }))
    await h.drain()

    // While open, redraws still never fetch; the keep-warm window refreshes
    // exactly once per window (no loop).
    h.popovers[0].render(popoverView)
    await h.drain()
    expect(h.callsFor("getState")).toHaveLength(2)
    await h.flushTimers(20_000)
    expect(h.callsFor("getState")).toHaveLength(3)
    pending.get("s1")!.resolve(stateOf({ sessionID: "s1", connected: true }))
    await h.drain()
    h.popovers[0].render(popoverView)
    await h.drain()
    expect(h.callsFor("getState")).toHaveLength(3)

    // Reopening again refreshes immediately — the keep-warm timer has not fired.
    h.closePopover()
    await openMenuPanel(h, "s1", "/w")
    expect(h.callsFor("getState")).toHaveLength(4)

    // A session/directory target change always fetches immediately.
    renderPill(h, "s2", "/w2")
    await h.drain()
    await openMenuPanel(h, "s2", "/w2")
    await h.drain()
    expect(h.callsFor("getState")).toHaveLength(5)
    expect(h.callsFor("getState")[4].input).toEqual({ sessionID: "s2" })
  })

  test("toggling an open menu closed fetches nothing", async () => {
    const h = makeHarness()
    h.setModel(ACP_MODEL)
    h.responders.set("getState", (input) =>
      Promise.resolve(stateOf({ sessionID: input.sessionID, connected: true })),
    )
    h.responders.set("warmSession", (input) =>
      Promise.resolve(stateOf({ sessionID: input.sessionID, connected: true })),
    )

    await openMenuPanel(h, "s1", "/w")
    const base = h.callsFor("getState").length
    expect(h.popoverOpen()).toBe(true)

    // The menu is open: the next pill press closes it and must not fetch.
    const node = renderPill(h, "s1", "/w")
    findByKey(node, "agy-controls-pill")!.props!.onPress({ kind: "press" })
    await h.drain()
    expect(h.popoverOpen()).toBe(false)
    expect(h.callsFor("getState").length).toBe(base)
  })

  test("reopen after the trailing keep-warm attempt still refreshes immediately on opening", async () => {
    const h = makeHarness()
    h.setModel(ACP_MODEL)
    const pending = new Map<string, { resolve: (v: AcpSessionState) => void }>()
    h.responders.set("getState", (input) => {
      const d = deferred<AcpSessionState>()
      pending.set(input.sessionID, d)
      return d.promise
    })
    h.responders.set("warmSession", (input) =>
      Promise.resolve(stateOf({ sessionID: input.sessionID, connected: true })),
    )

    await openMenuPanel(h, "s1", "/w")
    pending.get("s1")!.resolve(stateOf({ sessionID: "s1", connected: true }))
    await h.drain()
    const base = h.callsFor("getState").length
    expect(h.timers.length).toBe(1)

    // The popover closes: the armed keep-warm makes exactly one trailing attempt.
    h.closePopover()
    await h.flushTimers(20_000)
    expect(h.callsFor("getState").length).toBe(base + 1)
    pending.get("s1")!.resolve(stateOf({ sessionID: "s1", connected: true }))
    await h.drain()
    await h.flushTimers(20_000)
    expect(h.callsFor("getState").length).toBe(base + 1)
    expect(h.timers).toHaveLength(0)

    // Reopening now (no timer fires first) refreshes right away, without waiting
    // for another keep-warm window.
    await openMenuPanel(h, "s1", "/w")
    expect(h.callsFor("getState").length).toBe(base + 2)
    pending.get("s1")!.resolve(stateOf({ sessionID: "s1", connected: true }))
    await h.drain()
  })

  test("the controls popover renders a fixed-width native card surface", async () => {
    const h = makeHarness()
    h.setModel(ACP_MODEL)
    h.responders.set("getState", (input) =>
      Promise.resolve(stateOf({ sessionID: input.sessionID, connected: true })),
    )
    h.responders.set("warmSession", (input) =>
      Promise.resolve(stateOf({ sessionID: input.sessionID, connected: true })),
    )
    await openMenuPanel(h, "s1", "/w")
    const root = h.popovers[0].render(h.makeView()) as UiNode
    // The imperative Popover.Toggle path ignores the spec's width, so the menu
    // root itself must carry it plus the built-in popover card styling.
    expect(root.props?.w).toBe(340)
    expect(root.props?.fill).toBe("bg-base")
    expect(root.props?.border).toBe("border-weak")
    expect(root.props?.borderWidth).toBe(1)
    expect(root.props?.shadow).toBe("overlay")
    expect(root.props?.radius).toBeGreaterThan(0)
    expect(root.props?.pad).toBeGreaterThan(0)
    expect(findByKey(root, "agy-status")).toBeDefined()
  })

  test("cooldown countdown redraws never fetch; expiry refetches exactly once", async () => {
    const realNow = Date.now
    Date.now = () => taskClock
    try {
      const h = makeHarness()
      h.setModel(ACP_MODEL)
      const until = taskClock + 5000
      const cooldownState = (sessionID: string) =>
        stateOf({ sessionID, cooldownUntil: until, lastError: "quota" })
      const pending = new Map<string, { resolve: (v: AcpSessionState) => void }>()
      h.responders.set("getState", (input) => {
        const d = deferred<AcpSessionState>()
        pending.set(input.sessionID, d)
        return d.promise
      })
      h.responders.set("warmSession", (input) => Promise.resolve(cooldownState(input.sessionID)))

      renderPill(h, "s1", "/w")
      await h.drain()
      await openMenuPanel(h, "s1", "/w")
      await h.drain()
      expect(h.callsFor("getState")).toHaveLength(1)

      pending.get("s1")!.resolve(cooldownState("s1"))
      await h.drain()

      for (let i = 0; i < 4; i++) {
        await h.flushTimers(1000)
        h.popovers[0].render(h.makeView())
        await h.drain()
        expect(h.callsFor("getState")).toHaveLength(1)
      }

      await h.flushTimers(5000)
      expect(h.callsFor("getState")).toHaveLength(2)
    } finally {
      Date.now = realNow
    }
  })

  test("/agy-reload and the popover reload pass the active directory as RPC options", async () => {
    const h = makeHarness()
    h.setModel(ACP_MODEL)
    h.responders.set("getState", (input) =>
      Promise.resolve(stateOf({ sessionID: input.sessionID, connected: true, modelCount: 5 })),
    )
    h.responders.set("warmSession", (input) =>
      Promise.resolve(stateOf({ sessionID: input.sessionID, connected: true })),
    )
    h.responders.set("reloadModels", () => Promise.resolve({ modelCount: 5 }))

    const menu = await openMenuPanel(h, "s1", "/pop")
    findByKey(menu, "agy-reload")!.props!.onPress({ kind: "press" })
    await h.drain()
    expect(h.callsFor("reloadModels")).toEqual([
      { rpcId: "antigravity-acp", method: "reloadModels", input: {}, options: { directory: "/pop" } },
    ])

    h.setRouted({ id: "s1", directory: "/work" })
    const command = h.commands.find((c) => c.slash?.name === "agy-reload")
    command.run()
    await h.drain()
    expect(h.callsFor("reloadModels")[1]).toEqual({
      rpcId: "antigravity-acp",
      method: "reloadModels",
      input: {},
      options: { directory: "/work" },
    })
  })

  test("a slow setMode in session A neither disables nor errors session B", async () => {
    const h = makeHarness()
    h.setModel(ACP_MODEL)
    h.responders.set("getState", (input) =>
      Promise.resolve(stateOf({ sessionID: input.sessionID, connected: true })),
    )
    h.responders.set("warmSession", (input) =>
      Promise.resolve(stateOf({ sessionID: input.sessionID, connected: true })),
    )
    const setMode = deferred<AcpSessionState>()
    h.responders.set("setMode", () => setMode.promise)

    const menuA = await openMenuPanel(h, "s1", "/a")
    findByKey(menuA, "agy-mode-plan")!.props!.onPress({ kind: "press" })
    await h.drain()

    const menuAWhileSaving = h.popovers[0].render(h.makeView()) as UiNode
    expect(findByKey(menuAWhileSaving, "agy-mode-plan")!.props!.disabled).toBe(true)

    const menuB = await openMenuPanel(h, "s2", "/b")
    expect(findByKey(menuB, "agy-mode-plan")!.props!.disabled).toBe(false)
    expect(alertOf(menuB)).toBeUndefined()

    setMode.reject(new Error("boom"))
    await h.drain()
    // Re-open each session's panel (as a user would): A shows its own error, B shows none.
    const menuAAfterError = await openMenuPanel(h, "s1", "/a")
    const alertA = alertOf(menuAAfterError)
    expect(alertA).toBeDefined()
    expect(texts(alertA!).join(" ")).toContain("boom")

    const menuBAfterError = await openMenuPanel(h, "s2", "/b")
    expect(findByKey(menuBAfterError, "agy-mode-plan")!.props!.disabled).toBe(false)
    expect(alertOf(menuBAfterError)).toBeUndefined()
  })

  test("draft composer (no session) disables session controls with an explanation", async () => {
    const h = makeHarness()
    h.setModel(ACP_MODEL)
    const menu = await openMenuPanel(h, undefined, "/draft")

    expect(texts(menu).join("\n")).toContain("Send a message")
    const disabledKeys = buttons(menu)
      .filter((n) => n.props?.disabled === true)
      .map((n) => n.props?.key)
    for (const key of [
      "agy-mode-auto",
      "agy-mode-accept-edits",
      "agy-mode-default",
      "agy-mode-plan",
      "agy-bridge-on",
      "agy-bridge-off",
      "agy-reset",
    ]) {
      expect(disabledKeys).toContain(key)
    }
    expect(disabledKeys).not.toContain("agy-reload")

    expect(h.callsFor("getState")).toHaveLength(0)
    findByKey(menu, "agy-mode-plan")!.props!.onPress?.({ kind: "press" })
    await h.drain()
    expect(h.callsFor("setMode")).toHaveLength(0)
  })

  test("a draft directory change rebuilds the retained menu, so Reload models targets the new workspace", async () => {
    const h = makeHarness()
    h.setModel(ACP_MODEL)
    h.responders.set("reloadModels", () => Promise.resolve({ modelCount: 5 }))
    // One retained popover surface across both drafts, exactly like the host:
    // the same View (and its Memo entries) survives close/reopen.
    const popoverView = h.makeView()
    const popover = h.popovers[0]

    const openDraftPanel = async (directory: string): Promise<UiNode> => {
      const node = renderPill(h, undefined, directory)
      await h.drain()
      h.closePopover()
      findByKey(node, "agy-controls-pill")!.props!.onPress({ kind: "press" })
      await h.drain()
      return popover.render(popoverView) as UiNode
    }

    const menuOne = await openDraftPanel("/draft-one")
    findByKey(menuOne, "agy-reload")!.props!.onPress({ kind: "press" })
    await h.drain()
    expect(h.callsFor("reloadModels")[0].options).toEqual({ directory: "/draft-one" })
    // The reload's signal fires redraw the open surface; the host retains that
    // rebuilt tree under its new version.
    popover.render(popoverView)
    await h.drain()

    // Draft two shares the empty session ID: the retained view must rebuild for
    // the new directory instead of reusing draft-one's handler closures.
    const menuTwo = await openDraftPanel("/draft-two")
    findByKey(menuTwo, "agy-reload")!.props!.onPress({ kind: "press" })
    await h.drain()
    expect(h.callsFor("reloadModels")[1].options).toEqual({ directory: "/draft-two" })
    expect(h.callsFor("reloadModels")[1].options).not.toEqual({ directory: "/draft-one" })

    // Drafts still never trigger a follow-up session fetch.
    expect(h.callsFor("getState")).toHaveLength(0)
    expect(h.callsFor("warmSession")).toHaveLength(0)
  })

  test("keep-warm timer is cancelled when the pill hides behind a non-ACP model", async () => {
    const h = makeHarness()
    h.setModel(ACP_MODEL)
    // Pre-switch fetches settle connected (no poll); after the model switch any
    // wrongful fetch would report starting and leave a visible poll behind.
    let switched = false
    h.responders.set("getState", (input) =>
      Promise.resolve(stateOf({ sessionID: input.sessionID, starting: switched })),
    )
    h.responders.set("warmSession", (input) =>
      Promise.resolve(stateOf({ sessionID: input.sessionID, connected: true })),
    )

    await openMenuPanel(h, "s1", "/w")
    const base = h.callsFor("getState").length
    const baseWarm = h.callsFor("warmSession").length
    expect(h.timers.length).toBe(1)

    // The composer switches to a non-ACP model and the host re-renders the pill:
    // the hide path must cancel the armed keep-warm timer.
    h.setModel({ providerId: "anthropic", modelId: "claude-x", name: "Claude X" })
    switched = true
    expect(renderPill(h, "s1", "/w")).toBeNull()
    expect(h.timers).toHaveLength(0)

    await h.flushTimers(20_000)
    await h.flushTimers(20_000)
    expect(h.callsFor("getState").length).toBe(base)
    expect(h.callsFor("warmSession").length).toBe(baseWarm)
    expect(h.timers).toHaveLength(0)
  })

  test("keep-warm timer re-checks the provider gate at fire time", async () => {
    const h = makeHarness()
    h.setModel(ACP_MODEL)
    let switched = false
    h.responders.set("getState", (input) =>
      Promise.resolve(stateOf({ sessionID: input.sessionID, starting: switched })),
    )
    h.responders.set("warmSession", (input) =>
      Promise.resolve(stateOf({ sessionID: input.sessionID, connected: true })),
    )

    await openMenuPanel(h, "s1", "/w")
    const base = h.callsFor("getState").length
    const baseWarm = h.callsFor("warmSession").length
    expect(h.timers.length).toBe(1)

    // The model switches behind the plugin's back (no pill re-render observed):
    // the timer's own fire-time gate must refuse to fetch — and must therefore
    // never leave a starting poll running for the hidden composer.
    h.setModel({ providerId: "anthropic", modelId: "claude-x", name: "Claude X" })
    switched = true
    await h.flushTimers(20_000)
    await h.flushTimers(20_000)
    expect(h.callsFor("getState").length).toBe(base)
    expect(h.callsFor("warmSession").length).toBe(baseWarm)
    expect(h.timers).toHaveLength(0)
  })

  test("keep-warm timer is invalidated on target change", async () => {
    const h = makeHarness()
    h.setModel(ACP_MODEL)
    h.responders.set("getState", (input) =>
      Promise.resolve(stateOf({ sessionID: input.sessionID, connected: true })),
    )
    h.responders.set("warmSession", (input) =>
      Promise.resolve(stateOf({ sessionID: input.sessionID, connected: true })),
    )

    await openMenuPanel(h, "s1", "/a")
    const afterA = h.callsFor("getState").length
    expect(h.timers.length).toBe(1)

    // Switch the visible composer to session B: A's armed timer must be dropped
    // (B's own keep-warm window arms only when B's panel opens).
    renderPill(h, "s2", "/b")
    await h.drain()
    expect(h.timers).toHaveLength(0)
    const afterB = h.callsFor("getState").length
    expect(afterB).toBeGreaterThan(afterA)

    // Opening B's panel refreshes B (target change) and arms its own window; the
    // keep-warm then refreshes B exactly once more — never A.
    await openMenuPanel(h, "s2", "/b")
    expect(h.timers.length).toBe(1)
    await h.flushTimers(20_000)
    const gets = h.callsFor("getState")
    expect(gets.length).toBe(afterB + 2)
    expect(gets.slice(afterB).every((c) => c.input.sessionID === "s2")).toBe(true)
    expect(h.timers).toHaveLength(0)
  })

  test("a failed menu refresh notifies and the open menu retries on the next window", async () => {
    const h = makeHarness()
    h.setModel(ACP_MODEL)
    let fail = true
    h.responders.set("getState", (input) =>
      fail
        ? Promise.reject(new Error("rpc down"))
        : Promise.resolve(stateOf({ sessionID: input.sessionID, connected: true })),
    )
    h.responders.set("warmSession", (input) =>
      Promise.resolve(stateOf({ sessionID: input.sessionID, connected: true })),
    )

    await openMenuPanel(h, "s1", "/w")
    // The initial fetch and the menu's target-change fetch both fail fast.
    expect(h.callsFor("getState")).toHaveLength(2)
    const versionAfterOpen = h.signalVersion()

    // The keep-warm window retries and fails: the failure must notify so the
    // open menu redraws and re-arms instead of going silent forever.
    await h.flushTimers(20_000)
    expect(h.callsFor("getState")).toHaveLength(3)
    expect(h.signalVersion()).toBeGreaterThan(versionAfterOpen)

    // The redraw re-arms; the next window retries and succeeds (its apply notifies).
    h.popovers[0].render(h.makeView())
    await h.drain()
    fail = false
    const versionBeforeSuccess = h.signalVersion()
    await h.flushTimers(20_000)
    expect(h.callsFor("getState")).toHaveLength(4)
    expect(h.signalVersion()).toBeGreaterThan(versionBeforeSuccess)
  })

  test("a closed menu's keep-warm makes at most one trailing attempt and then stops", async () => {
    const h = makeHarness()
    h.setModel(ACP_MODEL)
    h.responders.set("getState", (input) =>
      Promise.resolve(stateOf({ sessionID: input.sessionID, connected: true })),
    )
    h.responders.set("warmSession", (input) =>
      Promise.resolve(stateOf({ sessionID: input.sessionID, connected: true })),
    )

    await openMenuPanel(h, "s1", "/w")
    const base = h.callsFor("getState").length
    expect(h.timers.length).toBe(1)

    // The popover closes: no further popover renders, ever.
    h.closePopover()
    await h.flushTimers(20_000)
    expect(h.callsFor("getState").length).toBe(base + 1)
    await h.flushTimers(20_000)
    await h.flushTimers(20_000)
    expect(h.callsFor("getState").length).toBe(base + 1)
    expect(h.timers).toHaveLength(0)
  })

  test("RoutedChanged invalidates the armed menu timer before any gate (event-first)", async () => {
    const h = makeHarness()
    h.setModel(ACP_MODEL)
    // After the routing change any wrongful s1 fetch reports starting, so a stale
    // fetch and its follow-on poll cannot hide.
    let routedAway = false
    h.responders.set("getState", (input) =>
      Promise.resolve(
        stateOf({
          sessionID: input.sessionID,
          starting: routedAway && input.sessionID === "s1",
        }),
      ),
    )
    h.responders.set("warmSession", (input) =>
      Promise.resolve(stateOf({ sessionID: input.sessionID, connected: true })),
    )

    // Menu for A is open: keep-warm timer armed, lastMenuTarget = A.
    await openMenuPanel(h, "s1", "/a")
    const s1Fetches = h.callsFor("getState").filter((c) => c.input.sessionID === "s1").length
    expect(h.timers.length).toBe(1)

    // Route to B — event first, with NO pill render / popover open for B afterwards.
    h.setRouted({ id: "s2", directory: "/b" })
    routedAway = true
    h.fireRoutedChanged({ id: "s2", directory: "/b" })
    await h.drain()

    // The handler invalidated the A timer before anything else.
    expect(h.timers).toHaveLength(0)
    expect(h.callsFor("getState").some((c) => c.input.sessionID === "s2")).toBe(true)

    // Advance past where the stale A timer would have fired.
    await h.flushTimers(20_000)
    await h.flushTimers(20_000)
    const gets = h.callsFor("getState")
    // No stale A getState, no A starting poll — exactly one new fetch, for B.
    expect(gets.filter((c) => c.input.sessionID === "s1").length).toBe(s1Fetches)
    expect(gets.length).toBe(s1Fetches + 1)
    expect(gets[gets.length - 1].input).toEqual({ sessionID: "s2" })
    expect(gets[gets.length - 1].options).toEqual({ directory: "/b" })
    expect(h.timers).toHaveLength(0)
  })

  test("non-ACP routing also invalidates the armed menu timer before the gate", async () => {
    const h = makeHarness()
    h.setModel(ACP_MODEL)
    h.responders.set("getState", (input) =>
      Promise.resolve(stateOf({ sessionID: input.sessionID, connected: true })),
    )
    h.responders.set("warmSession", (input) =>
      Promise.resolve(stateOf({ sessionID: input.sessionID, connected: true })),
    )

    await openMenuPanel(h, "s1", "/a")
    const base = h.callsFor("getState").length
    expect(h.timers.length).toBe(1)

    // The routed session changes while the composer shows a non-ACP model: the
    // provider gate would early-return, but the invalidation runs first.
    h.setModel({ providerId: "anthropic", modelId: "claude-x", name: "Claude X" })
    h.fireRoutedChanged({ id: "s2", directory: "/b" })
    await h.drain()
    expect(h.timers).toHaveLength(0)

    await h.flushTimers(20_000)
    await h.flushTimers(20_000)
    expect(h.callsFor("getState").length).toBe(base)
    expect(h.timers).toHaveLength(0)
  })

  test("keep-warm fire-time check refuses targets the router has moved away from", async () => {
    const h = makeHarness()
    h.setModel(ACP_MODEL)
    h.responders.set("getState", (input) =>
      Promise.resolve(stateOf({ sessionID: input.sessionID, connected: true })),
    )
    h.responders.set("warmSession", (input) =>
      Promise.resolve(stateOf({ sessionID: input.sessionID, connected: true })),
    )

    await openMenuPanel(h, "s1", "/a")
    const base = h.callsFor("getState").length
    expect(h.timers.length).toBe(1)

    // The router moved to B but no RoutedChanged reached the plugin (missed
    // event): the fire-time routed-session check must still refuse the A fetch.
    h.setRouted({ id: "s2", directory: "/b" })
    await h.flushTimers(20_000)
    await h.flushTimers(20_000)
    expect(h.callsFor("getState").length).toBe(base)
    expect(h.timers).toHaveLength(0)
  })

  test("routing another ACP session and a server reconnect refresh that session", async () => {
    const h = makeHarness()
    h.setModel(ACP_MODEL)
    h.responders.set("getState", (input) =>
      Promise.resolve(stateOf({ sessionID: input.sessionID, connected: true })),
    )
    h.responders.set("warmSession", (input) =>
      Promise.resolve(stateOf({ sessionID: input.sessionID, connected: true })),
    )
    renderPill(h, "s1", "/a")
    await h.drain()
    const base = h.callsFor("getState").length

    h.fireRoutedChanged({ id: "s2", directory: "/b" })
    await h.drain()
    let gets = h.callsFor("getState")
    expect(gets.length).toBe(base + 1)
    expect(gets[gets.length - 1].input).toEqual({ sessionID: "s2" })
    expect(gets[gets.length - 1].options).toEqual({ directory: "/b" })

    h.fireServerConnected(true)
    await h.drain()
    gets = h.callsFor("getState")
    expect(gets.length).toBe(base + 2)
    expect(gets[gets.length - 1].input).toEqual({ sessionID: "s2" })
  })

  test("routing changes never fetch or warm when a non-ACP model is selected", async () => {
    const h = makeHarness()
    h.setModel({ providerId: "anthropic", modelId: "claude-x", name: "Claude X" })
    h.responders.set("getState", (input) =>
      Promise.resolve(stateOf({ sessionID: input.sessionID, connected: true })),
    )

    h.fireRoutedChanged({ id: "s9", directory: "/x" })
    h.fireServerConnected(true)
    await h.drain()
    expect(h.callsFor("getState")).toHaveLength(0)
    expect(h.callsFor("warmSession")).toHaveLength(0)
  })

  test("reload refreshes only the active session (no fan-out, no duplicate fetch)", async () => {
    const h = makeHarness()
    h.setModel(ACP_MODEL)
    h.responders.set("getState", (input) =>
      Promise.resolve(stateOf({ sessionID: input.sessionID, connected: true, modelCount: 5 })),
    )
    h.responders.set("warmSession", (input) =>
      Promise.resolve(stateOf({ sessionID: input.sessionID, connected: true })),
    )
    h.responders.set("reloadModels", () => Promise.resolve({ modelCount: 5 }))

    renderPill(h, "s1", "/w")
    await h.drain()
    renderPill(h, "s2", "/w")
    await h.drain()
    const base = h.callsFor("getState").length
    expect(base).toBe(2)

    h.setRouted({ id: "s1", directory: "/w" })
    const command = h.commands.find((c) => c.slash?.name === "agy-reload")
    command.run()
    await h.drain()
    const after = h.callsFor("getState")
    expect(after.length).toBe(base + 1)
    expect(after[after.length - 1].input).toEqual({ sessionID: "s1" })
  })
})

describe("per-session timers pause when the pill hides or the route moves", () => {
  test("a starting poll pauses when the pill hides and resumes when the session is visible again", async () => {
    const h = makeHarness()
    h.setModel(ACP_MODEL)
    // warmSession applies starting:true, so the bounded poll is ALREADY ACTIVE
    // before the provider switch.
    h.responders.set("getState", (input) =>
      Promise.resolve(stateOf({ sessionID: input.sessionID, starting: true })),
    )
    h.responders.set("warmSession", (input) =>
      Promise.resolve(stateOf({ sessionID: input.sessionID, starting: true })),
    )

    renderPill(h, "s1", "/w")
    await h.drain()
    expect(h.timers).toHaveLength(1)
    const base = h.callsFor("getState").length

    // ACP -> non-ACP: the pill hides; the poll must stop with no background RPC.
    h.setModel({ providerId: "anthropic", modelId: "claude-x", name: "Claude X" })
    expect(renderPill(h, "s1", "/w")).toBeNull()
    expect(h.timers).toHaveLength(0)
    await h.flushTimers(60_000)
    expect(h.callsFor("getState").length).toBe(base)
    expect(h.timers).toHaveLength(0)

    // Selecting the ACP model again: the visible session resumes its own poll.
    h.setModel(ACP_MODEL)
    renderPill(h, "s1", "/w")
    await h.drain()
    expect(h.timers).toHaveLength(1)
    await h.flushTimers(60_000)
    const gets = h.callsFor("getState")
    expect(gets.length).toBeGreaterThan(base)
    expect(gets[gets.length - 1].input).toEqual({ sessionID: "s1" })
  })

  test("a cooldown tick pauses when the pill hides and never fetches behind it", async () => {
    const h = makeHarness()
    h.setModel(ACP_MODEL)
    const until = Date.now() + 5_000
    const cooldown = (sessionID: string) =>
      stateOf({ sessionID, cooldownUntil: until, lastError: "quota" })
    h.responders.set("getState", (input) => Promise.resolve(cooldown(input.sessionID)))
    h.responders.set("warmSession", (input) => Promise.resolve(cooldown(input.sessionID)))

    renderPill(h, "s1", "/w")
    await h.drain()
    expect(h.timers).toHaveLength(1)
    const base = h.callsFor("getState").length

    // ACP -> non-ACP with the cooldown countdown already active: the tick stops,
    // so the expiry refetch never fires behind the hidden pill.
    h.setModel({ providerId: "anthropic", modelId: "claude-x", name: "Claude X" })
    expect(renderPill(h, "s1", "/w")).toBeNull()
    expect(h.timers).toHaveLength(0)
    await h.flushTimers(60_000)
    expect(h.callsFor("getState").length).toBe(base)
    expect(h.timers).toHaveLength(0)
  })

  test("an A->B route change pauses the old session's starting poll and never fetches it again", async () => {
    const h = makeHarness()
    h.setModel(ACP_MODEL)
    h.responders.set("getState", (input) =>
      Promise.resolve(stateOf({ sessionID: input.sessionID, starting: true })),
    )
    h.responders.set("warmSession", (input) =>
      Promise.resolve(stateOf({ sessionID: input.sessionID, starting: true })),
    )

    renderPill(h, "s1", "/a")
    await h.drain()
    expect(h.timers).toHaveLength(1)
    const s1Gets = h.callsFor("getState").filter((c) => c.input.sessionID === "s1").length

    // Route to B: s1's poll pauses; s2 becomes the visible target and polls itself.
    renderPill(h, "s2", "/b")
    await h.drain()
    expect(h.timers).toHaveLength(1)
    await h.flushTimers(60_000)
    const gets = h.callsFor("getState")
    expect(gets.filter((c) => c.input.sessionID === "s1").length).toBe(s1Gets)
    expect(gets.filter((c) => c.input.sessionID === "s2").length).toBeGreaterThan(0)
  })

  test("a cooldown tick on the routed-away session stops at the A->B switch", async () => {
    const h = makeHarness()
    h.setModel(ACP_MODEL)
    const until = Date.now() + 5_000
    h.responders.set("getState", (input) =>
      Promise.resolve(
        input.sessionID === "s2"
          ? stateOf({ sessionID: "s2", connected: true })
          : stateOf({ sessionID: input.sessionID, cooldownUntil: until, lastError: "quota" }),
      ),
    )
    h.responders.set("warmSession", (input) =>
      Promise.resolve(
        input.sessionID === "s2"
          ? stateOf({ sessionID: "s2", connected: true })
          : stateOf({ sessionID: input.sessionID, cooldownUntil: until, lastError: "quota" }),
      ),
    )

    renderPill(h, "s1", "/a")
    await h.drain()
    expect(h.timers).toHaveLength(1)
    const s1Gets = h.callsFor("getState").filter((c) => c.input.sessionID === "s1").length

    renderPill(h, "s2", "/b")
    await h.drain()
    // s2 is connected (no timers); s1's tick is cancelled.
    expect(h.timers).toHaveLength(0)

    // s1's cooldown would expire inside this window; paused, it must not refetch.
    await h.flushTimers(60_000)
    expect(h.callsFor("getState").filter((c) => c.input.sessionID === "s1").length).toBe(s1Gets)
    expect(h.timers).toHaveLength(0)
  })

  test("the routed-change event itself pauses running timers before the pill re-renders", async () => {
    const h = makeHarness()
    h.setModel(ACP_MODEL)
    h.responders.set("getState", (input) =>
      Promise.resolve(stateOf({ sessionID: input.sessionID, starting: true })),
    )
    h.responders.set("warmSession", (input) =>
      Promise.resolve(stateOf({ sessionID: input.sessionID, starting: true })),
    )
    renderPill(h, "s1", "/a")
    await h.drain()
    expect(h.timers).toHaveLength(1)
    const s1Gets = h.callsFor("getState").filter((c) => c.input.sessionID === "s1").length

    // The route event arrives with no pill render afterwards: s1's poll must stop
    // anyway, and s2 (fetched by the handler but not yet visible) stays paused.
    h.setRouted({ id: "s2", directory: "/b" })
    h.fireRoutedChanged({ id: "s2", directory: "/b" })
    await h.drain()
    expect(h.timers).toHaveLength(0)
    await h.flushTimers(60_000)
    const gets = h.callsFor("getState")
    expect(gets.filter((c) => c.input.sessionID === "s1").length).toBe(s1Gets)
    expect(gets.filter((c) => c.input.sessionID === "s2").length).toBe(1)
    expect(h.timers).toHaveLength(0)
  })
})

describe("explicit commands use the routed session only", () => {
  test("real-session -> draft: /agy-reload and /agy-reset never reuse the historical session", async () => {
    const h = makeHarness()
    h.setModel(ACP_MODEL)
    h.responders.set("getState", (input) =>
      Promise.resolve(stateOf({ sessionID: input.sessionID, connected: true, modelCount: 5 })),
    )
    h.responders.set("warmSession", (input) =>
      Promise.resolve(stateOf({ sessionID: input.sessionID, connected: true })),
    )
    h.responders.set("reloadModels", () => Promise.resolve({ modelCount: 5 }))

    // A real session first: the pill records it as the last visible session.
    renderPill(h, "s1", "/w")
    await h.drain()
    const base = h.callsFor("getState").length

    // Switch to a draft: no routed session, a different composer directory.
    h.setRouted(null)
    h.setDirectory("/draft")

    const reload = h.commands.find((c) => c.slash?.name === "agy-reload")
    reload.run()
    await h.drain()
    // The catalog reloads for the draft's directory; no follow-up session fetch
    // reuses the historical s1 target.
    expect(h.callsFor("reloadModels")).toHaveLength(1)
    expect(h.callsFor("reloadModels")[0].options).toEqual({ directory: "/draft" })
    expect(h.callsFor("getState").length).toBe(base)

    const reset = h.commands.find((c) => c.slash?.name === "agy-reset")
    reset.run()
    await h.drain()
    expect(h.callsFor("resetSession")).toHaveLength(0)
    expect(
      h.toasts.some((t) => t.kind === "error" && t.description === "No active session to reset."),
    ).toBe(true)

    // Back on the real session: the reload pairs the catalog with that session's
    // own state fetch.
    h.setRouted({ id: "s1", directory: "/w" })
    reload.run()
    await h.drain()
    expect(h.callsFor("reloadModels")[1].options).toEqual({ directory: "/w" })
    expect(h.callsFor("getState").length).toBe(base + 1)
    expect(h.callsFor("getState")[base].input).toEqual({ sessionID: "s1" })
  })

  test("/agy-reset sends the routed directory even when the store was never primed", async () => {
    const h = makeHarness()
    // Non-ACP model: the pill never renders, so nothing primes the routed
    // session's store entry — the exact path where the directory used to drop.
    h.setModel({ providerId: "anthropic", modelId: "claude-x", name: "Claude X" })
    h.setRouted({ id: "s-reset", directory: "/reset-workspace" })
    h.responders.set("resetSession", (input) =>
      Promise.resolve(stateOf({ sessionID: input.sessionID, connected: true })),
    )

    const command = h.commands.find((c) => c.slash?.name === "agy-reset")
    command.run()
    await h.drain()

    expect(h.callsFor("resetSession")).toEqual([
      {
        rpcId: "antigravity-acp",
        method: "resetSession",
        input: { sessionID: "s-reset" },
        options: { directory: "/reset-workspace" },
      },
    ])
    expect(h.toasts.some((t) => t.kind === "success" && t.title === "Antigravity ACP session reset")).toBe(true)
  })
})
