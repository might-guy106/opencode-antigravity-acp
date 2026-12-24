# Notices

This package is published from a fork of
[system1970/opencode-antigravity-acp](https://github.com/system1970/opencode-antigravity-acp)
and keeps upstream's MIT license and attribution (see [LICENSE](./LICENSE)).

## GUI (`gui/`)

The Psychoscript GUI plugin in `gui/` (`plugin.toml`, `init.js`, `format.js`, `state.js`) is
adapted for this fork from [AnotiaWang/opencode-antigravity-acp](https://github.com/AnotiaWang/opencode-antigravity-acp)
PR #6 — "feat(gui): migrate Desktop GUI to Psychoscript plugin (contract 1.22)" and its follow-up
"feat(gui): align Psychoscript GUI with OpenCode 2.6.7 native style and surface split"
(commit `356d0d8`) — by **ynamlu** and contributors, MIT-licensed like this project. Thank you.

The adaptation is selective:

- Kept and reworked (in English, against this fork's RPC surface — `getState`, `setMode`,
  `setCodeMode`, `resetSession`, `warmSession`, `reloadModels`): the composer status pill,
  the quick-controls popover (approval modes, ACP mode switch, model reload, session reset),
  the per-session generation-guarded state store, and the `/agy-reset` / `/agy-reload` commands.
- Removed: the Antigravity Usage/quota dialog, live context-usage meter, MCP-passthrough
  controls, and `stateChanged` push-event handling — none of which exist in this fork's backend.
- Removed: the previous Solid-based GUI (`src/gui.tsx` + `dist/gui-experimental.cjs` Vite
  bundle). The GUI is a plain CommonJS Psychoscript plugin (contract 1.22) loaded directly by
  OpenCode Desktop; no build step and no legacy Electron-host compatibility.

Do not copy GUI code from `spequer/opencode-acp-gui` (no license).
