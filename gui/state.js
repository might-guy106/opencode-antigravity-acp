// Per-session GUI state store for the Antigravity ACP plugin.
// CommonJS (Psychoscript loads gui/*.js directly); no host imports: the window half
// (gui/init.js) injects `call`, `schedule`, `cancel`, `notify` and `now`, so bun tests
// can drive every async path with a fake clock.
//
// Safety rules encoded here:
// - Every RPC captures a per-session generation at issue time; only the newest
//   generation may install state, so out-of-order responses never overwrite newer state.
// - Entries are keyed by sessionID, so session switches stay isolated.
// - A rejected refresh while the session is still starting re-arms the bounded
//   backoff poll, so the pill never pins "Starting...".
// - pause()/pauseAll() stop a session's background starting/cooldown timers (and
//   block their re-arms) while its pill is hidden or the route moved away;
//   ensureReady() marks the visible target live again and re-arms its timers.
// - `dispose()` stops timers and makes every later apply/fetch/warm a no-op.

const DEFAULT_BACKOFF_MS = 10_000
const DEFAULT_STARTING_POLL_MIN_MS = 1500
const DEFAULT_STARTING_POLL_MAX_MS = 12_000
const DEFAULT_COOLDOWN_TICK_MS = 1000

/**
 * @typedef {object} AcpGuiStoreHost
 * @property {(method: string, input: Record<string, unknown>, directory?: string) => Promise<unknown>} call
 * @property {(ms: number, fn: () => void) => unknown} schedule
 * @property {(handle: unknown) => void} [cancel]
 * @property {() => void} [notify]
 * @property {() => number} [now]
 * @property {number} [backoffMs]
 * @property {number} [startingPollMinMs]
 * @property {number} [startingPollMaxMs]
 * @property {number} [cooldownTickMs]
 */

/**
 * @typedef {object} AcpGuiEntry
 * @property {string} sessionID
 * @property {string} directory
 * @property {any} state
 * @property {boolean} loaded
 * @property {boolean} loading
 * @property {number} loadingGen
 * @property {number} failedAt
 * @property {boolean} warming
 * @property {number} warmFailedAt
 * @property {number} gen
 * @property {number} appliedGen
 * @property {number} mutating
 * @property {number} pollAttempts
 * @property {unknown} pollHandle
 * @property {unknown} tickHandle
 * @property {number} cooldownHandled
 * @property {boolean} paused
 */

/**
 * @param {AcpGuiStoreHost} host
 */
