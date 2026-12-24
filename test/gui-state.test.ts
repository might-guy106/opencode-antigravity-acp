import { describe, expect, test } from "bun:test"
import type { AcpSessionState } from "../src/rpc.js"
import { createAcpGuiStore } from "../gui/state.js"

type Pending = { handle: number; at: number; fn: () => void }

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

function makeHost(options: { backoffMs?: number } = {}) {
  let clock = 1_000_000
  let handleSeq = 0
  const queue: Pending[] = []
  const cancelled = new Set<number>()
  const calls: { method: string; input: Record<string, unknown>; directory?: string }[] = []
  const responders = new Map<string, (input: Record<string, unknown>) => Promise<unknown>>()
  let notifyCount = 0

  const host = {
    now: () => clock,
    backoffMs: options.backoffMs,
    call: (
      method: string,
      input: Record<string, unknown>,
      directory?: string,
    ): Promise<unknown> => {
      calls.push({ method, input, directory })
      const responder = responders.get(method)
      if (!responder) return Promise.reject(new Error(`no responder for ${method}`))
      return responder(input)
    },
    schedule: (ms: number, fn: () => void) => {
      const handle = ++handleSeq
      queue.push({ handle, at: clock + ms, fn })
      return handle
    },
    cancel: (handle: unknown) => {
      cancelled.add(handle as number)
    },
    notify: () => {
      notifyCount += 1
    },
  }

  async function drain(): Promise<void> {
    for (let i = 0; i < 10; i++) await Promise.resolve()
  }

  /** Run every scheduled task due at or before clock + ms, in time order. */
  async function flush(ms = 0): Promise<void> {
    const deadline = clock + ms
    for (;;) {
      queue.sort((a, b) => a.at - b.at)
      const next = queue.find((p) => p.at <= deadline && !cancelled.has(p.handle))
      if (!next) break
      const index = queue.indexOf(next)
      queue.splice(index, 1)
      clock = Math.max(clock, next.at)
      next.fn()
      await drain()
    }
    clock = Math.max(clock, deadline)
    await drain()
  }

  return {
    host,
    calls,
    responders,
    queue,
    cancelled,
    /** Timers not yet cancelled (the raw queue keeps cancelled entries). */
    pendingCount: () => queue.filter((p) => !cancelled.has(p.handle)).length,
    notifyCount: () => notifyCount,
    clock: () => clock,
    advance: (ms: number) => {
      clock += ms
    },
    drain,
    flush,
    /** Manual deferred so tests control response order. */
    deferred: <T,>() => {
      let resolve!: (value: T) => void
      let reject!: (err: unknown) => void
      const promise = new Promise<T>((res, rej) => {
        resolve = res
        reject = rej
      })
      return { promise, resolve, reject }
    },
  }
}

