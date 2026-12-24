# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Repository

This is the active development fork at `vervoto1/optivolt`. The upstream repo is `bmesuere/optivolt`. All CI/CD (tests, Docker image builds) runs on this fork. Docker images are published to `ghcr.io/vervoto1/`.

## Project overview

OptiVolt is a linear-programming optimizer for home energy systems (battery, PV, EV, heat pump, grid). It builds a day-ahead cost-minimization plan over 15-minute slots using the HiGHS solver (WASM). Primary target: Victron Energy ESS systems via the VRM API + MQTT Dynamic ESS schedule writing. Runs as a Home Assistant add-on or standalone Node.js server.

## Commands

- **Run server:** `npm run api` (or `npm run dev` for nodemon + `.env.local`)
- **Run tests in watch mode:** `npm test`
- **Run tests once:** `npm run test:run`
- **Run a single test file:** `npx vitest run tests/lib/build-lp.test.js`
- **Typecheck:** `npm run typecheck`
- **Lint:** `npm run lint`
- **Compare HiGHS builds:** `npx --no-install tsx scripts/compare-highs-builds.ts <candidate-highs.js> [data.json] [settings.json] [--calibration <file>]... [--adjustments <file>]` — the gate for refreshing the vendored solver; it builds the config through the planner's own `buildPlannerConfig` (adjustments + adaptive-learning calibration), and without `--calibration` (the `GET /plan-accuracy/calibration` response or DATA_DIR `calibration.json`) a box in auto mode is solved uncalibrated, with a warning. Procedure and policy in `vendor/highs-build/PROVENANCE.md`. `scripts/prod-solver-gate.sh <addon-host | data.json settings.json [calibration.json [ev-calibration.json]]>` runs it against a production snapshot, fetching the calibration too in host mode, with read-only GETs only and the add-on's `api_token` from the environment variable `OPTIVOLT_API_TOKEN` (adjustments come from `data.json`; `GET /predictions/adjustments` can write). Reference build from git, `REF=<rev>`.
- **Export-tariff what-if:** `npx --no-install tsx scripts/export-tariff-whatif.ts data.json settings.json [--calibration <file>]... [--market market-entity.json] [--allow-fallback]` — solves a snapshot with `exportTariff` absent, `netMetering` and `marketPrice` (config built like the solver gate) and prints battery→grid, PV→grid, PV→battery, grid→battery, final SoC and net cost per mode; fails if the absent and `netMetering` LPs differ. `--market` takes the `GET /ha/entity/<market sensor>` response as `data.marketPrice` (counted as the market source whatever the snapshot's price source); a market run with fallback (0 c) slots is refused unless `--allow-fallback`.
- **Multi-day horizon what-if:** `TZ=Europe/Amsterdam npx --no-install tsx scripts/horizon-whatif.ts data.json settings.json [--calibration <file>]... [--forecast forecast.json] [--extra-days n] [--synthetic-tail] [--ref <git-rev>]` — forces `extendedHorizon.mode: on` in memory, solves the firm-only plan (config built like the solver gate) and then the extended plan from it (`buildExtendedSolverConfig`, `extendedSolveOptions`), and prints both side by side: status, solve time, firm-part net cost, SoC at each local midnight, grid→battery per local day, the first 48 slots, the import fit/resolution, or why the extension was skipped. `--forecast` injects a saved EpexPredictor response (`GET https://epexpredictor.batzill.com/prices?region=NL&unit=CT_PER_KWH&startTs=<local midnight>`) as `data.priceForecast`; `--synthetic-tail` repeats the snapshot's last 24 h of load/PV up to the planning-window end (labelled SYNTHETIC; for snapshots taken before `collect` mode); `--ref <rev>` first builds the mode-`off` LP with the working tree and with `<rev>` (temporary git worktree, child processes) and exits 1 if they differ.
- **Price forecast accuracy:** `TZ=Europe/Amsterdam npx --no-install tsx scripts/price-forecast-accuracy.ts [price-forecast-log.json] [--actuals <feed response>]... [--url <feed base>]` — scores the add-on's daily forecast log (default `$DATA_DIR/price-forecast-log.json`) against the published prices (fetched from the feed's `startTs` history, one GET per 30-day range, or from saved `--actuals` responses) and prints MAE/bias/RMSE by lead day (1–5) and local hour; used to set `extendedHorizon.riskMargin_cents_per_kWh`.
- **Rebuild Tailwind CSS:** `npm run build:css` — regenerates `app/vendor/tailwind.css` from `tailwind.source.css` (Tailwind v4, CSS-first config: theme tokens, `@source` globs, dark variant, and v3-parity preflight overrides all live in that file). Run after adding new Tailwind classes anywhere under `app/` and commit the result (CI fails if it is stale).

