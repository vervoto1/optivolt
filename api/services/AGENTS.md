<!-- Parent: ../AGENTS.md -->
<!-- Generated: 2026-03-16 -->

# services

## Purpose

Business logic and external integration layer. Orchestrates the full pipeline: data persistence, VRM/MQTT communication, solver execution, and prediction pipelines.

## Key Files

| File | Description |
|------|-------------|
| `planner-service.ts` | Orchestrates: load config, build LP, solve HiGHS, parse, map to DESS, optional MQTT write. Exports `computePlan`, `planAndMaybeWrite` |
| `config-builder.ts` | Builds `SolverConfig` from Settings + Data + timing window. Exports `buildSolverConfigFromSettings`, `getSolverInputs`, `buildPlannerConfig`, and `buildExtendedSolverConfig` (firm config + forecast-priced slots, `firmSlots`, `socRef`; or a skip reason) |
| `ev-departure.ts` | The EV "ready by" deadline. `resolveEvDeadlineMs()` is the only resolver: the planner, `computeEvDecision` and (as `evReadyBy` in the `/calculate` payload) the web page all use it. `overdueEvDeadlineMs()`: a charge still running when its deadline passes. `evDepartureSetAtMs` is stamped by `updateSettings` in `settings-store.ts` |
| `price-forecast-service.ts` | Background refresh of the market price forecast for `extendedHorizon` (`maybeRefreshPriceForecast`, never awaited by a solve), staleness (`getPriceForecastStatus`), and the daily accuracy log `DATA_DIR/price-forecast-log.json` |
| `forecast-source.ts` | `resolveForecastSource()`: `extendedHorizon.forecastUrl` `auto` → the EpexPredictor add-on (Supervisor `/addons/self/info` + `/addons/<slug>/info`, started → `http://<hostname>`) or the public server with a reason; cached 10 min, never throws |
| `settings-store.ts` | Persist/load Settings JSON (`DATA_DIR/settings.json`). Merges with defaults on load |
| `data-store.ts` | Persist/load Data JSON (`DATA_DIR/data.json`). Validates timeseries structure and `priceForecast`; writes reject non-finite values in changed series (load is lenient and warns) |
| `prediction-config-store.ts` | Persist/load prediction config (`DATA_DIR/prediction-config.json`) |
| `json-store.ts` | Generic JSON file I/O helper used by all stores |
| `mqtt-service.ts` | Victron MQTT: read SoC/settings, write Dynamic ESS schedule. Uses env vars `MQTT_HOST`/`PORT`/`USERNAME`/`PASSWORD` |
| `vrm-refresh.ts` | VRM API integration: refresh settings and timeseries, selective fetch/preserve based on `dataSources` |
| `ha-client.ts` | Home Assistant WebSocket client for long-term statistics |
| `open-meteo-client.ts` | Open-Meteo HTTP client for irradiance and hourly outside temperature |
| `load-prediction-service.ts` | Load forecasting pipeline: HA data, postprocessing, prediction, validation (historical grid + temperature grid); opt-in temperature forecast with historical fallback |
| `prediction-sensor-check.ts` | Advisory check of prediction sensor entities against HA (exists, numeric, energy unit, state_class) and of derived formula terms |
| `pv-prediction-service.ts` | PV forecasting pipeline: HA history + Open-Meteo, capacity estimation, forecast |

## For AI Agents

### Working In This Directory

- Services are the primary unit of business logic; routes are thin wrappers
- Data persistence uses `json-store.ts` as a generic read/write helper
- `vrm-refresh.ts` selectively fetches based on `dataSources` config (vrm vs api per series)
- `mqtt-service.ts` creates a singleton `VictronMqttClient` from env vars
- Prediction services combine HA historical data with Open-Meteo weather data

### Testing Requirements

- Tests in `/opt/optivolt/tests/api/services/`
- Mock external I/O: file system (json-store), MQTT, VRM API, HA WebSocket, Open-Meteo HTTP
- Use `vi.useFakeTimers()` for time-dependent logic (rebalancing, solver timeline)

### Common Patterns

- Singleton pattern for MQTT client (`getVictronClient()`)
- Store pattern: `loadX()` reads JSON with defaults fallback; `saveX()` writes atomically
- Pipeline pattern in planner-service: refresh → load → build → solve → parse → map → write
- Selective refresh: `vrm-refresh.ts` skips series when `dataSources.<key> === 'api'`

## Dependencies

### Internal

- `../../lib/*` — core logic (build-lp, parse-solution, dess-mapper, predict-*, vrm-api, victron-mqtt)
- `../types.ts` — shared TypeScript interfaces
- `../defaults/` — fallback JSON configs

### External

- HiGHS 1.15.1 (vendored `vendor/highs-build`, from npm `highs@1.15.3`) — LP/MIP solver
- `mqtt` (v5.15.0) — MQTT client (via lib/victron-mqtt.ts)
- `fs/promises` — file I/O for JSON stores

<!-- MANUAL: -->
