# OptiVolt 🔋

[![Tests](https://github.com/vervoto1/optivolt/actions/workflows/test.yml/badge.svg)](https://github.com/vervoto1/optivolt/actions/workflows/test.yml)
[![codecov](https://codecov.io/gh/vervoto1/optivolt/graph/badge.svg)](https://codecov.io/gh/vervoto1/optivolt)

Plan and control a home energy system with forecasts, dynamic tariffs, and a day-ahead optimization pipeline. OptiVolt builds a linear program over 15-minute slots to decide how your **battery**, **PV**, **EV**, **heat pump**, and the **grid** should interact to minimize cost.

- **Primary focus:** Victron Energy ESS systems via the **Victron VRM API** and MQTT Dynamic ESS schedule writing.
- **How to run:** as a **Home Assistant App** (recommended) _or_ as a **standalone Node.js server** that serves the web UI and API from the same port.

## Features

- Day-ahead cost minimization over 15-minute slots using HiGHS (WASM)
- Built-in load forecasting based on Home Assistant historical sensor data
- Server-side VRM integration for forecasts/prices and system limits
- Dynamic ESS schedule pushes over MQTT using Mode 4 (Custom/Node-RED) with all 48 schedule slots
- EV charging integration: LP-optimized schedule with departure deadline, target SoC, and per-slot charge mode classification
- Static, build-free web UI served by the same Express process
- Persistent settings + time-series data under a configurable data directory
- Native EV charging: OptiVolt plans (and optionally actuates) EV charging directly in the optimizer from the live SoC/plug state, co-optimised with the home battery and visible as an orange bar in charts. Optionally models the car's **learned charge-acceptance taper** near full SoC (forecast-only) so the plan stops assuming a flat rate to target
- Auto-calculate timer: built-in periodic calculation (configurable interval), replaces external HA automation triggers
- HA price sensor support: read electricity prices directly from Home Assistant sensors (e.g., GE Spot), supports hourly and 15-min price intervals
- Constant Voltage phase tuning: configurable SoC thresholds with reduced charge power limits for realistic battery modeling (planner-side)
- Battery charge-current limiter: real-time, voltage-based control of the Victron ESS max charge current with hysteresis and emergency stop (ports a Home Assistant safety automation)
- Cell-balancing tuner: per-BMS adaptive balance start/trigger voltages (top/bottom balancing) from live cell voltage and current
- Adaptive learning: compares planned vs actual battery SoC to auto-calibrate charge/discharge efficiency over time
- Shore current optimizer: optional real-time shore limit control during planned grid-to-battery charging

## Installation

### Home Assistant App (Recommended)

1. **Add the repository:**
   Go to **Settings → Add-ons → Add-on Store**, click the **⋮** menu (top right), select **Repositories**, and add:
   ```text
   https://github.com/vervoto1/optivolt
   ```
2. **Install the add-on:**
   Find **OptiVolt** in the store and click **Install**.
3. **Configure connection settings:**
   Open the OptiVolt add-on configuration panel and enter your Victron VRM credentials / installation ID, and the Victron IP address on your local network.
   *(Note: Make sure MQTT access is enabled on your local Venus OS device: open the remote console, then Settings → Services → toggle the MQTT access switch.)*
   *(Note: OptiVolt automatically connects to the internal HA WebSocket API using the supervisor token to fetch historical sensor data.)*
4. **Start and verify:**
   Start the OptiVolt add-on, open the UI, and verify that data (time series, prices, SoC, etc.) is being fetched correctly.
5. **Only if something else calls the API** (an automation, a script, a browser outside Home Assistant): set an API token, see [API access](#api-access).

**Alternative: manual rsync deployment** — If you prefer to deploy from a local clone rather than using the GHCR image, expose the HA `/addons` directory via the Samba share add-on, mount it on your computer, and sync with:
```bash
rsync -av --delete --exclude 'node_modules' --exclude '.git' --exclude '.DS_Store' --exclude 'tests' ~/Code/optivolt/ /Volumes/addons/optivolt/
```
Then reload local add-ons (**Settings → Apps → Install App**, click **Check for Updates**), find **Optivolt**, and install.

### Standalone / Local Development

```bash
npm install
npm run api       # or: npm run dev  (loads .env.local via dotenv-cli + nodemon)
```

Requires Node.js `^22.18.0 || >=24` from an official build: the server is TypeScript run by Node's built-in type stripping. Distro packages built without it (Debian/Ubuntu `nodejs+dfsg`) cannot parse `api/index.ts`; there, run `npx --no-install tsx api/index.ts` instead (tsx is a devDependency).

By default the server listens on `http://localhost:3000`.

The web UI ships a precompiled Tailwind stylesheet (`app/vendor/tailwind.css`). If you change Tailwind classes anywhere under `app/`, rebuild it with `npm run build:css` and commit the result — CI fails when it is stale.

**Environment variables:**
- `HOST` (default `0.0.0.0`), `PORT` (default `3000`)
- `DATA_DIR` (default `<repo>/data`); stores `settings.json`, `data.json`, and `prediction-config.json`
- `VRM_INSTALLATION_ID`, `VRM_TOKEN` (enable VRM refresh routes)
- `MQTT_HOST`, `MQTT_PORT`, `MQTT_USERNAME`, `MQTT_PASSWORD` (optional; required to push Dynamic ESS schedules)
- `API_TOKEN` (optional): every request then needs this token, see [API access](#api-access). Without it the server is open to anyone who can reach the port and says so once at startup; set `HOST=127.0.0.1` to serve only this machine
- `MQTT_TLS` (`true`/`1` to enable TLS; default port becomes 8883), `MQTT_TLS_INSECURE` (`true`/`1` to skip certificate verification)

Create a `.env.local` file in the project root to set these variables for local development.

## API access

The OptiVolt panel in the Home Assistant sidebar uses Home Assistant's own login and needs no setup. Every other request to the add-on, for the web page as well as the API, needs the token from the add-on option `api_token`. Without the option set, such a request gets a `401`.

1. In the add-on's **Configuration** tab, turn on **Show unused optional configuration options**, set **API token** to a long random value (for example from `openssl rand -hex 32`) and restart the add-on.
2. Put the same value in Home Assistant's `secrets.yaml`, with `Bearer ` in front of it:
   ```yaml
   optivolt_authorization: "Bearer YOUR_API_TOKEN"
   ```
3. Send it with every call, as the examples below do with `!secret optivolt_authorization`.

**Address.** Home Assistant reaches the add-on on the add-on network, so no port has to be open: `http://601a68d0-optivolt:3000` when it was installed from this repository, `http://local-optivolt:3000` for a local copy. The add-on's **Info** tab shows the host name.

**Port 3070.** The add-on no longer opens a port on your network by default. To reach it from another device, enter a host port (3070 before) in the **Network** section of the **Configuration** tab. A port you saved there earlier stays as it was, also after an update: clear the field to close it. If you never changed that section, the update closes port 3070. The port speaks plain HTTP, so the token crosses your network unencrypted; don't forward the port to the internet.

**Browser.** Opening the port in a browser shows a login box: any user name, with the token as the password. Changes that a page on another site tries to make with that stored login are refused with a `403`.

`GET /health` answers without a token only from inside the container (its health check).

## Home Assistant Integration

Optivolt is designed to be coordinated heavily via Home Assistant. Below are the steps and examples to automate its features. The examples that call the API need the token and the address from [API access](#api-access).

### 1. Trigger the Optimizer Loop
> **Note:** This step is no longer needed if you enable the built-in auto-calculate timer in Settings. The rest_command below is kept as a manual alternative.

Optivolt relies on a periodic trigger to fetch new data, calculate a plan, and (optionally) push it to Victron. Create a REST command to call the `/calculate/` endpoint:
```yaml
rest_command:
  optivolt_calculate:
    url: "http://601a68d0-optivolt:3000/calculate/"
    method: POST
    headers:
      authorization: !secret optivolt_authorization
    content_type: "application/json"
    payload: >-
      {
        "updateData": true,
        "writeToVictron": true
      }
```

Then create an automation to trigger it every 15 minutes, a few seconds after each quarter hour:
```yaml
automation:
  - alias: "Trigger Optivolt calculate every quarter hour"
    trigger:
      - platform: time_pattern
        minutes: "/15"
        seconds: 5
    action:
      - service: rest_command.optivolt_calculate
```

### 1a. Built-in Auto-Calculate Timer
OptiVolt can run calculations automatically on a configurable interval without any external automation. Enable it in **Settings → Auto-Calculate** and set the desired interval. When active, OptiVolt will periodically call the full pipeline (fetch VRM data → solve LP → optionally write to Victron) on its own. No HA automation or REST command trigger is required.

### 1b. Alarm When Planning Stops
While Auto-Calculate is on with **Write to Victron**, OptiVolt puts a notification in Home Assistant when

- no plan has reached the inverter for 30 minutes (with an interval above 14 minutes: two intervals plus 2 minutes), or
- the inverter has less than 6 hours of schedule left, usually because tomorrow's prices have not arrived. The schedule then ends at midnight, so this alarm comes just after 18:00.

The notification says what stopped, since when, the last error and until when the inverter has a schedule. There is one per incident; it goes away by itself when planning works again. When the add-on was off for more than 10 minutes, no alarm is raised in the first 15 minutes after the start (with an interval above 10 minutes: one interval plus 5 minutes), and none while Auto-Calculate or Write to Victron is off.

For a message on your phone as well, enter a notify service such as `notify.mobile_app_phone` in **Settings → Auto-Calculate → Alarm on your phone**. It is sent once when the alarm starts and once when it is over. Home Assistant forgets its notifications when it restarts, so during an incident the phone message is the one that lasts.

Outside the add-on this uses the Home Assistant URL and token from the settings; without a token the alarm is only logged.

### 2. Victron DESS Mode 4 (Automatic)
OptiVolt automatically sets Dynamic ESS to **Mode 4** (Custom/Node-RED) via MQTT before writing schedules. This tells the VRM cloud to stop sending its own schedules, giving OptiVolt full local control of the inverter. Mode 4 does not persist across GX reboots, so OptiVolt checks and re-applies it on every schedule write.

OptiVolt writes both `Soc` and `TargetSoc` fields per schedule slot for compatibility with Venus OS >= 3.20, and fills all 48 schedule slots to eliminate gaps between writes.

**Price refresh:** There is a Victron API limitation where price data is not available when DESS is in Mode 4. OptiVolt has a built-in **DESS Price Refresh** feature (Settings → DESS Price Refresh) that temporarily switches to Auto/VRM mode at a configurable daily time so prices can update, then restores Mode 4 and triggers an immediate recalculation with fresh prices. No external HA automation needed.

### 2a. Shore Current Optimizer

OptiVolt can optionally adjust the Victron shore current limit while the current DESS slot is explicitly charging the battery from the grid. The loop observes battery power, the configured Multi RS MPPT operation mode, and the current shore limit over MQTT. When the MPPT reports `MPPT active`, it probes the shore limit upward by the configured step. When the MPPT reports `Voltage/current limited`, it backs off by the same step so PV is not curtailed. After a step down it waits 60 s before it steps up again.

The optimizer only steps the limit when all gates pass:
- `shoreOptimizer.enabled` is true.
- Battery power is above `minChargingPowerW` (for a step down only).
- The current cached OptiVolt plan row has `g2b > 0`, unless `gateOnDessSchedule` is disabled.
- MQTT readings are fresh.
- The MPPT state is either active or voltage/current limited.

One write limits every inverter in the system, so the limit is always given back. It goes straight to `maxShoreA` when the slot is not a grid-charge slot, when the solar charger is off, and while PV curtailment holds the panels off; when the optimizer is switched off or set to dry run; and when OptiVolt stops. A limit left low by a crash or power cut is released by the first ticks after the next start. While the optimizer is on, `maxShoreA` is therefore the grid limit of the house: set a lower limit there, not on the GX. An optimizer that is off never writes. `POST /settings` refuses limits outside 0–25 A or a minimum that is not below the maximum.

The default config is scoped to one controller path only: `multi/6/Pv/0/MppOperationMode` and `multi/6/Ac/In/1/CurrentLimit`. It does not aggregate across other MPPTs or write other Multi instances. `dryRun` defaults to true and logs would-be writes without publishing; disable dry run only after validating behavior. The current runtime state is available at `GET /shore-optimizer/status`.

### 2b. Battery Protection — Charge-current Limiter & Cell-balancing Tuner

Two voltage-driven runtime controllers protect the LiFePO4 pack, configured on the **Settings → Battery** sub-tab. Both read live cell data from the `essConfig` entities used by the ESS dashboard, both default to **disabled + dry-run**, and both write Home Assistant `number` entities via service calls (no MQTT). Status for both is exposed at `GET /battery`.

- **Charge-current limiter** (`batteryChargeControl`). Reacts to the live max cell voltage across all configured batteries and walks a discrete current ladder (default `400, 180, 50, 0` A): an emergency stop to 0 A above `emergencyVoltage` (3.65 V), a one-rung step **down** above `reduceVoltage` (3.5 V), and a dwell-gated one-rung step **up** below `restoreVoltage` (3.4 V). It writes `essConfig.system.maxChargeCurrentEntity`. It is boot-seeded from the observed register (no write on the first tick unless the voltage already asks for less). Lowering follows the register: a reduction is sent on every tick while the register reads above the target, so a command that Home Assistant accepted while the entity was unavailable is repeated. Raising needs a readable register and a plausible voltage from every pack; a missing pack that was last seen at or above `restoreVoltage`, or never, holds the limit and is named in the status. Without any valid voltage nothing is written. A step up that did not arrive (the register was not seen to follow, or was unavailable at the call) is repeated under the same rules after the stabilization time, with a wait that grows to an hour. That includes a register that dropped out for a moment and came back at the old value; it is judged a minute after the call. A register that was seen to follow and is lowered later belongs to somebody else and is left alone (`contention`). Home Assistant can show the register up to a minute late (the Victron integration holds a value back when it passed one on in the 10 s before), so an old value in it proves nothing: a level that was sent counts as on its way until it shows, or for ten minutes. In the first minute after a start the same goes for the levels an earlier process may have sent, so one of `currentLevels` set by hand in that minute is raised step by step. `POST /settings` refuses voltages outside 2.5–3.65 V or not in the order restore < reduce < emergency. This replaces the Home Assistant "Battery Charge Current State Machine" automation. Unlike the planner-side CV-phase taper (which caps the charge power the optimizer *schedules*), this actuates the real register in real time.
  - **Switched off, or to dry run, while it holds the current down**, it gives the current back: the top level is written once every pack is below `restoreVoltage` (the rule of any step up) and repeated until the register follows. This ends when the register is at the top level, when it reads another value than the limiter left, or when the limiter goes live again; in the first two cases not while a lower level can still show up. It is kept in `DATA_DIR/battery-charge-release.json`, so it survives a restart; a damaged record, or one that no process has touched for a week, is ignored. Meanwhile `release` in `GET /battery`, and the status line on the sub-tab, say what the current is limited to and why. The value the limiter left looks the same when somebody else sets it, so it is raised in that case too: to keep the current low with the limiter off, set a value that is none of `currentLevels`, such as 30 A. A limiter that is off from the start, without such a record, never writes.
- **Cell-balancing tuner** (`batteryBalanceControl`). For each BMS, reads max cell voltage + pack current and writes that BMS's `balanceStartVoltageEntity` and `balanceTriggerVoltageEntity`: a tight trigger with a high start near the top of charge, a looser trigger stepped down toward a bottom floor, and a high-current back-off. It writes only when the decided values differ from the BMS's current ones. This replaces the Home Assistant `periodic_balance_check` automation; the JK BMS still performs the actual balancing.

Single-owner contention is detected and logged if the matching HA automation is still running on the same register, so leaving dry-run on while you validate is safe. To go live: disable the HA automation, then clear `dryRun` and enable the OptiVolt controller.

### 3. Load Forecasting Periodic Trigger (Optional)
Call the endpoint `/predictions/forecast/now` periodically from Home Assistant (via a REST Command) to generate up-to-date load forecasts. Be sure to first configure the predictor on the optimizer page of the UI.
```yaml
rest_command:
  optivolt_predict:
    url: "http://601a68d0-optivolt:3000/predictions/forecast/now"
    method: GET
    headers:
      authorization: !secret optivolt_authorization
```

**When a sensor has no data.** The load and PV forecasts add and subtract energy sensors. For an hour in which one of them has no statistics while the others do, the result is unknown and that hour is left out, instead of counting the sensor as 0. The hour in which the sensor comes back is left out too: it holds the energy of the whole gap.

- **No data for a day, or none at all** (an entity that was renamed or removed): you get one Home Assistant notification (`optivolt_sensor_alarm`) that names the sensor and its entity id, and one phone message when `planAlarmNotifyService` is set. It goes away by itself when the sensor is back. Home Assistant being away, or having no data for any sensor, is not reported this way.
- **The last good forecast stays** when there is an hour of the day that no day of the lookback knows any more: at once after a rename, or after a silence almost as long as the lookback (about six days with a lookback of one week). It is used as far as it reaches. After a rename that is to the end of the day-ahead window, or up to `extraDays` further with the multi-day horizon; after a silence it ends the same night or the next. After that there is no plan until the sensor is back or its new entity id is entered.
- **A new device** counts as 0 before its first statistics, when its meter started there: no more than 10 kWh on the meter, and nothing counted by Home Assistant before. For a new entity of a device that existed already, the time before is unknown; a day after its first data there is a forecast again.
- A term in a formula that names no sensor still counts as 0. **Check sensors in Home Assistant** points it out.

### 3a. Automatic Strategy Selection (Optional)
The historical load predictor has a grid of strategies (lookback 1–26 weeks × day filter × mean/median). Instead of comparing them by hand on the Predictions tab, OptiVolt can backtest all of them for the active sensor once a day and keep, suggest, or apply the winner:

- `suggest` (default) records the best strategy; the Strategy Selection card shows it with an **Apply suggestion** button.
- `auto` rewrites the lookback / day filter / aggregation of `historicalPredictor` when the best beats the current strategy by at least `minImprovement_percent` (1–50 %). The sensor, predictor type, and PV config are never touched — the write re-reads the config and overlays only those three fields, so an edit you make while a run is scoring is kept — and the next auto-calculate tick forecasts with the new strategy. When the current strategy itself cannot be scored (typically a recorder gap exactly one lookback period before the window) there is no margin to measure, so the winner is only suggested, never applied automatically.

Enable it in the settings block (or from the Predictions tab):
```json
"predictionAutoSelect": {
  "enabled": true,
  "mode": "suggest",
  "time": "03:30",
  "metric": "mae",
  "minImprovement_percent": 10,
  "windowDays": 28
}
```
Auto-select only ever scores and writes the historical predictor. While the predictor type is `temperature` (see 3b) it records a `skipped` run ("active predictor is "temperature", not historical") and leaves `historicalPredictor` — the temperature predictor's fallback — untouched.

The defaults are deliberately conservative: on real data the weekly "winner" jumps between 1 and 26 weeks and all strategies sit within a few percent of each other over long windows, so a short window or a small margin would just chase noise. Every strategy is scored on the same hours (the window hours all of them could predict), so a strategy that skipped part of the window is not compared on a different sample than one that covered all of it. `GET /predictions/auto-select` returns the last run (`kept`, `suggested`, `applied`, `skipped` with a reason, or `failed` with the error); `POST /predictions/auto-select/run` runs one immediately (`{"apply": false}` for a dry run). A failed scheduled run is retried every minute until the 5-minute window closes, and a boot catch-up fires when no scheduled run completed in the last 24 h.

### 3b. Temperature-Anchored Load Predictor (Optional, opt-in)
For a load driven by outside temperature (e.g. a heat pump), the load forecast can anchor on the Open-Meteo `temperature_2m` forecast at the PV site coordinates instead of repeating past weeks. Each past day gets an effective temperature (4:2:1 blend of the day and the two before it); per day bucket the days are cut into temperature bins, each bin becomes an anchor (median temperature + median hourly profile), and a forecast hour interpolates between the anchors either side of the day's effective temperature.

It is never selected automatically. To evaluate it, press **Run Comparison** on the Predictions tab: the Strategy Comparison table gains temperature rows (lookback 2/4/6/8 weeks × day filter × 2/3/4/6 bins), scored on the same hours as the historical rows. To use it, set **Predictor Type** to "Temperature (opt-in)" in Predictions → Load Forecast, or press **Use** on a temperature row (which also moves the historical fallback to that row's sensor). Select **Historical** to switch back. Via the API: `POST /predictions/config` with `{"activeType": "temperature", "temperaturePredictor": {"sensor": "...", "lookbackWeeks": 4, "dayFilter": "all", "bins": 3}}`.

- `lookbackWeeks` is 1–8: Open-Meteo accepts `past_days` up to 92 but only returns temperatures for about the last 68 days, and the lookback plus the recent-accuracy week has to fit in that. Lookback days that still come back without a temperature produce a warning.
- `historicalPredictor` stays its fallback: without site coordinates, when Open-Meteo fails, or when no forecast hour has an anchor, the whole forecast comes from it; single hours without a temperature prediction are filled from it (never 0 W). Each fallback is returned as a warning and shown in amber on the Predictions tab.
- The comparison backtest uses observed temperatures where live use has a forecast, so temperature rows look somewhat better there than they will perform live.

### 4. Push Custom Pricing / Sensor Data (Optional)
> **Note:** OptiVolt can now read prices directly from Home Assistant sensors. Set `dataSources.prices` to `'ha'` in **Settings → HA Price Sensor** and configure the entity ID (e.g., a GE Spot sensor). Both hourly and 15-minute price intervals are supported. The manual push example below remains available as an alternative.

If you don't use VRM for pricing and instead manually push data (by setting data sources to "API" in the UI), you can use the `/data` endpoint.
```yaml
rest_command:
  optivolt_push_prices:
    url: "http://601a68d0-optivolt:3000/data"
    method: POST
    headers:
      authorization: !secret optivolt_authorization
    content_type: "application/json"
    payload: >-
      {% set import_data = state_attr('sensor.ecopower_consumption_price', 'consumption_data') %}
      {% set export_data = state_attr('sensor.ecopower_injection_price', 'injection_data') %}
      {% set step = 15 %}

      {% set import_start_ts = as_timestamp(as_datetime(import_data[0].time)) | int %}
      {% set export_start_ts = as_timestamp(as_datetime(export_data[0].time)) | int %}

      {% set import_start_iso = import_start_ts | timestamp_custom('%Y-%m-%dT%H:%M:%S.000Z', false) %}
      {% set export_start_iso = export_start_ts | timestamp_custom('%Y-%m-%dT%H:%M:%S.000Z', false) %}

      {
        "importPrice": {
          "start": {{ import_start_iso | tojson }},
          "step": {{ step }},
          "values": {{ (import_data | map(attribute='price') | list) | tojson }}
        },
        "exportPrice": {
          "start": {{ export_start_iso | tojson }},
          "step": {{ step }},
          "values": {{ (export_data | map(attribute='price') | list) | tojson }}
        }
      }
```

### 5. EV Charging
OptiVolt plans EV charging **natively** in the optimizer (it is the EV charging authority — there is no separate HA scheduler), co-optimised with the home battery so the two never fight for the same cheap hours.

- Configure in **Settings → EV Charging**: enable the feature, set the SoC/plug sensor entities, charger current/phases, battery capacity, target SoC and the "ready by" deadline. "Ready by" is a standing daily clock time in the server's time zone: the deadline is the next occurrence of that time, stays put at midnight and moves to the next day only once it has passed. The Today/Tomorrow selector says which day it first applied to, counted from the moment you saved it: "Tomorrow 09:00" saved at 07:00 skips the 09:00 two hours later, and from the next day on both settings mean the same. Leave the time empty to simply charge to target by the end of the plan. If the car is still charging and below its target when the deadline passes, that charge is finished first, for up to an hour and whatever the price (a price limit still applies); then the next deadline is planned. `readyBy` in `GET /ev/status` and `GET /ev/current` and `evReadyBy` in `GET /calculate/last` give the resolved deadline. With the multi-day horizon `on` and no "ready by" time, "the end of the plan" is the end of the forecast days, and a "ready by" time after the published prices is honoured in the forecast days: the car charges in the cheapest slots before then, published or predicted, and waits while the cheapest are still forecasts. It is first charged to **Charge right away up to SoC** (`evDeferMinSoc_percent`, default 20 %) as soon as possible, whatever the price (like the minimum SoC), so it never waits while below it. A predicted slot must beat the published ones by `riskMargin_cents_per_kWh` before the charge waits for it, and nothing is charged on a forecast price: the plan is re-solved every cycle, so the charge happens once those slots have published prices. Without a "ready by" time, a value at or above the target SoC turns waiting off (target due by the end of the published prices, as before). The EV tab lists a waiting charge faded and tagged "forecast" (its totals cover the published prices only), and `GET /ev/status` reports `targetDeferred: true` with `targetMet: null` while the target is due in a forecast slot. The car is only folded into the home-battery co-optimisation when it is actually plugged in.
- When `evActuationEnabled` is on, OptiVolt drives the charger directly (switch + charge-current entities); otherwise it plans the EV demand and shows it as an orange bar in the energy-flow charts.
- Home Assistant may have to wake the car before it can pass on a command, so a call to the charger gets 60 s. After a call that failed or timed out, the switch entity tells at the next tick whether it came through: if it shows what was asked, the command counts as given. Otherwise it is sent again, after 1, 2, 4 and then every 5 minutes (at the default `evControlIntervalSeconds` of 60). A command the plan newly wants never waits for that. A switch that showed "on" before the first try never proves a start: somebody started that charge by hand, or the car fell asleep and the switch kept its last state. So the start is repeated until it works, and a charge that was going on already is not stopped at the end of the planned block. If such a start did work but its answer got lost, OptiVolt cannot tell, and leaves that charge alone too. (Pressing Stop while such a start is being repeated does end the charge.) A charge started in the car's own app shows up to ten minutes late: when a planned block begins before that, it looks like OptiVolt's own start and is stopped with the block. One exception: in the 12 minutes after OptiVolt itself started without being able to read the switch, an "on" may be a charge of its own and is stopped with the block. A switch that showed "off" before a stop proves that stop only after 12 minutes. A start that is still unconfirmed is forgotten when the plug sensor says that the car is not connected, and the charge current is not set while an on or off is unconfirmed. In Auto, a charge that somebody starts after a stop of OptiVolt that worked is reported as `contention` in `GET /ev/actuation` and left alone, and so is a car that starts charging by itself when it is plugged in.
- **The Stop button stops the car, whoever started the charge:** the car itself, its app, an automation or OptiVolt. For as long as Stop is on, a stop goes out whenever the switch shows "on" and the car is plugged in, also when somebody starts the charge later. Such a charge can show in Home Assistant up to ten minutes late. A stop that is refused, or that the switch doesn't follow, is sent again after the same growing wait as every other command. A charge that OptiVolt did not start is stopped only while Home Assistant can read both the plug and the switch: a car that isn't plugged in at home can be charging somewhere else.
  - A car that sleeps can still show an old "on", and a stop wakes it. After you press Stop that normally happens once. The switch then shows "off", but when the car falls asleep before Home Assistant looks at it again, the old "on" comes back. OptiVolt therefore leaves an "on" alone for as long as the level is the same as at its last stop, unless the switch has shown "off" for 12 minutes in between. A charge that somebody starts within those 12 minutes is stopped as soon as Home Assistant shows another level, at 11 kW after about 12 minutes at most.
- **A car that refuses the first start of a block is tried for as long as the plan wants to charge.** After six tries in a row over at least 17 minutes, so normally after about 18 minutes, you get one Home Assistant notification (`optivolt_ev_alarm`) if the car is more than 2 % below its target, and one phone message when `planAlarmNotifyService` is set. A car that fell asleep shortly before the block can refuse for ten minutes until Home Assistant looks at it again; that gives no message, also when you press Stop and Auto meanwhile. A start that Home Assistant did not answer in time counts only after 12 minutes, because it can still show until then. The tries of the last 12 hours are counted, across planned blocks, until the car charges, is unplugged or is full, and there is one message until then, also after a restart. There is no message while the switch still shows an old "on" from before the car fell asleep: OptiVolt can't tell that from a charge somebody started.
- **A car that stops in the middle of a planned block is started again once.** When OptiVolt's start worked, the plan still wants to charge and the switch has shown "off" for five minutes in a row, one new start goes out. Home Assistant can show the stop up to ten minutes late. A new start that is refused is tried four times in seven minutes. There is one new start per planned block, however long new plans make that block; after the car was unplugged, or in the next block, it can happen again.
  - It is left alone after Stop, when it is unplugged, when its level is unknown or less than 2 % below the target (a car at its own limit), and when somebody switched it off in Home Assistant. Home Assistant only knows who that was if the car answered within 5 s. A charge that was stopped in the car's own app, by an automation, or by hand with a slower answer is therefore started again once too.
  - If the new start doesn't help and the car is more than 2 % below its target, you get one Home Assistant notification (`optivolt_ev_alarm`), and one phone message when `planAlarmNotifyService` is set. It is one and the same notification as for a car that refuses the first start: when the one case turns into the other, its text changes and the phone gets no second message. The notification goes away when the car charges again, is unplugged or is full, or when you pause or switch off the charger control.
  - `newStart` in `GET /ev/actuation` says when the switch went off, when the last start was sent, how many tries it took and what came of it: `charging`, `refused` or `stopped_again`.
- **A new plan every few minutes doesn't make the car stop and start.** A quarter of an hour in which the car charges as planned is finished, unless the target is reached, you press Stop, the car is unplugged, the price is above your limit or EV charging is switched off. A quarter that was only needed for the minimum level ends when the car reads that level. For the quarters after it the car stays with the last plan, unless moving saves more than 3 cents over the whole plan, or the target or the "ready by" time needs it. (The solver stops close to the best plan, not at it, so two plans that are equally good can differ by 2 to 3 cents.) When the car needs a quarter more or less, that quarter is added or dropped at the edge of a block. The plan, the Victron schedule and the charger all follow the same quarters.
  - After a restart, or when a setting, the target or the "ready by" time has changed, or the last plan is older than `evMaxPlanAgeSeconds`, the car is planned from scratch.
  - When Home Assistant can't tell the car's level or whether it is plugged in, a car that was in the last plan is taken to charge as planned until it can, for 12 hours at most. That is long enough for a car that sleeps from a restart of Home Assistant in the evening until its cheap hours: starting the charge wakes it, and then it can be read again.
  - When the multi-day plan can't be solved in time, it is solved once more with the car in the quarters of the last plan, or in the cheapest published ones if those save more than 3 cents. Such an extra solve gets at most 5 seconds, and only what is left of the 45 seconds that the solves of one plan may take together (30 without the multi-day horizon). If that doesn't work either, the plan is on published prices only.
  - The plan starts at the beginning of the running quarter with the level the car had then. While the car charges it plans whole quarters, a little more than needed: the car stops by itself at the target. So the level in the plan can be a few percent below the one the car shows. With a grid connection smaller than the car's power it plans exactly what the car needs, because the home battery has to supply the rest.
- **Charge taper (learned, forecast-only):** enable **Model charge taper (learned)** to forecast the car's charge-acceptance taper near full SoC. OptiVolt learns the acceptance curve from the car's own SoC history (the same adaptive-learning pipeline as the home battery) and caps the planned EV charge power per SoC band, so the plan stops assuming a flat rate up to target. It never *commands* a lower current — the car's BMS already tapers physically; this only makes the plan realistic. Requires adaptive learning in **auto** mode and accrues confidence over a few charging sessions before it applies.

### 5a. EV Charger Control via REST Sensor (Optional)

Poll the `/ev/current` endpoint every minute to get the current slot's EV charging decision. Add this to your HA `configuration.yaml`:

```yaml
rest:
  - resource: http://601a68d0-optivolt:3000/ev/current
    headers:
      Authorization: !secret optivolt_authorization
    scan_interval: 60
    sensor:
      - name: "OptiVolt EV Charge Mode"
        value_template: "{{ value_json.ev_charge_mode }}"
        unique_id: optivolt_ev_charge_mode

      - name: "OptiVolt EV Charge Current"
        value_template: "{{ value_json.ev_charge_A }}"
        unit_of_measurement: A
        device_class: current
        unique_id: optivolt_ev_charge_current_a
```

Use `sensor.optivolt_ev_charge_mode` and `sensor.optivolt_ev_charge_current_a` in automations to control your charger. The mode values are `off`, `fixed`, `solar_only`, `solar_grid`, and `max`; the current is the target charge rate in amps.

### 6. Adaptive Learning (Plan Accuracy)
OptiVolt can learn from actual battery behavior to improve future plans. When enabled, it samples the real battery SoC, load, and PV from MQTT/VRM at each calculation tick and compares them against the solver's predictions. Over time, it builds per-SoC efficiency curves (100 points, one per SoC%) that capture how charge and discharge efficiency varies across the battery's state of charge.

- **Enable in UI:** toggle "(Dis)Charge Adaptive Learning" in the Predictions tab sidebar.
- **Two modes:**
  - `suggest` (default): collects data and exposes accuracy metrics via the API and Predictions tab, but does not modify the solver's parameters.
  - `auto`: additionally applies the per-SoC efficiency curve to the LP solver so future plans automatically account for observed losses.
- **`minDataDays`:** minimum days of data before calibration produces results (default: 3).
- **Confound filtering:** slots where actual load or PV deviated >20% from prediction (e.g. unexpected appliance) are automatically excluded from calibration to avoid contaminating efficiency data with forecast errors.
- **Per-SoC curves:** unlike a single efficiency number, the 100-point curves capture how efficiency varies across SoC levels. This naturally models CV phase tapering at high SoC, different bulk-phase behavior, and DESS throttling patterns.
- **View in UI:** the Predictions tab shows predicted vs actual SoC charts, deviation diffs, an efficiency curve chart (charge + discharge by SoC%), and calibration metrics. A "Reset Calibration Data" button allows starting fresh (e.g. after battery replacement).
- **API endpoints:**
  - `GET /plan-accuracy` — latest plan's predicted vs actual deviations
  - `GET /plan-accuracy/calibration` — current calibration curves, aggregate rates, and confidence
  - `GET /plan-accuracy/history?days=7` — historical accuracy reports
  - `GET /plan-accuracy/soc-samples?days=1` — raw SoC/load/PV samples
  - `POST /plan-accuracy/calibration/reset` — clear all calibration data
  - `POST /plan-accuracy/reset-all` — clear all adaptive learning data (calibration, plan history, SoC samples)

### 7. Multi-day Horizon with Forecast Prices (Optional, opt-in)
By default the plan ends where the published day-ahead prices end (midnight tonight, or midnight tomorrow once tomorrow's prices are out). The `extendedHorizon` settings block can extend it by 1–4 days, priced with a **forecast** of the market price, so the optimizer itself decides how much charge to carry over into the next days. Forecast prices are never written to Victron or any other actuator: only the published-price part of the plan is executed, and the plan without the extension is always solved first and used whenever the extension cannot be.

```json
"extendedHorizon": {
  "mode": "off",
  "extraDays": 3,
  "forecastUrl": "auto",
  "region": "NL",
  "importVat_percent": 21,
  "riskMargin_cents_per_kWh": 1.0,
  "refreshMinutes": 60
}
```

- `mode`: `off` (default) fetches nothing. `collect` fetches and logs the forecast (and extends the load/PV forecasts) but leaves every plan unchanged; use it for a week or so to see how good the forecast is. `on` also plans the extra days.
- `extraDays` (1–4): days planned past the end of the published prices (rounded to local midnight).
- `forecastUrl`: `auto` (default) uses the **EpexPredictor** add-on from this repository when it is installed and started, and otherwise the public server `https://epexpredictor.batzill.com` (the plan then shows a warning saying why the add-on was not used). There is no URL to type: OptiVolt asks the Supervisor for the add-on's state and hostname (read-only, cached for 10 minutes, so an add-on started later is picked up). Or a base URL of a forecast service (`http` or `https`, no user name or password in it) to pin one; `/prices` is appended. The status line on the Multi-day horizon card names the source (local add-on, public server or the URL).
- `region`: the bidding zone (`NL`, `BE`, `DE`, `AT`, `FR`, `DK1`, `DK2`, `SE1`–`SE4`, `ES`, `PT`).
- `importVat_percent`, `riskMargin_cents_per_kWh`: how forecast market prices become import prices, and how much a forecast must save before the plan carries more (or less) charge over than it would without the extension, or (EV without a "ready by" time) before the car's charge waits for a forecast day.
- `refreshMinutes` (30–600): how often the forecast is refreshed (plus a few minutes of random jitter, and never later than 10 h after the last fetch, 2 h before a forecast counts as missing). It is also refreshed soon after new day-ahead prices appear.

The solar forecast for the extra days is a second Open-Meteo request (ICON seamless). Open-Meteo is often busy for a moment at a whole quarter of an hour, so a failed one is tried twice more, after 1 and 2 s. When that fails too, the last good answer for the same place is used for up to 6 hours, and the log says how old it is.

**Outbound call.** With `mode` set to `collect` or `on` and the forecast from the public server (`forecastUrl` `auto` without a running add-on, or that URL set explicitly), OptiVolt calls the third-party forecast service [EpexPredictor](https://github.com/b3nn0/EpexPredictor) at `epexpredictor.batzill.com` from the background data refresh (never while a plan is being solved): `GET /prices?region=<region>&unit=CT_PER_KWH&startTs=<local midnight>`, at most once per `refreshMinutes` and at most every 30 minutes around the daily price publication or after a failure. The request contains only the region and the start time; like any HTTP request it also reveals your public IP address to that host. No account, token, site or usage data is sent. The public service is offered free of charge with **no guarantees** and on a **fair-use** basis, so keep `refreshMinutes` at 60 or more. If it is slow or down, OptiVolt keeps the last forecast (for up to 12 h, after which it counts as missing) and plans without the extension. To avoid the third-party server entirely, install and start the **EpexPredictor** add-on from this same add-on repository; with `forecastUrl` `auto` OptiVolt uses it from the next refresh (it is only reachable from other add-ons; no port is opened on your network). To pin it instead, set `forecastUrl` to its hostname from the add-on's Info tab, normally `http://601a68d0-epexpredictor`. It runs the same open-source forecaster (BSD-3) locally; it still downloads its inputs (weather from Open-Meteo, prices from energy-charts.info, optionally ENTSO-E load), but no longer depends on the author's server. Outside Home Assistant, run EpexPredictor in Docker and point `forecastUrl` at it, for example `http://192.168.1.10:8000`.

Each day, the first forecast fetched after the day-ahead publication is also kept (hourly, 5 days ahead, last 60 days) in `price-forecast-log.json` in the add-on's data directory, so the forecast error can be measured before switching to `on`.

## Architecture & HTTP API

```text
app/                 # Static web UI (index.html, main.js, app/src/**)
api/                 # Express TypeScript server (routes + services)
lib/                 # TypeScript core logic: LP builder, parser, DESS mapper, VRM + MQTT clients
optivolt/            # Home Assistant add-on (config, Dockerfile, rootfs, translations)
repository.yaml      # HA add-on repository metadata
```

Key services under `api/services/`:
- `planner-service.ts` — Orchestrates the full pipeline (VRM refresh → LP build → HiGHS solve → DESS map → MQTT write).
- `ha-ev-service.ts` — Reads EV charging schedule from Home Assistant REST API.
- `ha-price-service.ts` — Reads electricity prices from Home Assistant sensor (e.g., GE Spot).
- `auto-calculate.ts` — Internal timer that triggers calculations on a configurable interval.
- `plan-status.ts` — The persisted status record: last plan that reached the inverter, last schedule write, schedule end, last error (`plan-error-text.ts` puts it in plain words).
- `plan-alarm.ts` — Warns through Home Assistant when planning stops or the inverter's schedule runs out.
- `sensor-alarm.ts` — Refuses a forecast that would be wrong because a sensor has no data, and tells the owner which sensor it is.
- `owner-alarm.ts` — One notification and one phone message per incident, for `sensor-alarm.ts` and `ev-alarm.ts`.
- `plan-history-store.ts` — Persists plan snapshots (predicted SoC trajectories) for adaptive learning.
- `soc-tracker.ts` — Samples actual battery SoC from MQTT and stores in a ring buffer.
- `plan-accuracy-service.ts` — Compares predicted vs actual SoC to compute deviation metrics.
- `efficiency-calibrator.ts` — EMA-based calibration of effective charge/discharge rates from observed deviations.

The **UI** is static and calls the **Express API** on the same origin. Server-owned state lives in `DATA_DIR`:

- `plan-status.json` stores the planning status record and the state of its alarm, so a restart does not reset the clock.
- `settings.json` stores system, algorithm, Home Assistant, data-source, and EV settings.
- `data.json` stores time-series data, current SoC, EV load, rebalance state, and manual prediction adjustments.
- `prediction-config.json` stores load/PV prediction model configuration.

Data-source behavior is explicit: when a data source is set to `vrm`, VRM refreshes own that series in `data.json`; when set to `api`, pushed data or prediction endpoints may write that series. The solver always reads persisted settings and data server-side.

The **API** exposes:

- `GET /settings` — Reads persisted settings, or `api/defaults/default-settings.json` when missing.
- `POST /settings` — Merges the incoming settings object into `DATA_DIR/settings.json`. The web UI saves only what was changed on that page: just before it saves a field of a block (such as `batteryChargeControl` or `autoCalculate`) it reads `GET /settings` and puts the field into the block as it is stored then, so a page that was open for days doesn't undo a change made elsewhere. If that read fails, nothing is saved and the page says so. A number, or a list of numbers, counts once you leave the field or press Enter; while you type, nothing is sent. One that was emptied is no change: the stored value comes back when you leave the field; type 0 to store 0. When a number of `batteryChargeControl` or `batteryBalanceControl` is refused, the other changes of that block are saved, and the page says which stored value stays in force. The Predictions tab does the same with `GET`/`POST /predictions/config`.
- `GET /data` — Reads persisted time-series data.
- `POST /data` — Injects custom time-series data. The payload maps arrays of 15m values:
  ```json
  {
    "importPrice": {
      "start": "2024-01-01T00:00:00.000Z",
      "step": 15,
      "values": [10.5, 11.2, 12.0, 11.8]
    },
    "evLoad": {
      "start": "2024-01-01T00:00:00.000Z",
      "step": 15,
      "values": [0, 0, 7400, 7400]
    }
  }
  ```
- `POST /calculate` — Builds and solves the LP with **HiGHS** from persisted settings/data. Optional body flags: `updateData` refreshes VRM series before solving, and `writeToVictron` attempts an MQTT DESS schedule write.
- `GET /calculate/last` — Returns the cached last plan (same payload shape as `POST /calculate`, plus `computedAtMs`) without triggering a solve; 404 until a first plan has been computed. The web UI hydrates from this on page load so the dashboard renders instantly instead of waiting for a solve. A visible page asks again every minute, and when it is shown again, and draws a newer plan by itself; with the `ETag` of the last answer in `If-None-Match` an unchanged plan is an empty 304.
- `GET /status` — How automatic planning is doing: `lastPlanAtMs` (last plan that reached the inverter), `lastWriteAtMs` (last schedule write), `scheduleEndMs`, `lastError` (`atMs`, `stage`, `message`), `alarm` (`sinceMs`, `reason`: `noPlan` or `shortSchedule`; `null` when all is well) and `watching` (automatic planning with writing to the inverter is on). Always 200; `/health` is separate and does not depend on it.
- `POST /vrm/refresh-settings` — Fetches latest Dynamic ESS limits/settings from VRM and persists.
- `GET /predictions/config` — Reads prediction configuration plus `isAddon`.
- `POST /predictions/config` — Saves prediction configuration (merged into the stored config; only the keys you send are validated). `historicalPredictor.lookbackWeeks` must be an integer from 1 to 52, `activeType` one of `historical`/`fixed`/`temperature`, `dayFilter`/`aggregation` known values, `temperaturePredictor` `{ sensor, lookbackWeeks 1–8, dayFilter, bins 2–8 }`, and `sensors`/`derived`/`pvConfig` must be well-formed — anything else is a 400. Home Assistant URL/token are intentionally stored in `/settings`, not this file, and are stripped if sent.
- `GET /predictions/adjustments` — Lists active manual forecast adjustments and prunes expired ones.
- `POST /predictions/adjustments` — Creates a manual forecast adjustment for `load` or `pv`.
- `PATCH /predictions/adjustments/:id` — Updates a manual forecast adjustment.
- `DELETE /predictions/adjustments/:id` — Deletes a manual forecast adjustment.
- `POST /predictions/validate` — Runs load-predictor validation (all strategies × all sensors, 7-day window) against Home Assistant history. Returns metrics only (`mae`, `rmse`, `mape`, `n`, `nSkipped` per strategy; each row has `type: 'historical'` or `'temperature'`) plus `warnings` (e.g. why the temperature rows are missing); the per-hour series behind a chart comes from the endpoint below.
- `POST /predictions/validate/strategy` — Per-hour actual vs predicted for one strategy over the same 7-day window; body `{"sensor", "lookbackWeeks", "dayFilter", "aggregation"}` (validated like `historicalPredictor`), or `{"type": "temperature", "sensor", "lookbackWeeks", "dayFilter", "bins"}` for a temperature strategy (validated like `temperaturePredictor`). Returns `{ strategy, validationPredictions }`.
- `POST /predictions/sensors/check` — Checks the prediction sensors against Home Assistant (one `GET /api/states`): each entity exists, has a numeric state, an energy unit (Wh/kWh/MWh) matching the configured one, and a `total`/`total_increasing` state class; each derived formula term names a known sensor defined before it. The body may carry unsaved `sensors`/`derived`; omitted keys come from the stored config. Read-only and advisory: an unreachable HA returns 200 with `reachable: false`, and saving the config is never blocked.
- `GET /predictions/auto-select` — Auto-select settings plus the last run; add `?history=1` for the full run history (up to 60 records).
- `POST /predictions/auto-select/run` — Runs strategy selection now; body `{"apply": false}` forces a dry run (send it with `Content-Type: application/json`, otherwise the body is not parsed and the run defaults to `apply: true`). `apply` must be a boolean; anything else is a 400. 409 while a run is in flight.
- `POST /predictions/load/forecast` — Runs the active load forecast and returns adjusted forecast data with `rawForecast` when adjustments apply.
- `POST /predictions/pv/forecast` — Runs the PV forecast when PV configuration is complete.
- `POST /predictions/forecast` — Runs load and PV forecasts together, persists raw forecasts according to data-source settings, and returns adjusted forecasts. A forecast has `missingSensors` when sensors behind it had no data for a day.
- `GET /predictions/forecast/now` — Same combined forecast path with recent comparison disabled.
- `GET /plan-accuracy/*` — Plan accuracy and adaptive learning (`/plan-accuracy`, `/calibration`, `/history`, `/soc-samples`, `/snapshots`).
- `GET /ev/current` — Current time slot's EV charging decision (`ev_charge_mode`, `ev_charge_A`, source flows, EV SoC). On a forecast-priced slot of a multi-day plan there is no current slot: `timestampMs` and the plan fields are `null`.
- `GET /ev/schedule` — Full per-slot EV charging schedule from the last computed plan.
- `GET /ha/entity/:entityId` — Fetch live entity state from Home Assistant (used to validate EV sensor configuration).
- `GET /ess/state` — Live per-battery + system snapshot for the ESS dashboard (cells, temperatures, SoC, balancing, alarms, and SoC-calibration targets), read in one bulk Home Assistant `/api/states` call. Per-entity tolerant: a missing/renamed id yields a `null` value rather than blanking the tab.
- `GET /ess/history?hours=&period=` — Trend series (cell voltages, temperatures, per-battery SoC) for the dashboard charts. Prefers pre-aggregated statistics and falls back to raw recorder history for entities without statistics.
- `POST /ess/battery/:index/soc-calibration` — Writes `{ socPercent }` (whole percent, 0–100) to the battery's configured SoC-calibration `number` entity via HA `number.set_value` — the dashboard's one hardware-write path. Errors: `400` (bad index/value), `404` (no such battery), `422` (ESS disabled / HA unconfigured / no calibration entity), `502` (HA write failed).