## Architecture

The system has three layers. Server/core code is TypeScript ESM executed directly by Node (built-in type stripping, Node >= 22.18); the browser UI is static ESM with no build step for JavaScript. The only generated asset is `app/vendor/tailwind.css`, precompiled via `npm run build:css` and committed.

### `lib/` — Core logic (pure, no I/O unless noted)
- **`build-lp.ts`** — Generates an LP problem string from time-series data and settings. The LP has per-slot flow variables (`grid_to_load`, `pv_to_battery`, `battery_to_grid`, EV flows, etc.) and tracks `soc` evolution with charge/discharge efficiency. Supports CV phase modeling via MILP binaries.
- **`parse-solution.ts`** — Parses HiGHS solver output back into per-slot row objects with flows, SoC percentages, import/export, EV decisions, and timestamps.
- **`ev-follow-plan.ts`** — Which quarters the car charges in when a new plan stays with the last one, and the EV level along a plan. The planner solves once more with those quarters fixed (`ev.evFixedSlots`) and keeps that plan when it costs at most `EV_FOLLOW_MAX_COST_CENTS` more; `ev.evSlotBegun` keeps a begun quarter charging. A multi-day solve that ends without an Optimal plan is repeated with those quarters fixed (`evSlotsWithoutFreePlan`). These extra solves get at most `EXTRA_SOLVE_TIME_LIMIT_S`, and only what is left of the time limits of the normal solves. Without a car to charge the LP text is unchanged.
- **`dess-mapper.ts`** — Maps solved rows to Victron Dynamic ESS schedule parameters (strategy, restrictions, feed-in, target SoC). Produces per-slot DESS decisions and diagnostics. Applies EV discharge constraints and CV-aware target SoC caps. Slots in the solver's rebalance hold window are mapped to a proBattery hold at the rebalance target.
- **`vrm-api.ts`** / **`victron-mqtt.ts`** — VRM REST client and MQTT client for writing schedules to Victron. MQTT supports TLS settings.