function createAcpGuiStore(host) {
  const call = host.call
  const schedule = host.schedule
  const cancel = host.cancel || (() => {})
  const notify = host.notify || (() => {})
  const now = host.now || (() => Date.now())
  const backoffMs = typeof host.backoffMs === "number" ? host.backoffMs : DEFAULT_BACKOFF_MS
  const pollMinMs =
    typeof host.startingPollMinMs === "number" ? host.startingPollMinMs : DEFAULT_STARTING_POLL_MIN_MS
  const pollMaxMs =
    typeof host.startingPollMaxMs === "number" ? host.startingPollMaxMs : DEFAULT_STARTING_POLL_MAX_MS
  const cooldownTickMs =
    typeof host.cooldownTickMs === "number" ? host.cooldownTickMs : DEFAULT_COOLDOWN_TICK_MS

  /** @type {Map<string, AcpGuiEntry>} */
  const sessions = new Map()
  let disposed = false

  /** @param {string} sessionID @returns {AcpGuiEntry} */
  function entryOf(sessionID) {
    let e = sessions.get(sessionID)
    if (!e) {
      e = {
        sessionID,
        directory: "",
        state: null,
        loaded: false,
        loading: false,
        loadingGen: 0,
        failedAt: 0,
        warming: false,
        warmFailedAt: 0,
        gen: 0,
        appliedGen: 0,
        mutating: 0,
        pollAttempts: 0,
        pollHandle: null,
        tickHandle: null,
        cooldownHandled: 0,
        paused: false,
      }
      sessions.set(sessionID, e)
    }
    return e
  }

  /** @param {AcpGuiEntry} e */
  function nextGen(e) {
    e.gen += 1
    return e.gen
  }

  /**
   * Install a state response for a session. Returns false for stale generations
   * (a newer response already landed) and after disposal.
   * @param {string} sessionID @param {any} next @param {number} gen
   */
  function apply(sessionID, next, gen) {
    if (disposed) return false
    if (!next || typeof next !== "object" || typeof next.sessionID !== "string") return false
    const e = entryOf(sessionID)
    if (gen < e.appliedGen) return false
    const wasStarting = Boolean(e.state && e.state.starting)
    e.appliedGen = gen
    e.state = next
    e.loaded = true
    e.failedAt = 0
    // A previously-starting session that settled without connecting (warm failed
    // quietly or the proc died on arrival) must allow a later warm retry.
    if (wasStarting && !next.starting && !next.connected && e.warmFailedAt === 0) {
      e.warmFailedAt = now()
    }
    if (next.starting) {
      scheduleStartingPoll(sessionID)
    } else {
      e.pollAttempts = 0
    }
    if (typeof next.cooldownUntil === "number" && next.cooldownUntil > now()) {
      scheduleCooldownTick(sessionID)
    }
    notify()
    return true
  }

  /**
   * @param {string} sessionID
   * @param {string} [directory]
   * @param {boolean} [force]
   */
  function fetch(sessionID, directory, force) {
    if (disposed || !sessionID) return
    const e = entryOf(sessionID)
    if (directory) e.directory = directory
    if (!force) {
      if (e.loaded || e.loading) return
      if (e.failedAt && now() - e.failedAt < backoffMs) return
    } else if (e.loading) {
      // A fetch for this session is already in flight; a forced duplicate would
      // only race it. If the session is still starting, keep the poll alive: the
      // skipped poll already cleared its handle, and a discarded stale response
      // would otherwise leave nothing armed.
      if (e.state && e.state.starting) scheduleStartingPoll(sessionID)
      return
    }
    const gen = nextGen(e)
    e.loading = true
    e.loadingGen = gen
    call("getState", { sessionID }, e.directory).then(
      (next) => {
        if (e.loadingGen === gen) {
          e.loading = false
          e.loadingGen = 0
        }
        const applied = apply(sessionID, next, gen)
        if (!applied && !disposed && e.state && e.state.starting) {
          // A discarded stale response must leave the starting poll armed, or a
          // poll that fired into an in-flight request strands "Starting...".
          scheduleStartingPoll(sessionID)
        }
      },
      () => {
        if (e.loadingGen === gen) {
          e.loading = false
          e.loadingGen = 0
        }
        if (disposed || gen !== e.gen) return
        e.failedAt = now()
        // Surface every latest-generation failure: an open menu must redraw (and
        // re-arm its keep-warm timer, so a failed refresh retries on the next
        // window), and a starting session must keep its bounded poll alive. A
        // closed menu redraws nothing, so it stays limited to its trailing try.
        if (e.state && e.state.starting) scheduleStartingPoll(sessionID)
        notify()
      },
    )
  }

  /**
   * Pre-warm `agy acp` for a session so the first turn does not pay a cold spawn.
   * Only call for sessions whose composer shows an antigravity-acp model; the server
   * spawns a real `agy acp` process here.
   * @param {string} sessionID
   * @param {string} [directory]
   */
  function warm(sessionID, directory) {
    if (disposed || !sessionID) return
    const e = entryOf(sessionID)
    if (directory) e.directory = directory
    if (e.warming) return
    const st = e.state
    const t = now()
    if (st && (st.connected || st.starting || (typeof st.cooldownUntil === "number" && st.cooldownUntil > t))) {
      return
    }
    if (e.warmFailedAt && t - e.warmFailedAt < backoffMs) return
    const gen = nextGen(e)
    e.warming = true
    call("warmSession", { sessionID }, e.directory).then(
      (raw) => {
        const next = /** @type {any} */ (raw)
        e.warming = false
        // Quiet no-op (circuit open, disposed bridge): allow a later retry.
        if (!next || (!next.starting && !next.connected)) e.warmFailedAt = now()
        apply(sessionID, next, gen)
      },
      () => {
        e.warming = false
        if (!disposed) e.warmFailedAt = now()
      },
    )
  }

  /**
   * Run a mutating RPC (setMode, setCodeMode, resetSession) and install its state
   * response under the generation captured at issue time. An explicit directory
   * wins over the entry's captured one: an unprimed entry (no pill render yet)
   * has none, and a routed directory is always the current workspace.
   * @param {string} sessionID
   * @param {string} method
   * @param {Record<string, unknown>} [input]
   * @param {string} [directory]
   */
  function runAction(sessionID, method, input, directory) {
    if (disposed || !sessionID) return Promise.reject(new Error("disposed"))
    const e = entryOf(sessionID)
    if (directory) e.directory = directory
    const gen = nextGen(e)
    e.mutating += 1
    return call(method, { ...(input || {}), sessionID }, e.directory).then(
      (next) => {
        apply(sessionID, next, gen)
        return next
      },
      (err) => {
        throw err
      },
    ).finally(() => {
      e.mutating -= 1
    })
  }

  /** @param {string} sessionID */
  function scheduleStartingPoll(sessionID) {
    const e = entryOf(sessionID)
    if (disposed || e.paused || e.pollHandle !== null) return
    const delay = Math.min(pollMinMs * 2 ** e.pollAttempts, pollMaxMs)
    e.pollAttempts += 1
    e.pollHandle = schedule(delay, () => {
      e.pollHandle = null
      if (disposed || e.paused) return
      const cur = e.state
      if (!cur || !cur.starting) {
        e.pollAttempts = 0
        return
      }
      fetch(sessionID, undefined, true)
    })
  }

  /** @param {string} sessionID */
  function scheduleCooldownTick(sessionID) {
    const e = entryOf(sessionID)
    if (disposed || e.paused || e.tickHandle !== null) return
    e.tickHandle = schedule(cooldownTickMs, () => {
      e.tickHandle = null
      if (disposed || e.paused) return
      const st = e.state
      const until = st && typeof st.cooldownUntil === "number" ? st.cooldownUntil : 0
      const t = now()
      if (until > t) {
        notify()
        scheduleCooldownTick(sessionID)
      } else if (until > 0 && e.cooldownHandled !== until) {
        e.cooldownHandled = until
        fetch(sessionID, undefined, true)
        notify()
      }
    })
  }

  /**
   * Stop a session's background starting/cooldown timers while its pill is hidden
   * or the route moved away. A response already in flight still applies, but the
   * paused flag keeps it from re-arming anything until ensureReady resumes.
   * @param {string} sessionID
   */
  function pause(sessionID) {
    if (disposed) return
    const e = sessions.get(sessionID)
    if (!e) return
    e.paused = true
    if (e.pollHandle !== null) {
      cancel(e.pollHandle)
      e.pollHandle = null
    }
    if (e.tickHandle !== null) {
      cancel(e.tickHandle)
      e.tickHandle = null
    }
  }

  function pauseAll() {
    if (disposed) return
    for (const e of sessions.values()) pause(e.sessionID)
  }

  /**
   * Initial load + warm for a session whose composer pill just appeared. Also
   * resumes the paused starting/cooldown timers of the now-visible target.
   * @param {string} sessionID
   * @param {string} [directory]
   */
  function ensureReady(sessionID, directory) {
    if (disposed || !sessionID) return
    const e = entryOf(sessionID)
    if (directory) e.directory = directory
    e.paused = false
    if (!e.loaded && !e.loading && !(e.failedAt && now() - e.failedAt < backoffMs)) {
      fetch(sessionID, undefined, false)
    }
    warm(sessionID, undefined)
    if (e.state && e.state.starting) scheduleStartingPoll(sessionID)
    const until = e.state && typeof e.state.cooldownUntil === "number" ? e.state.cooldownUntil : 0
    if (until > now()) scheduleCooldownTick(sessionID)
  }

  /** @param {string} sessionID @returns {any} */
  function get(sessionID) {
    return entryOf(sessionID).state
  }

  /** @returns {string[]} */
  function sessionIds() {
    return Array.from(sessions.keys())
  }

  function dispose() {
    disposed = true
    for (const e of sessions.values()) {
      if (e.pollHandle !== null) {
        cancel(e.pollHandle)
        e.pollHandle = null
      }
      if (e.tickHandle !== null) {
        cancel(e.tickHandle)
        e.tickHandle = null
      }
    }
    sessions.clear()
  }

  return {
    entry: entryOf,
    get,
    sessionIds,
    ensureReady,
    pause,
    pauseAll,
    fetch,
    warm,
    runAction,
    isDisposed: () => disposed,
    dispose,
  }
}

module.exports = { createAcpGuiStore }
