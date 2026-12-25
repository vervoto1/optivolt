<!-- Parent: ../AGENTS.md -->
<!-- Generated: 2026-03-16 -->

# src

## Purpose

Browser modules providing UI logic, state management, charting, predictions, and API integration. All modules are ES6 exports designed to run in the browser without a bundler.

## Key Files

| File | Description |
|------|-------------|
| `charts.js` | Chart.js rendering: power flows (stacked bar), SoC (line), prices (stepped), load/PV. Exports `SOLUTION_COLORS` |
| `state.js` | UI-state binding: `snapshotUI()` captures form to config; `hydrateUI()` populates form; summary panel updates |
| `form-save.js` | Saves only what was changed on this page: remembers per field what a form showed when it was last filled, and puts the changed fields into the block as the server has it now. Also the one rule for number fields: a number counts once the person has left the field or pressed Enter (`finishTyping()`); until then, and when it is empty, nobody hears of it and `textOf()` gives the stored number (used by `config-store.js`, `optimizer-controller.js` and the forms on the Predictions tab). Code that writes in a number field does it through `fillControl()` or `fillControls()`: otherwise Ctrl+Z puts deleted text next to the new number |
| `optimizer-controller.js` | Runs a solve, saves edited settings, draws a plan (`renderPlanResult()`), and follows the server's plans on an open page (`followServerPlans()`, read-only) |
| `table.js` | Schedule table with color-coded flows, DESS mappings, time formatting. Uses `SOLUTION_COLORS`. `keepRowInPlace()` keeps the scroll position over a redraw |
| `predictions.js` | Predictions tab: load/PV forecasting, config management, accuracy charts |
| `predictions-validation.js` | Strategy validation: compares parameter combinations for accuracy |
| `ui-binding.js` | DOM element references via querySelector; event handler wiring; Ctrl+Enter shortcut |
| `config-store.js` | Load/save settings to API (`/settings` endpoint) |
| `save-status.js` | `showSaveStatus()`: the red bar for refused or failed settings saves, one message per form, shown on every tab |
| `export-tariff.js` | Export-tariff card: effective-from parsing and hint, status line (`describeExportTariffStatus()`, `updateExportTariffUI()`) |
| `extended-horizon.js` | Multi-day horizon card: defaults and the status line from `summary.extendedHorizon` (`describeExtendedHorizonStatus()`, `updateExtendedHorizonUI()`) |
| `server-clock.js` | Server clock offset from the `Date` header of `GET /timezone` and `GET /calculate/last`: `serverNowMs()`, `syncServerClock()` |
| `theme.js` | Dark mode toggle: localStorage persistence, system preference detection |
| `typing-hint.js` | "press Enter to save" at the field with a number that doesn't count yet. Called only from `setTypingIn()` in `form-save.js` |
| `page-left.js` | Leaving the page counts as leaving the field: ends the typing on `pagehide`, and tells `config-store.js` and `api/api.js` to send what is left in a way that outlives the page |
| `utils.js` | `debounce()` for saves and plans after an edit, and `runWaiting()`, which does what is waiting at once |

## Subdirectories

| Directory | Purpose |
|-----------|---------|
| `api/` | Browser API client (see `api/AGENTS.md`) |

## For AI Agents

### Working In This Directory

- No bundler: ES6 import/export runs directly in browser
- `charts.js` is foundational: exports color constants used by `state.js`, `table.js`, `predictions.js`
- Config object schema defined implicitly in `state.js::snapshotUI()`

### Testing Requirements

- Tests in `/opt/optivolt/tests/app/` use jsdom
- Mock `window.Chart` for chart tests; mock `fetch` for API tests

### Common Patterns

- Color references: destructure from `SOLUTION_COLORS`
- Debouncing: `debounce()` from `utils.js` for auto-save
- Time formatting: `fmtHHMM`, `fmtTickHourOrDate` in `charts.js`

## Dependencies

### Internal

- `api/` — fetch wrapper and endpoint functions

### External

- Chart.js 4 (global `Chart`)
- Patternomaly 1.3.2 (global `pattern`)

<!-- MANUAL: -->