### `api/` — Express server
- **`app.ts`** — Express app setup. Mounts routes at `/calculate`, `/settings`, `/data`, `/vrm`, `/predictions`, `/plan-accuracy`, `/ev`, `/ha`, and serves the static UI from `app/`.
- **`access-guard.ts`** — First middleware, before `express.json()`: a refused body is never parsed. Decides on the socket address, never on a header. Without a token it admits the ingress proxy (172.30.32.2) and loopback `GET /health`; everything else needs `API_TOKEN` (add-on option `api_token`) as Bearer or as the Basic password. No token configured: 401 in the add-on (`SUPERVISOR_TOKEN` present), open standalone with a warning at startup.
- **`index.ts`** — Server entry point (listens on `HOST`/`PORT`).
- **Routes** (`api/routes/`): `calculate.ts`, `settings.ts`, `data.ts`, `vrm.ts`, `predictions.ts`, `plan-accuracy.ts`, `ev.ts`, `ha.ts`.
- **Services** (`api/services/`):
  - `planner-service.ts` — Orchestrates the full pipeline: refresh VRM data, load settings/data, build LP, solve with HiGHS, parse, map to DESS, optionally write via MQTT.
  - `settings-store.ts` / `data-store.ts` / `prediction-config-store.ts` — JSON file persistence under `DATA_DIR` (defaults to `data/`).
  - `config-builder.ts` — Merges persisted settings + data into solver inputs and applies adaptive-learning calibration in `auto` mode.
  - `vrm-refresh.ts` — Fetches time-series from VRM and persists to `data.json`.
  - `prediction-forecast-runner.ts` / `prediction-adjustment-store.ts` — Prediction orchestration, forecast persistence policy, and manual adjustment CRUD.
  - `mqtt-service.ts` — Writes Dynamic ESS schedule via MQTT, including Mode 4 management and `Soc`/`TargetSoc` compatibility.
  - `ha-ev-service.ts` / `ha-price-service.ts` — Home Assistant EV schedule and price sensor readers.
  - `plan-status.ts` / `plan-alarm.ts` — One persisted record of the last delivered plan, schedule write, schedule end and last error (`GET /status`), and the alarm that watches it on its own timer: a Home Assistant notification (and optional phone message, `planAlarmNotifyService`) after 30 min without a plan or with less than 6 h of schedule left. `/health` does not depend on it.
  - `auto-calculate.ts`, `plan-history-store.ts`, `soc-tracker.ts`, `plan-accuracy-service.ts`, `efficiency-calibrator.ts` — Auto-calculate and adaptive-learning support.
- **Defaults** (`api/defaults/`): `default-settings.json` and `default-data.json` used when no persisted files exist.

### `optivolt/` — Home Assistant add-on
- **`config.yaml`** — Add-on manifest (options, schema, image reference for GHCR).
- **`Dockerfile`** — Multi-stage build; also carries the base image (`ARG BUILD_FROM`, the multi-arch `ghcr.io/home-assistant/base`) and the static OCI labels that used to live in `build.yaml`. Node is pinned once in `ARG NODE_IMAGE` (an exact official `node:<version>-alpine3.24` tag; bump it by hand on each Node security release, as Alpine's `nodejs` package lags). Stage 1 runs `npm ci` on that image for the native build platform to avoid QEMU "Illegal instruction" crashes during aarch64 cross-compilation (nothing arch-specific may be installed there). Stage 2 copies the official `node` binary (target platform; not Alpine's `nodejs` package, no npm) and the pure-JS `node_modules` into the HA base image (Alpine 3.24), adds `libstdc++`/`libgcc`/`libatomic` (Node 26 needs `libatomic`), runs `apk upgrade`, and fails the build if that Node lacks type stripping; the s6 `run` script launches `exec node api/index.ts` (no tsx) behind the same preflight.
- **`rootfs/`** — s6-overlay service scripts (run, finish, init).
- **`translations/en.yaml`** — HA configuration UI labels.
- **`repository.yaml`** (at repo root) — HA add-on repository metadata.

### `app/` — Static web UI (no JS build step)
- `index.html` + `main.js` — Entry points.
- `app/src/` — Browser modules: API client, config store, chart barrels/modules, predictions modules, EV modules, table, utils.
- The UI calls the Express API on the same origin. Time-series data is display-only (comes from VRM, not editable).