describe("gui state store", () => {
  test("applies state per session and keeps session switches isolated", async () => {
    const h = makeHost()
    const store = createAcpGuiStore(h.host)
    const first = h.deferred<AcpSessionState>()
    const second = h.deferred<AcpSessionState>()
    h.responders.set("getState", (input) =>
      input.sessionID === "s1" ? first.promise : second.promise,
    )

    store.ensureReady("s1", "/dir-one")
    store.ensureReady("s2", "/dir-two")
    expect(store.entry("s1").directory).toBe("/dir-one")
    expect(store.entry("s2").directory).toBe("/dir-two")

    second.resolve(stateOf({ sessionID: "s2", mode: "plan", connected: true }))
    await h.drain()
    first.resolve(stateOf({ sessionID: "s1", mode: "accept-edits", starting: true }))
    await h.drain()

    expect(store.get("s1")?.mode).toBe("accept-edits")
    expect(store.get("s1")?.starting).toBe(true)
    expect(store.get("s2")?.mode).toBe("plan")
    expect(store.get("s2")?.connected).toBe(true)
    store.dispose()
  })

  test("out-of-order responses cannot overwrite newer state", async () => {
    const h = makeHost()
    const store = createAcpGuiStore(h.host)
    const stale = h.deferred<AcpSessionState>()
    const fresh = h.deferred<AcpSessionState>()
    h.responders.set("getState", () => stale.promise)
    h.responders.set("warmSession", () => fresh.promise)

    store.fetch("s1", undefined, true)
    store.warm("s1", undefined)
    expect(h.calls.map((c) => c.method)).toEqual(["getState", "warmSession"])

    fresh.resolve(stateOf({ sessionID: "s1", starting: true, connected: false }))
    await h.drain()
    stale.resolve(stateOf({ sessionID: "s1", starting: false, connected: false }))
    await h.drain()

    expect(store.get("s1")?.starting).toBe(true)
    expect(store.entry("s1").appliedGen).toBe(2)
    store.dispose()
  })

  test("a late mutation response never overwrites a newer setCodeMode", async () => {
    const h = makeHost()
    const store = createAcpGuiStore(h.host)
    const resetResult = h.deferred<AcpSessionState>()
    const codeModeResult = h.deferred<AcpSessionState>()
    h.responders.set("resetSession", () => resetResult.promise)
    h.responders.set("setCodeMode", () => codeModeResult.promise)

    const reset = store.runAction("s1", "resetSession", {})
    const code = store.runAction("s1", "setCodeMode", { codeModeEnabled: false })
    codeModeResult.resolve(stateOf({ sessionID: "s1", codeModeEnabled: false, connected: true }))
    await code
    resetResult.resolve(stateOf({ sessionID: "s1", codeModeEnabled: true, connected: false }))
    await reset
    await h.drain()

    expect(store.get("s1")?.codeModeEnabled).toBe(false)
    expect(store.get("s1")?.connected).toBe(true)
    expect(store.entry("s1").mutating).toBe(0)
    store.dispose()
  })

  test("runAction sends an explicit directory, primes the entry, and keeps the captured one otherwise", async () => {
    const h = makeHost()
    const store = createAcpGuiStore(h.host)
    h.responders.set("resetSession", (input) =>
      Promise.resolve(stateOf({ sessionID: input.sessionID, connected: true })),
    )

    await store.runAction("s1", "resetSession", {}, "/reset-workspace")
    await h.drain()
    expect(h.calls[0]).toEqual({
      method: "resetSession",
      input: { sessionID: "s1" },
      directory: "/reset-workspace",
    })
    expect(store.entry("s1").directory).toBe("/reset-workspace")

    // Without an explicit directory the entry's captured one is reused as before.
    await store.runAction("s1", "resetSession", {})
    await h.drain()
    expect(h.calls[1].directory).toBe("/reset-workspace")
    store.dispose()
  })

  test("non-forced fetches skip loading sessions and back off after failures", async () => {
    const h = makeHost({ backoffMs: 10_000 })
    const store = createAcpGuiStore(h.host)
    const result = h.deferred<AcpSessionState>()
    h.responders.set("getState", () => result.promise)

    store.fetch("s1", undefined, false)
    store.fetch("s1", undefined, false)
    expect(h.calls.length).toBe(1)

    result.reject(new Error("boom"))
    await h.drain()
    expect(store.entry("s1").failedAt).toBe(h.clock())

    store.fetch("s1", undefined, false)
    expect(h.calls.length).toBe(1)
    h.advance(10_000)
    store.fetch("s1", undefined, false)
    expect(h.calls.length).toBe(2)
    store.dispose()
  })

  test("warm retries after a quiet no-op once the backoff elapses", async () => {
    const h = makeHost({ backoffMs: 10_000 })
    const store = createAcpGuiStore(h.host)
    const warm = h.deferred<AcpSessionState>()
    h.responders.set("warmSession", () => warm.promise)

    store.warm("s1", undefined)
    warm.resolve(stateOf({ sessionID: "s1", starting: false, connected: false }))
    await h.drain()
    expect(store.entry("s1").warmFailedAt).toBe(h.clock())

    store.warm("s1", undefined)
    expect(h.calls.filter((c) => c.method === "warmSession").length).toBe(1)

    h.advance(10_000)
    store.warm("s1", undefined)
    expect(h.calls.filter((c) => c.method === "warmSession").length).toBe(2)
    store.dispose()
  })

  test("warm failures back off and a settled starting session allows retry", async () => {
    const h = makeHost({ backoffMs: 10_000 })
    const store = createAcpGuiStore(h.host)
    const warm = h.deferred<AcpSessionState>()
    h.responders.set("warmSession", () => warm.promise)

    store.warm("s1", undefined)
    warm.reject(new Error("agy missing"))
    await h.drain()
    expect(store.entry("s1").warming).toBe(false)
    store.warm("s1", undefined)
    expect(h.calls.filter((c) => c.method === "warmSession").length).toBe(1)

    h.advance(10_000)
    const retry = h.deferred<AcpSessionState>()
    h.responders.set("warmSession", () => retry.promise)
    store.warm("s1", undefined)
    retry.resolve(stateOf({ sessionID: "s1", starting: true }))
    await h.drain()
    // Starting settled without connecting: the quiet miss must allow a later retry.
    expect(store.get("s1")?.starting).toBe(true)
    const settle = h.deferred<AcpSessionState>()
    h.responders.set("getState", () => settle.promise)
    store.fetch("s1", undefined, true)
    settle.resolve(stateOf({ sessionID: "s1", starting: false, connected: false }))
    await h.drain()
    expect(store.entry("s1").warmFailedAt).toBeGreaterThan(0)
    store.dispose()
  })

  test("warm skips sessions that are connected, starting or in cooldown", async () => {
    const h = makeHost()
    const store = createAcpGuiStore(h.host)
    h.responders.set("getState", () => Promise.resolve(stateOf({ sessionID: "s1", connected: true })))
    store.fetch("s1", undefined, true)
    await h.drain()
    store.warm("s1", undefined)
    expect(h.calls.some((c) => c.method === "warmSession")).toBe(false)

    h.responders.set(
      "getState",
      () => Promise.resolve(stateOf({ sessionID: "s1", starting: true })),
    )
    store.fetch("s1", undefined, true)
    await h.drain()
    store.warm("s1", undefined)
    expect(h.calls.some((c) => c.method === "warmSession")).toBe(false)

    h.responders.set(
      "getState",
      () => Promise.resolve(stateOf({ sessionID: "s1", cooldownUntil: h.clock() + 30_000 })),
    )
    store.fetch("s1", undefined, true)
    await h.drain()
    store.warm("s1", undefined)
    expect(h.calls.some((c) => c.method === "warmSession")).toBe(false)
    store.dispose()
  })

  test("starting poll refetches with exponential backoff until the session settles", async () => {
    const h = makeHost()
    const store = createAcpGuiStore(h.host)
    let starting = true
    h.responders.set(
      "getState",
      () => Promise.resolve(stateOf({ sessionID: "s1", starting, connected: false })),
    )
    h.responders.set(
      "warmSession",
      () => Promise.resolve(stateOf({ sessionID: "s1", starting: true, connected: false })),
    )

    store.ensureReady("s1", undefined)
    await h.drain()
    expect(h.queue.length).toBe(1)

    await h.flush(1500)
    expect(h.calls.filter((c) => c.method === "getState").length).toBe(2)
    await h.flush(3000)
    expect(h.calls.filter((c) => c.method === "getState").length).toBe(3)

    starting = false
    h.responders.set("getState", () => Promise.resolve(stateOf({ sessionID: "s1", connected: true })))
    await h.flush(6000)
    expect(store.get("s1")?.connected).toBe(true)
    const pollsBefore = h.calls.filter((c) => c.method === "getState").length
    await h.flush(60_000)
    expect(h.calls.filter((c) => c.method === "getState").length).toBe(pollsBefore)
    store.dispose()
  })

  test("a rejected poll re-arms the bounded poll until the session settles", async () => {
    const h = makeHost()
    const store = createAcpGuiStore(h.host)
    const warm = h.deferred()
    let fail = true
    h.responders.set("warmSession", () => warm.promise)
    h.responders.set("getState", () =>
      fail ? Promise.reject(new Error("rpc down")) : Promise.resolve(stateOf({ sessionID: "s1", connected: true })),
    )

    store.warm("s1", undefined)
    warm.resolve(stateOf({ sessionID: "s1", starting: true }))
    await h.drain()
    expect(store.get("s1")?.starting).toBe(true)
    expect(h.queue.length).toBe(1)

    const notesBeforePoll = h.notifyCount()
    await h.flush(1500)
    // Rejected refresh: failure recorded, the bounded poll is re-armed (3s backoff)
    // and the UI is notified, so the pill does not pin "Starting...".
    expect(store.entry("s1").failedAt).toBe(h.clock())
    expect(h.queue.length).toBe(1)
    expect(h.notifyCount()).toBe(notesBeforePoll + 1)

    await h.flush(3000)
    expect(h.calls.filter((c) => c.method === "getState").length).toBe(2)
    fail = false
    await h.flush(6000)
    expect(h.calls.filter((c) => c.method === "getState").length).toBe(3)
    expect(store.get("s1")?.connected).toBe(true)
    const pollsBefore = h.calls.filter((c) => c.method === "getState").length
    await h.flush(60_000)
    expect(h.calls.filter((c) => c.method === "getState").length).toBe(pollsBefore)
    store.dispose()
  })

  test("ensureReady race: the starting poll survives a skipped fetch while the initial fetch is pending", async () => {
    const h = makeHost()
    const store = createAcpGuiStore(h.host)
    const initial = h.deferred<AcpSessionState>()
    let calls = 0
    h.responders.set("getState", () => {
      calls += 1
      if (calls === 1) return initial.promise
      return Promise.resolve(stateOf({ sessionID: "s1", connected: true }))
    })
    h.responders.set("warmSession", () =>
      Promise.resolve(stateOf({ sessionID: "s1", starting: true })),
    )

    // ensureReady issues the initial getState (still pending) and the warm; the warm
    // applies starting=true and arms the first poll while that fetch is in flight.
    store.ensureReady("s1", undefined)
    await h.drain()
    expect(store.get("s1")?.starting).toBe(true)
    expect(h.calls.filter((c) => c.method === "getState").length).toBe(1)
    expect(h.queue.length).toBe(1)

    // The poll fires into the still-pending initial fetch: skipped, but re-armed.
    await h.flush(1500)
    expect(h.calls.filter((c) => c.method === "getState").length).toBe(1)
    expect(store.entry("s1").loading).toBe(true)
    expect(h.queue.length).toBe(1)

    // The stale initial response is discarded; the poll stays armed either way.
    initial.resolve(stateOf({ sessionID: "s1", starting: true }))
    await h.drain()
    expect(store.entry("s1").loading).toBe(false)
    expect(h.calls.filter((c) => c.method === "getState").length).toBe(1)
    expect(h.queue.length).toBe(1)

    // The next poll runs for real and settles the session; polling then stops.
    await h.flush(3000)
    expect(h.calls.filter((c) => c.method === "getState").length).toBe(2)
    expect(store.get("s1")?.connected).toBe(true)
    const pollsBefore = h.calls.filter((c) => c.method === "getState").length
    await h.flush(60_000)
    expect(h.calls.filter((c) => c.method === "getState").length).toBe(pollsBefore)
    store.dispose()
  })

  test("cooldown ticks each second, then refetches exactly once at expiry", async () => {
    const h = makeHost()
    const store = createAcpGuiStore(h.host)
    const until = h.clock() + 3000
    h.responders.set("getState", () => Promise.resolve(stateOf({ sessionID: "s1", cooldownUntil: until })))
    store.fetch("s1", undefined, true)
    await h.drain()
    expect(store.entry("s1").tickHandle).not.toBeNull()

    const notesAtStart = h.notifyCount()
    await h.flush(1000)
    expect(h.notifyCount()).toBeGreaterThan(notesAtStart)
    const fetches = h.calls.filter((c) => c.method === "getState").length
    await h.flush(2000)
    expect(h.calls.filter((c) => c.method === "getState").length).toBe(fetches + 1)

    const after = h.calls.filter((c) => c.method === "getState").length
    await h.flush(10_000)
    expect(h.calls.filter((c) => c.method === "getState").length).toBe(after)
    store.dispose()
  })

  test("dispose cancels timers and drops every later response", async () => {
    const h = makeHost()
    const store = createAcpGuiStore(h.host)
    const result = h.deferred<AcpSessionState>()
    h.responders.set("getState", () => result.promise)
    h.responders.set("warmSession", () => Promise.resolve(stateOf({ sessionID: "s1", starting: true })))

    store.ensureReady("s1", undefined)
    await h.drain()
    const handles = h.queue.map((p) => p.handle)
    expect(handles.length).toBeGreaterThan(0)

    store.dispose()
    expect(store.isDisposed()).toBe(true)
    for (const handle of handles) expect(h.cancelled.has(handle)).toBe(true)

    const notes = h.notifyCount()
    const calls = h.calls.length
    result.resolve(stateOf({ sessionID: "s1", connected: true }))
    await h.drain()
    expect(h.notifyCount()).toBe(notes)
    expect(store.sessionIds()).toEqual([])
    store.fetch("s1", undefined, true)
    store.warm("s1", undefined)
    await expect(store.runAction("s1", "resetSession", {})).rejects.toThrow("disposed")
    expect(h.calls.length).toBe(calls)
  })

  test("pause stops an active starting poll and blocks re-arms until ensureReady resumes", async () => {
    const h = makeHost()
    const store = createAcpGuiStore(h.host)
    const pending = h.deferred<AcpSessionState>()
    let respond = () => pending.promise
    h.responders.set("getState", () => respond())
    h.responders.set("warmSession", () =>
      Promise.resolve(stateOf({ sessionID: "s1", starting: true })),
    )

    store.ensureReady("s1", undefined)
    await h.drain()
    expect(h.pendingCount()).toBe(1)
    pending.resolve(stateOf({ sessionID: "s1", starting: true }))
    await h.drain()

    // The poll is already active when the session's pill hides.
    store.pause("s1")
    expect(h.pendingCount()).toBe(0)

    // A response landing after the pause must not re-arm anything.
    const late = h.deferred<AcpSessionState>()
    respond = () => late.promise
    store.fetch("s1", undefined, true)
    late.resolve(stateOf({ sessionID: "s1", starting: true }))
    await h.drain()
    expect(h.pendingCount()).toBe(0)

    await h.flush(60_000)
    const callsAtPause = h.calls.filter((c) => c.method === "getState").length
    expect(h.calls.filter((c) => c.method === "getState").length).toBe(callsAtPause)

    // Visible again: ensureReady resumes the poll for the still-starting session.
    store.ensureReady("s1", undefined)
    expect(h.pendingCount()).toBe(1)
    respond = () => Promise.resolve(stateOf({ sessionID: "s1", connected: true }))
    await h.flush(12_000)
    expect(store.get("s1")?.connected).toBe(true)
    expect(h.pendingCount()).toBe(0)
    store.dispose()
  })

  test("pauseAll stops every session's cooldown tick; ensureReady resumes the visible one", async () => {
    const h = makeHost()
    const store = createAcpGuiStore(h.host)
    const until = h.clock() + 3_000
    h.responders.set(
      "getState",
      () => Promise.resolve(stateOf({ sessionID: "s1", cooldownUntil: until })),
    )
    h.responders.set(
      "warmSession",
      () => Promise.resolve(stateOf({ sessionID: "s1", cooldownUntil: until })),
    )

    store.ensureReady("s1", undefined)
    await h.drain()
    expect(h.pendingCount()).toBe(1)

    store.pauseAll()
    expect(h.pendingCount()).toBe(0)
    // Part of the countdown passes while paused: the cancelled tick must not refetch.
    await h.flush(1_000)
    expect(h.calls.filter((c) => c.method === "getState").length).toBe(1)

    // Visible again while still in cooldown: the tick resumes and refetches
    // exactly once at expiry.
    store.ensureReady("s1", undefined)
    expect(h.pendingCount()).toBe(1)
    await h.flush(5_000)
    expect(h.calls.filter((c) => c.method === "getState").length).toBe(2)
    expect(h.pendingCount()).toBe(0)
    store.dispose()
  })

  test("pausing an unknown session is a no-op and pausing twice keeps handles cleared", async () => {
    const h = makeHost()
    const store = createAcpGuiStore(h.host)
    store.pause("ghost")
    expect(store.sessionIds()).toEqual([])

    h.responders.set("getState", () =>
      Promise.resolve(stateOf({ sessionID: "s1", starting: true })),
    )
    h.responders.set("warmSession", () =>
      Promise.resolve(stateOf({ sessionID: "s1", starting: true })),
    )
    store.ensureReady("s1", undefined)
    await h.drain()
    const handles = h.queue.map((p) => p.handle)
    expect(handles.length).toBe(1)

    store.pause("s1")
    store.pause("s1")
    for (const handle of handles) expect(h.cancelled.has(handle)).toBe(true)
    expect(h.pendingCount()).toBe(0)
    store.dispose()
  })
})