### Data flow
Settings, prediction config, and time-series data are server-owned, persisted as JSON under `DATA_DIR`. The client reads/writes settings via `/settings`, prediction config via `/predictions/config`, and triggers computation via `POST /calculate`. On page load the client first hydrates from `GET /calculate/last` — the server's cached plan, kept fresh by auto-calculate — and only solves when no cached plan exists or the cached one is older than 15 minutes (then in the background). A visible page then asks for it again every minute, and when it is shown again (`followServerPlans` in `app/src/optimizer-controller.js`, with the ETag), and draws a newer plan; that path only reads: it never solves or saves, and it leaves what the user is doing on the page alone. The LP is always built server-side from persisted state — the client never sends LP parameters directly. `evLoad` can be sourced from Home Assistant or injected manually via `POST /data`; electricity prices can come from VRM, `POST /data`, or a Home Assistant sensor. Export is valued per slot by the `exportTariff` settings block (`lib/export-tariff.ts`, applied in `config-builder.ts`): net metering (the source's export price) before `effectiveFrom`, the bare market price `data.marketPrice` (from `haPriceConfig.exportSensor` or `POST /data`) minus a fee from then on, 0 for market slots with no price, and `auto` only switches when a market source is configured (HA: `exportSensor`; `api`: a posted `data.marketPrice`; VRM: never — a leftover series is ignored and dropped on refresh). The opt-in multi-day horizon (`extendedHorizon.mode`: `off` | `collect` | `on`) adds a background EpexPredictor fetch into `data.priceForecast` (`price-forecast-service.ts`, started by the data refresh, never awaited by a solve; `forecastUrl` `auto`, the default, is resolved per fetch by `forecast-source.ts` to the EpexPredictor add-on via the Supervisor when it is started, else the public server, and the source is stored with the forecast) and, in `on`, a second solve after the unchanged firm-only one: `buildExtendedSolverConfig` appends forecast-priced slots (`lib/forecast-pricing.ts`) with `firmSlots`/`socRef_Wh`, and the result replaces the firm-only plan only when Optimal; rows past `firmSlots` carry `priceForecast: true` and are never written to Victron, acted on, or stored in plan history. The EV is modelled in firm slots only, except a plugged-in car without a "ready by" time (unless `evDeferMinSoc_percent` ≥ its target) or with one past the published prices: `config-builder` sets `ev.evDeferToForecast` and raises the minimum-SoC floor to `evDeferMinSoc_percent` (default 20, topped up ASAP), `buildExtendedSolverConfig` puts its target at the deadline or the extended horizon's last slot, and `buildLP` models it through the forecast slots too (continuous, `carryOverMargin_cents_per_kWh` extra per kWh charged there), so its charge can wait for a cheaper forecast day. `ev-decision-service` reads `targetMet` from firm rows only (`targetDeferred` when the target row is a forecast row).

## Testing

Tests use vitest with supertest for API tests. Coverage is held at 100 % (statements, branches, functions, lines): `npm run test:coverage`, which CI runs, fails below that (`thresholds` in `vitest.config.js`). Cover new code with tests; code that can never run is removed, or marked `/* v8 ignore next — <reason> */` like the existing environment guards. Test files mirror the source structure under `tests/`. API tests mock external services (`settings-store`, `data-store`, `vrm-refresh`, `mqtt-service`). The `lib/` tests are pure unit tests. Browser-side tests (`tests/app/`) use jsdom.

## Code conventions

- ESM modules throughout (`"type": "module"` in package.json).
- TypeScript is used in `api/` and `lib/`; browser files under `app/` remain build-free JavaScript modules. Styling uses precompiled Tailwind (`app/vendor/tailwind.css`, rebuilt with `npm run build:css`) — there is no runtime Tailwind compiler. The inline `<style>` block in `app/index.html` sits in `@layer components`, so a utility class on the same element wins over it without the `!` prefix; keep the `<link>` to `tailwind.css` before that block.
- Node.js `^22.18.0 || >=24` required, from a build with TypeScript type stripping (`process.features.typescript`). Distro packages built without it (Debian/Ubuntu `nodejs+dfsg`) must run the server via `npx --no-install tsx api/index.ts` (tsx is a devDependency).
- Express 5.
- Unused variables prefixed with `_` (eslint rule).
- ESLint also checks `.md` and `.css` files.
- Units are explicit in variable names: `_W` (watts), `_Wh` (watt-hours), `_percent`, `_m` (minutes), `_cents_per_kWh`.
- LP variable naming pattern: `{source}_to_{sink}_{slot_index}` (e.g., `grid_to_battery_3`).

## Versioning

The version must be updated in **3 locations** when bumping, plus the changelog:

1. `package.json` — `"version": "X.Y.Z"`
2. `package-lock.json` — run `npm install --package-lock-only` after updating package.json
3. `optivolt/config.yaml` — `version: "X.Y.Z"` (triggers HA add-on Docker image build)
4. `CHANGELOG.md` — add a new section at the top with the version, date, and changes

## Git remotes and CI

- **origin**: `vervoto1/optivolt` (fork) — CI runs here (Tests + Builder workflows).
- **upstream**: `bmesuere/optivolt` (original) — no CI for our pushes.
- The **Builder** workflow (`builder.yaml` → reusable `build-addon.yaml`) produces HA add-on Docker images (aarch64 + amd64) published to GHCR, using the composable `home-assistant/builder/actions/*` (native BuildKit, aarch64 on an ARM runner — no QEMU). It only builds when `optivolt/` files change (Dockerfile, config.yaml, rootfs) or the build workflows themselves change. PRs build without pushing; a push to `main` publishes `<version>` + `latest`. A version tag that already exists is never overwritten (`skip-existing`), so bump `optivolt/config.yaml` version to publish a new image.
- The **Tests** workflow runs lint, the Tailwind staleness check, typecheck and vitest on every push to main and every PR. Its `docker-smoke` job builds the add-on image the way the Builder stages it (amd64), boots it without a Supervisor, polls `/health` and solves one plan in it.

## Victron control modes

The target system is a **3-phase Victron Multi RS Solar** with Cerbo GX running **Venus OS Large 3.80** (MQTT broker dbus-flashmq v26, which can refuse password logins — e.g. while booting or after a TokensOnly switch; the 0.7.61 client keeps reconnecting through that). Two control modes exist:

### DESS (Dynamic ESS, Mode 4 / Node-RED)
- Writes 4 schedule slots via MQTT to `Settings/DynamicEss/Schedule/{0-3}/`.
- Each slot has `Start`, `Duration`, `Soc`, `Strategy`, `Restrictions`, `AllowGridFeedIn`.
- **Known limitation**: DESS computes its own internal `TargetSoc` that diverges from the slot `Soc` values. Charging power is often much lower than planned because the internal target is lower than the schedule target.
- Requires DESS Mode=4, Hub4Mode=3, SystemState=252 (External Control).

### ESS Direct (Mode 2, experimental)
- Writes `Settings/CGwacs/AcPowerSetPoint` (grid setpoint in watts).
- Positive = import from grid, negative = export to grid.
- Also writes `MaxChargePercentage` and `MaxDischargePercentage` (0 or 100) as on/off switches.
- **Not yet confirmed working** on the Multi RS 3-phase system. The setpoint is accepted via MQTT but the inverter does not act on it. Possible causes under investigation: DESS override, ESS mode conflicts, Multi RS architecture differences (`com.victronenergy.multi` service vs `com.victronenergy.vebus`).

### Multi RS architecture notes
- Uses `com.victronenergy.multi` D-Bus service (not `com.victronenergy.vebus` like MultiPlus II).
- Modbus TCP Unit ID 100 (not 227/246).
- Grid-code ramp rate limits (26-400 W/s) — large setpoint changes are not instant.
- HA Victron MQTT integration reads from Venus but `mqtt.publish` from HA goes to the HA broker, not Venus. OptiVolt writes directly to Venus MQTT (port 8883, TLS).

## Skill routing

When the user's request matches an available skill, invoke it via the Skill tool. When in doubt, invoke the skill.

Key routing rules:
- Product ideas/brainstorming → invoke /office-hours
- Strategy/scope → invoke /plan-ceo-review
- Architecture → invoke /plan-eng-review
- Design system/plan review → invoke /design-consultation or /plan-design-review
- Full review pipeline → invoke /autoplan
- Bugs/errors → invoke /investigate
- QA/testing site behavior → invoke /qa or /qa-only
- Code review/diff check → invoke /review
- Visual polish → invoke /design-review
- Ship/deploy/PR → invoke /ship or /land-and-deploy
- Save progress → invoke /context-save
- Resume context → invoke /context-restore
- Author a backlog-ready spec/issue → invoke /spec
