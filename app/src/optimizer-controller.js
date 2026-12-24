import {
  drawFlowsBarStackSigned,
  drawSocChart,
  drawPricesStepLines,
  drawLoadPvGrouped,
} from "./charts.js";
import { keepRowInPlace, renderTable } from "./table.js";
import { debounce, effectiveTargetSoc } from "./utils.js";
import { saveConfig } from "./config-store.js";
import { showSaveStatus } from "./save-status.js";
import { serverNowMs } from "./server-clock.js";
import { fetchLastPlan, fetchPlanStatus, fetchStoredSettings, requestRemoteSolve } from "./api/api.js";
import { updateEvPanel } from "./ev-tab.js";
import { isBlock, isSameField, mayBeStored, textOf } from "./form-save.js";
import {
  hydrateSettingsKeys,
  isCvThresholdHalfTyped,
  settingsFields,
  settingsFieldsForElement,
  settingsKeysForElement,
  shownValues,
  snapshotUI,
  updatePlanMeta,
  updateRebalanceNudgeUI,
  updateSummaryUI,
} from "./state.js";

// How often a visible page looks for a new plan.
const PLAN_CHECK_INTERVAL_MS = 60_000;

// A plan that lies further ahead of the server's clock than this was made
// before that clock was set back.
const MAX_PLAN_AHEAD_MS = 60_000;

// True when a server error message is about `key` ("dischargeEfficiency_percent
// must be …", "cvPhase.thresholds[0].soc_percent …").
function messageNamesSetting(message, key) {
  return typeof message === "string"
    && (message === key || [" ", ".", "["].some((sep) => message.startsWith(key + sep)));
}

// Blocks with a switch that turns a function off. A refused number must not hold that switch back,
// so the rest of these blocks is saved without it.
const SAVED_WITHOUT_REFUSED_FIELD = ["batteryBalanceControl", "batteryChargeControl"];

const blockOf = (field) => field.split(".")[0];

// The `changed` fields of such a block that `message` refuses, in the order it names them. A wrong
// order names two thresholds: when both were changed, either can be the wrong one, so neither is
// saved. None: it isn't clear what is refused.
function refusedFieldsIn(message, changed) {
  return [...new Set(message.split(/[^\w.]+/))]
    .filter((name) => changed.includes(name) && SAVED_WITHOUT_REFUSED_FIELD.includes(blockOf(name)));
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

export function createOptimizerController({ els, services = {} }) {
  const deps = {
    debounce,
    drawFlowsBarStackSigned,
    drawLoadPvGrouped,
    drawPricesStepLines,
    drawSocChart,
    fetchLastPlan,
    fetchPlanStatus,
    fetchStoredSettings,
    renderTable,
    requestRemoteSolve,
    saveConfig,
    hydrateSettingsKeys,
    // Called after controls were refilled from the server, so copies of them
    // elsewhere on the page (the pinned quick-settings fields) can follow.
    onSettingsRehydrated: () => {},
    settingsFieldsForElement,
    settingsKeysForElement,
    snapshotUI,
    updateEvPanel,
    updatePlanMeta,
    updateRebalanceNudgeUI,
    updateSummaryUI,
    ...services,
  };

  let lastTableRows = [];
  let lastTableRebalanceWindow = null;
  let lastFlowsRenderData = null;
  let lastEvReadyBy = null; // "ready by" deadline of the plan on screen (ISO)
  let planComputedAtMs = -Infinity; // when the plan on screen was made; -Infinity: unknown
  let planPreviewAtMs = null; // and its car preview, which the server adds a moment later
  let planEtag = null; // of the last plan GET /calculate/last sent
  let planStatus = null; // what the status line says about it: { label, nonOptimal, failures }
  let planInterval_m = 15; // minutes between two plans, as stored
  let planCheck = null; // AbortController of the last look for a new plan
  let solvesRunning = 0; // of this page
  // While the status line shows a message that the age of the plan must not
  // replace: tells whether the reason for it is still there.
  let statusHeld = null;
  let settingsNotSaved = false; // the last save was refused or failed
  // The error of a run of this page that had to send its plan to the inverter,
  // { message, atMs }, until a plan has reached the inverter after it or a run
  // of this page succeeds.
  let unsentError = null;
  // Settings keys the user edited in this tab and that no successful save
  // has carried yet, each with the generation of its latest edit. A save
  // sends the form's current value for exactly these keys, whatever value the
  // server may hold: a field the user never touched here is never sent, so a
  // value the server changed on its own (rebalancing switched off after a hold
  // cycle, stepSize_m or system limits from a VRM refresh, an edit in another
  // tab) is not reverted by a form that still shows the old one, and a value
  // the user did set is always sent, even when it matches an older one.
  // Of a setting that is saved as one block only the fields that differ from
  // what the form showed are the user's; saveConfig takes the rest from the
  // server.
  const dirtyKeys = new Map();
  let editGeneration = 0;
  // The fields of blocks that were edited since the last save started, and every number field that was emptied.
  const editedFields = new Set();
  // Blocks with a refused field whose other changes are saved: they go on with a mix of new values
  // and the stored one, and the message says so for as long as the field is refused.
  const savedAroundRefused = new Set();
  // The fields of which an edit asks for a new plan.
  const fieldsToPlan = new Set();
  let planIsBehind = false; // such a field was stored, or may be, and no plan was started since
  let savesToDo = 0; // running or waiting for their turn
  // How many saves have started with each key, so a plan solved before a
  // save of that key does not overwrite it (see syncRebalanceFromPlan).
  const saveStarts = new Map();
  let rebalanceSavesAtPlan = 0; // that count for rebalancing when the last plan was drawn
  // Saves run one at a time, in order, so they cannot complete out of order.
  let saveChain = Promise.resolve();
  // Fields whose server value is not shown yet because the control was being
  // typed in (field -> the settings to fill it from); shown once the user
  // leaves it without editing.
  const pendingRefill = new Map();
  const shown = shownValues(els);

  const debounceRun = deps.debounce(onRun, 250);
  // The form is read when the debounce fires, not when it was queued, so a
  // save never carries form values older than a rehydrate in between.
  const persistConfigDebounced = deps.debounce(() => {
    void persistConfig();
  }, 600);

  // An edit that changes the plan. Emptying a number field changes nothing, and takes back an edit of
  // that field that was still waiting. If the save that follows has something else to store that asks
  // for a plan, it makes one (see persistConfig).
  function solveAfterEdit(control) {
    const fields = deps.settingsFieldsForElement(els, control);
    if (fields.some(shown.isEmptied)) {
      debounceRun.cancel();
      return;
    }
    for (const field of fields) fieldsToPlan.add(field);
    debounceRun();
  }

  async function onRun() {
    solvesRunning += 1;
    planCheck?.abort(); // this solve overtakes its answer
    if (typeof persistConfigDebounced.cancel === "function") {
      persistConfigDebounced.cancel();
    }

    if (els.status) {
      els.status.textContent = "Calculating…";
      els.status.className = "text-sm font-medium text-ink dark:text-slate-100";
    }

    const runBtn = els.run;
    if (runBtn) {
      runBtn.classList.add('loading');
      runBtn.disabled = true;
    }

    let settingsError = null;
    let writeToVictron = false;
    try {
      // A rejected save (e.g. a 400 for a blank efficiency field) does not
      // stop the solve, which then runs on the settings already stored. The
      // rejection must stay on screen though: the success label below would
      // otherwise replace it, and every later edit would be dropped unseen.
      settingsError = await savePendingConfig();
      planIsBehind = false;

      const updateData = !!els.updateDataBeforeRun?.checked;
      writeToVictron = !!els.pushToVictron?.checked;
      const rebalanceSavesAtSolve = saveStarts.get("rebalanceEnabled") ?? 0;
      const result = await deps.requestRemoteSolve({ updateData, writeToVictron });
      unsentError = null;
      syncRebalanceFromPlan(result?.summary?.rebalanceStatus, rebalanceSavesAtSolve);

      // The plan is solved (and, if asked, already written) by now: a panel
      // that fails to draw must not turn that into an "Error" or blank the
      // summary, so render failures are reported separately.
      const failures = renderPlanResult(result);
      setPlanStatus(
        result,
        `Plan ${failures.length > 0 ? "calculated" : "updated"}${writeToVictron ? " and sent to Victron" : ""}`,
        failures,
      );
      showPlanStatus({ age: false });
      if (settingsError != null) showSettingsNotSaved(settingsError);
    } catch (err) {
      console.error(err);
      const failedAtMs = serverNowMs();
      const notSaved = settingsError != null ? ` (settings not saved: ${settingsError})` : "";
      if (writeToVictron) {
        unsentError = { message: err.message, atMs: failedAtMs };
        // Once the settings are saved it is shown again without them.
        showRunError(err.message + notSaved, () => settingsError == null && unsentError !== null);
      } else {
        // Stays until a plan made after this moment shows that solving works again.
        showRunError(err.message + notSaved, () => planComputedAtMs <= failedAtMs);
      }
      deps.updateSummaryUI(els, null);
    } finally {
      solvesRunning -= 1;
      if (runBtn) {
        runBtn.classList.remove('loading');
        runBtn.disabled = false;
      }
    }
  }

  // Render everything a solved (or cached) plan drives: plan meta, summary,
  // rebalance nudge, schedule table, overview charts, and the EV panel.
  // Each panel renders on its own, so one that throws cannot stop the rest.
  // Returns the failures as "panel: message" strings (empty when all drew).
  function renderPlanResult(result) {
    const failures = [];
    const renderGuarded = (panel, draw) => {
      try {
        draw();
      } catch (err) {
        console.error(`Failed to render ${panel}:`, err);
        failures.push(`${panel}: ${err?.message ?? err}`);
      }
    };

    const rows = Array.isArray(result?.rows) ? result.rows : [];
    planComputedAtMs = Number.isFinite(result?.computedAtMs) ? result.computedAtMs : -Infinity;
    planPreviewAtMs = result?.evPreview?.computedAtMs ?? null;
    rebalanceSavesAtPlan = saveStarts.get("rebalanceEnabled") ?? 0;

    renderGuarded("plan info", () => deps.updatePlanMeta(els, result.initialSoc_percent, result.tsStart));
    renderGuarded("summary", () => deps.updateSummaryUI(els, result.summary));
    renderGuarded("rebalance notice", () => deps.updateRebalanceNudgeUI(els, result.rebalanceNudge));

    const cfgForViz = getVizConfig(rows);
    lastEvReadyBy = result?.evReadyBy ?? null;
    let evSettings = null;
    renderGuarded("EV settings", () => { evSettings = getEvSettings(); });

    lastTableRows = rows;
    lastTableRebalanceWindow = result?.rebalanceWindow ?? null;
    renderGuarded("schedule", () => renderScheduleTable());

    // When the car is disconnected the real plan has no EV; the backend then
    // returns evPreview — the schedule as it would be if plugged in now. It is
    // display-only (never applied to Victron) and is confined to the EV tab. The
    // optimizer overview reflects only the real plan, so the overview charts are
    // NOT given the preview: the overview SoC chart shows an EV-SoC line only when
    // the car is actually in the plan (its EV SoC lives in `rows`).
    const evPreview = result?.evPreview ?? null;
    renderAllCharts(rows, cfgForViz, result?.rebalanceWindow ?? null, evSettings, null, renderGuarded);
    renderGuarded("EV panel", () => deps.updateEvPanel(
      els,
      evPreview?.rows ?? rows,
      evPreview?.summary ?? result?.summary,
      cfgForViz.stepSize_m,
      evPreview,
      lastEvReadyBy,
    ));
    return failures;
  }

  // `failures`: the panels that could not be drawn (see renderPlanResult).
  function setPlanStatus(result, label, failures) {
    const solverStatus = typeof result?.solverStatus === "string" ? result.solverStatus : "OK";
    const nonOptimal = isNonOptimal(solverStatus);
    planStatus = { label: nonOptimal ? `Plan status: ${solverStatus}` : label, nonOptimal, failures };
  }

  // Green, or amber when something is wrong with the plan, with drawing it, or
  // when it is older than two planning intervals.
  function showPlanStatus({ age = true } = {}) {
    statusHeld = null;
    if (!els.status) return;
    const { label, nonOptimal, failures } = planStatus;
    const ageMs = planAgeMs();
    // Not a number that is still being typed.
    if (!dirtyKeys.has("autoCalculate")) planInterval_m = Number(els.autoCalcInterval?.value) || planInterval_m;
    const old = Number.isFinite(ageMs) && ageMs > 2 * planInterval_m * 60_000;
    const more = failures.length > 1 ? ` (+${failures.length - 1} more)` : "";
    els.status.textContent = label
      + (age ? ` (${formatPlanAge(ageMs)})` : "")
      + (failures.length > 0 ? `, but display failed: ${failures[0]}${more}` : "");
    els.status.className = `text-sm font-medium ${nonOptimal || failures.length > 0 || old
      ? "text-amber-600 dark:text-amber-400"
      : "text-emerald-600 dark:text-emerald-400"}`;
  }

  // Let the age of the plan count on, unless the status line has something else to say.
  function refreshPlanStatus() {
    if (solvesRunning > 0 || statusHeld?.()) return;
    // Another message had taken its place.
    if (unsentError) showRunError(unsentError.message, () => unsentError !== null);
    else if (planStatus) showPlanStatus();
  }

  // Red, for as long as `isStanding()` is true.
  function showRunError(message, isStanding) {
    holdStatus(() => settingsNotSaved || isStanding());
    if (!els.status) return;
    els.status.textContent = `Error: ${message}`;
    els.status.className = "text-sm font-medium text-red-600 dark:text-red-400";
  }

  // Keep the message on the status line for as long as `isHeld()` is true; null lets go.
  function holdStatus(isHeld) {
    statusHeld = isHeld;
  }

  function planAgeMs() {
    return Math.max(0, serverNowMs() - planComputedAtMs);
  }

  // Red notice put in front of whatever the run reported: the plan on screen
  // was computed from the previously stored settings, not the edited form.
  function showSettingsNotSaved(message) {
    if (!els.status) return;
    holdStatus(() => settingsNotSaved);
    els.status.textContent =
      `Settings not saved: ${message}. ${els.status.textContent} (using the previously saved settings)`;
    els.status.className = "text-sm font-medium text-red-600 dark:text-red-400";
  }

  // Hydrate the UI from the server's cached plan (kept fresh by auto-calculate)
  // without triggering a solve. Returns { ageMs } when a plan was rendered, or
  // null when none is available (fresh server start, or the fetch failed) so
  // the caller can fall back to a full solve.
  async function hydrateFromCachedPlan() {
    let result;
    try {
      result = await deps.fetchLastPlan({ onEtag: (etag) => { planEtag = etag; } });
    } catch {
      return null;
    }
    if (!hasRows(result)) return null;

    // A render failure still returns { ageMs }: falling back to a solve would
    // only hit the same failure on an identical payload.
    setPlanStatus(result, "Plan loaded", renderPlanResult(result));
    showPlanStatus({ age: !planStatus.nonOptimal });
    return { ageMs: planAgeMs() };
  }

  // While the page is visible, look for a new plan every minute, and at once
  // when the page is shown again.
  function followServerPlans() {
    const check = () => { if (!document.hidden) void checkForNewPlan(); };
    setInterval(check, PLAN_CHECK_INTERVAL_MS);
    document.addEventListener("visibilitychange", check);
  }

  // Draw the server's plan if it is newer than the one on screen. This only
  // reads: whatever the answer is, it starts no solve and saves nothing.
  async function checkForNewPlan() {
    refreshPlanStatus();
    if (solvesRunning > 0 || isPlanTextSelected()) return;
    planCheck?.abort(); // no answer in a minute: ask again
    const check = new AbortController();
    planCheck = check;
    if (unsentError) void checkPlanSent(check.signal);
    let result;
    let etag = null;
    try {
      result = await deps.fetchLastPlan({
        etag: planEtag, onEtag: (value) => { etag = value; }, signal: check.signal,
      });
    } catch {
      return; // the same plan (304), none yet (404), no access, or no server
    }
    if (check.signal.aborted || isPlanTextSelected() || !hasRows(result)) return;
    planEtag = etag;
    if (!isNewPlan(result)) return;

    syncRebalanceFromPlan(result.summary?.rebalanceStatus, rebalanceSavesAtPlan);
    const failures = keepRowInPlace([els.table, els.evScheduleTable], () => renderPlanResult(result));
    setPlanStatus(result, "Plan loaded", failures);
    refreshPlanStatus();
  }

  // Let go of the error of a run that had to send its plan once a plan has
  // reached the inverter after it. No answer, or one that says nothing, keeps it.
  async function checkPlanSent(signal) {
    let status;
    try {
      status = await deps.fetchPlanStatus({ signal });
    } catch {
      return;
    }
    if (signal.aborted || !(status?.lastPlanAtMs > unsentError.atMs)) return;
    unsentError = null;
    refreshPlanStatus();
  }

  // Never an older plan over a newer one, unless the server's clock was set
  // back: by that clock the plan on screen then comes from the future, and it
  // would hold back every new plan until the clock has caught up with it.
  function isNewPlan({ computedAtMs, evPreview }) {
    // The server can send a plan just before its car preview is ready: that
    // preview then comes with the same `computedAtMs`.
    if (computedAtMs === planComputedAtMs) return (evPreview?.computedAtMs ?? null) !== planPreviewAtMs;
    const clockSetBack = planComputedAtMs - serverNowMs() > MAX_PLAN_AHEAD_MS;
    return computedAtMs > (clockSetBack ? -Infinity : planComputedAtMs);
  }

  // Drawing a plan replaces its text, and with it a selection somebody made to copy it.
  function isPlanTextSelected() {
    const selection = document.getSelection();
    if (selection.isCollapsed) return false;
    const range = selection.getRangeAt(0);
    return [...document.querySelectorAll("#panel-optimizer, #panel-ev")].some((panel) => range.intersectsNode(panel));
  }

  function onTableDisplayChange(event) {
    if (!renderScheduleTable()) {
      void onRun();
      return;
    }
    if (event?.currentTarget === els.tableKwh) {
      queuePersistSnapshot();
    }
  }

  function renderScheduleTable() {
    if (!lastTableRows.length) return false;
    deps.renderTable({
      rows: lastTableRows,
      cfg: getVizConfig(lastTableRows),
      targets: { table: els.table, tableUnit: els.tableUnit },
      showKwh: !!els.tableKwh?.checked,
      showDess: !!els.tableDess?.checked,
      rebalanceWindow: lastTableRebalanceWindow,
      evSettings: getEvSettings(),
    });
    return true;
  }

  function flowsAggregateMinutes() {
    return els.flows15m?.checked ? null : 60;
  }

  // Each chart draws inside `renderGuarded` (see renderPlanResult).
  function renderAllCharts(rows, cfg, rebalanceWindow, evSettings, evSocRows, renderGuarded) {
    lastFlowsRenderData = { rows, cfg, rebalanceWindow, evSettings };
    renderGuarded("energy flows chart", () => deps.drawFlowsBarStackSigned(
      els.flows, rows, cfg.stepSize_m, rebalanceWindow, evSettings, flowsAggregateMinutes(),
    ));
    renderGuarded("SoC chart", () => deps.drawSocChart(els.soc, rows, cfg.stepSize_m, evSettings, evSocRows));
    renderGuarded("prices chart", () => deps.drawPricesStepLines(els.prices, rows, cfg.stepSize_m));
    renderGuarded("load/PV chart", () => deps.drawLoadPvGrouped(els.loadpv, rows, cfg.stepSize_m));
  }

  function onFlowsAggregationChange() {
    if (!lastFlowsRenderData) return;
    const { rows, cfg, rebalanceWindow, evSettings } = lastFlowsRenderData;
    deps.drawFlowsBarStackSigned(
      els.flows, rows, cfg.stepSize_m, rebalanceWindow, evSettings, flowsAggregateMinutes(),
    );
  }

  // Mark settings keys as edited by the user in this tab.
  function markSettingsDirty(...keys) {
    for (const key of keys) {
      dirtyKeys.set(key, ++editGeneration);
      // The user's value now wins over a server value waiting to be shown.
      pendingRefill.delete(key);
    }
  }

  // The settings fields of a control: those read from it, or, for a pinned
  // quick-settings copy, the field it copies. `control` is an event target or
  // the focused element.
  function fieldsOfControl(control) {
    const fields = new Set(deps.settingsFieldsForElement(els, control));
    const mirrorOf = control.dataset?.optimizerQuickMirror;
    if (mirrorOf) fields.add(mirrorOf);
    return fields;
  }

  // Fields whose control the user is in right now. Refilling it would move the
  // caret or undo what is being typed.
  function fieldsBeingEdited() {
    /* v8 ignore next — environment guard: document is always defined in the browser/jsdom contexts this runs in */
    if (typeof document === "undefined") return new Set();
    const focused = document.activeElement;
    if (!focused || focused === document.body) return new Set();
    return fieldsOfControl(focused);
  }

  // The fields of `key` that the user edited and that `form`, the form as it
  // is now, still holds a change in.
  function changedFields(form, key) {
    return isBlock(form[key]) ? shown.changed({ [key]: form[key] }) : [key];
  }

  // Listen (capturing, so before any control's own handler queues a save)
  // for user edits anywhere under `root` and mark the settings keys read
  // from the edited control. Setting a control's value from code fires no
  // event, so hydrating the form (page load, VRM refresh) marks nothing.
  // When the user leaves a control, show a server value that was held back
  // while it had focus.
  function trackSettingsEdits(root = document) {
    const onEdit = (event) => {
      const fields = deps.settingsFieldsForElement(els, event.target);
      const emptied = fields.filter(shown.isEmptied);
      if (emptied.length > 0) {
        // No edit, and the end of one of this field that isn't saved yet.
        for (const field of emptied) {
          dirtyKeys.delete(field);
          editedFields.add(field);
        }
        return;
      }
      markSettingsDirty(...deps.settingsKeysForElement(els, event.target));
      for (const field of fields) {
        // Half a CV threshold can't be read: no value yet, and nothing to put back.
        if (!field.includes(".") || (field === "cvPhase.thresholds" && isCvThresholdHalfTyped(els))) continue;
        shown.edited([field]);
        editedFields.add(field);
      }
    };
    root.addEventListener("input", onEdit, true);
    root.addEventListener("change", onEdit, true);
    root.addEventListener("focusout", (event) => {
      const isWaiting = (field) => pendingRefill.has(field) || shown.isEmptied(field);
      const left = [...fieldsOfControl(event.target)].filter(isWaiting);
      if (left.length === 0) return;
      // Run once focus has moved on, so the next focused control is known.
      setTimeout(() => {
        for (const field of left.filter(isWaiting)) showAgain(field, deps.snapshotUI(els));
      }, 0);
    }, true);
  }

  /* v8 ignore next — unreachable: saveDirtySettings catches every error; kept so a future regression cannot wedge the save queue */
  const keepSaveChainAlive = () => null;

  // Queue a save of the edited keys behind any save still running. Resolves
  // to the error message when the save failed, else null (also when there was
  // nothing to save).
  function savePendingConfig() {
    savesToDo += 1;
    const run = saveChain.then(saveDirtySettings).then((settingsError) => {
      savesToDo -= 1;
      // On every tab: a refused field keeps the typed value, and the status line
      // is on the Optimizer tab only. Goes away with the save that carries
      // everything again.
      showSaveStatus(els.saveStatus, "settings", settingsError);
      settingsNotSaved = settingsError != null;
      return settingsError;
    });
    // saveDirtySettings never rejects; this keeps the chain alive even if it
    // ever did, so one broken save cannot block every later one.
    saveChain = run.catch(keepSaveChainAlive);
    return run;
  }

  // Save the edited keys as a partial patch: their current form values, and of
  // a block only the changed fields (see saveConfig). On success each key is clean again
  // unless it was edited while the request ran, and its controls are
  // rehydrated from the stored settings in the response so server-side
  // normalisation (rounding, clamps) shows. A key the server rejects stays
  // edited, so the next save sends it again; the rest of the patch is still
  // saved (see saveKeys). The same goes for a single refused field of a block
  // that is saved without it. Never rejects.
  async function saveDirtySettings() {
    try {
      return await sendDirtySettings();
    } catch (error) {
      console.error("Failed to persist settings", error);
      return error?.message ?? String(error);
    }
  }

  async function sendDirtySettings() {
    if (dirtyKeys.size === 0 && editedFields.size === 0) return null;
    // After an answer that got lost only the server knows what to put back in an emptied field.
    const lost = [...editedFields].filter(shown.isLost);
    if (lost.length > 0) shown.hear(await deps.fetchStoredSettings({ strict: true }), lost);

    const form = deps.snapshotUI(els);
    const generations = new Map(dirtyKeys);
    const keys = [];
    const fields = new Map(); // of each key, those to save
    for (const key of dirtyKeys.keys()) {
      fields.set(key, hasOwn(form, key) ? changedFields(form, key) : []);
      if (fields.get(key).length > 0) keys.push(key);
      // No form value (a cleared HA token: "keep the stored one"), or a block
      // whose fields were all set back: nothing to send.
      else dirtyKeys.delete(key);
    }
    showUnchangedAgain(form);
    if (keys.length === 0) {
      savedAroundRefused.clear();
      return null;
    }
    for (const key of keys) saveStarts.set(key, (saveStarts.get(key) ?? 0) + 1);

    shown.saving(keys.flatMap((key) => fields.get(key)));
    const { saved, failures, stored, refusedOver, refusedFields } = await saveKeys(keys, form, fields)
      .finally(() => shown.saving([]));

    for (const key of saved) {
      const sent = fields.get(key).filter((field) => !refusedFields.has(field));
      for (const field of sent) pendingRefill.delete(field);
      shown.remember(form, sent);
      const editedMeanwhile = dirtyKeys.get(key) !== generations.get(key);
      if (!editedMeanwhile && sent.length === fields.get(key).length) dirtyKeys.delete(key);
    }
    if (stored) rehydrateFromServer(stored, saved);
    // The refusal can be about a value from elsewhere that this form doesn't show yet.
    for (const [key, settings] of refusedOver) rehydrateFromServer(settings, [key]);
    for (const key of SAVED_WITHOUT_REFUSED_FIELD) {
      const mine = fields.get(key) ?? [];
      const refused = mine.filter((field) => refusedFields.has(field));
      if (refused.length > 0 && saved.includes(key)) savedAroundRefused.add(key);
      // Nothing refused any more, or another change that could not be saved.
      else if (mine.length === 0 || saved.includes(key) || (refused.length > 0 && refused.length < mine.length)) {
        savedAroundRefused.delete(key);
      }
    }
    if (failures.length === 0) return null;
    return [...new Set(failures.map((failure) => failure.message + whatIsInForce(failure, failures)))].join("; ");
  }

  // Said after a refusal when the other changes of that block are saved: the function goes on with
  // the stored value. The message has the unit when it names a range ("… between 2.5 and 3.65 V").
  function whatIsInForce(failure, failures) {
    const { message, refused = [] } = failure;
    const values = refused.map(shown.storedValue);
    if (values.length === 0 || values.includes(undefined) || !savedAroundRefused.has(blockOf(refused[0]))) return "";
    const unit = / between \S+ and \S+( \S+)$/.exec(message)?.[1] ?? "";
    const text = values.map((value) => [value].flat().join(", ") + unit).join(" and ");
    const [last] = failures.filter((other) => other.refused && blockOf(other.refused[0]) === blockOf(refused[0])).slice(-1);
    return `. The stored ${text} ${values.length > 1 ? "stay" : "stays"} in force`
      + (failure === last ? ", your other changes in this group are saved" : "");
  }

  // An edited field that the form reads as the value it showed before (0 typed
  // where the minimum is 5), or that was emptied, is not saved, so no answer
  // will correct it: show the stored value again. refillFields leaves a changed
  // field alone.
  function showUnchangedAgain(form) {
    for (const field of editedFields) showAgain(field, form);
    editedFields.clear();
  }

  // Fill `field` with a value that was held back, or else as it was. An emptied
  // number: with what the page last heard.
  function showAgain(field, form) {
    const heldBack = pendingRefill.get(field);
    refillFields(shown.isEmptied(field)
      ? shown.withStored(heldBack ?? form, [field])
      : heldBack ?? shown.withShown(form, field), [field]);
  }

  // POST `keys` as one patch. When the server rejects it (400), save what it
  // did not object to: the keys the error message names are set aside and
  // the rest is sent again; when it names none, each key is sent on its own.
  // So one invalid field (a cleared efficiency, or a min SoC typed above the
  // max) cannot hold back a safety switch such as "Write to Victron" saved
  // with it. Within some blocks the same goes for a single field, or for two in
  // the wrong order (see refusedFieldsIn). Network and server errors keep
  // everything for the next save.
  async function saveKeys(keys, form, fields) {
    const result = { saved: [], failures: [], stored: null, refusedOver: new Map(), refusedFields: new Set() };
    const changedOf = (key) => fields.get(key).filter((field) => !result.refusedFields.has(field));
    // These fields are stored, or may be.
    const planFor = (stored) => { planIsBehind ||= stored.some((field) => fieldsToPlan.has(field)); };
    const attempt = async (list) => {
      const patch = {};
      for (const key of list) patch[key] = form[key];
      const changed = list.flatMap(changedOf);
      try {
        const response = await (list.some((key) => isBlock(form[key])) ? deps.saveConfig(patch, changed) : deps.saveConfig(patch));
        result.saved.push(...list);
        for (const key of list) result.refusedOver.delete(key); // read before this save
        planFor(changed);
        shown.hear(form, changed);
        if (response?.settings && typeof response.settings === "object") {
          result.stored = response.settings;
          shown.hear(response.settings);
        }
      } catch (error) {
        const message = error?.message ?? String(error);
        if (error?.stored) shown.hear(error.stored);
        // A field that is stored as it is here can't be the wrong one.
        const suspects = changed.filter((field) => !error?.stored || !isSameField(form, error.stored, field));
        const refused = error?.status === 400 ? refusedFieldsIn(message, suspects) : [];
        if (refused.length > 0) {
          console.error("Failed to persist settings", error);
          result.failures.push({ message, refused });
          for (const field of refused) {
            result.refusedFields.add(field);
            if (error.stored) result.refusedOver.set(blockOf(field), error.stored);
          }
          const rest = list.filter((key) => changedOf(key).length > 0);
          if (rest.length > 0) await attempt(rest);
          return;
        }
        if (error?.status !== 400 || list.length === 1) {
          console.error("Failed to persist settings", error);
          result.failures.push({ keys: list, message });
          if (mayBeStored(error)) {
            planFor(changed);
            shown.forget(changed);
          } else if (error.stored) result.refusedOver.set(list[0], error.stored);
          return;
        }
        const named = list.filter((key) => messageNamesSetting(message, key));
        if (named.length > 0 && named.length < list.length) {
          console.error("Failed to persist settings", error);
          result.failures.push({ keys: named, message });
          if (error.stored) for (const key of named) result.refusedOver.set(key, error.stored);
          await attempt(list.filter((key) => !named.includes(key)));
        } else {
          for (const key of list) await attempt([key]);
        }
      }
    };
    await attempt(keys);
    return result;
  }

  // Refill the controls of `keys` from the server's `settings`.
  function rehydrateFromServer(settings, keys) {
    refillFields(settings, keys.filter((key) => hasOwn(settings, key)).flatMap(settingsFields));
  }

  // A field with an unsaved edit is skipped; a field whose control has focus
  // is skipped too, and its value is shown when the user leaves the control.
  function refillFields(settings, fields) {
    const editing = fieldsBeingEdited();
    const form = deps.snapshotUI(els);
    const unsaved = new Set([...dirtyKeys.keys()].flatMap((key) => changedFields(form, key)));
    const refill = [];
    for (const field of fields) {
      if (unsaved.has(field) || shown.isLost(field)) continue;
      if (editing.has(field)) {
        pendingRefill.set(field, settings);
        continue;
      }
      pendingRefill.delete(field);
      refill.push(field);
    }
    if (refill.length === 0) return;
    deps.hydrateSettingsKeys(els, settings, refill);
    deps.onSettingsRehydrated();
  }

  // Fill the form from settings the server sent unasked (e.g. the reply of
  // "Refresh from VRM"), leaving every control with an unsaved edit alone so
  // the user's pending change is neither lost nor overwritten on screen.
  function hydrateServerSettings(settings) {
    if (!settings || typeof settings !== "object") return;
    shown.hear(settings);
    rehydrateFromServer(settings, Object.keys(settings));
  }

  async function persistConfig() {
    const settingsError = await savePendingConfig();
    if (settingsError != null && els.status) {
      holdStatus(() => settingsNotSaved);
      els.status.textContent = `Settings error: ${settingsError}`;
      els.status.className = "text-sm font-medium text-red-600 dark:text-red-400";
    }
    // Saved without a run of its own, such as a change that had failed before and went along. The
    // last save in the queue sees to the plan: a run in it makes one anyway.
    if (planIsBehind && savesToDo === 0) debounceRun();
  }

  function queuePersistSnapshot() {
    persistConfigDebounced();
  }

  // The server switches rebalancing off by itself once a hold cycle completes
  // or gives up; a freshly solved plan reports that through its summary's
  // rebalanceStatus ("disabled" when off). Mirror it into the checkbox so this
  // tab stops showing a stale "on" (which also hides the rebalance notice).
  // The checkbox is left alone while the user's edit of it is unsaved, or when
  // a save of it started while the solve ran (the plan then predates that
  // save). A plan the server made by itself can predate the save too: there,
  // one drawn since that save must lie in between. The plan at page load is
  // never used: the settings were just read.
  function syncRebalanceFromPlan(rebalanceStatus, savesAtSolve) {
    const checkbox = els.rebalanceEnabled;
    if (!checkbox) return;
    if (!["disabled", "scheduled", "active"].includes(rebalanceStatus)) return;
    if (dirtyKeys.has("rebalanceEnabled")) return;
    if ((saveStarts.get("rebalanceEnabled") ?? 0) !== savesAtSolve) return;
    checkbox.checked = rebalanceStatus !== "disabled";
  }

  // The step is that of the plan: the field may hold a number being typed, or
  // one the plan was not made with.
  function getVizConfig(rows) {
    const step_m = (rows[1]?.timestampMs - rows[0]?.timestampMs) / 60_000;
    return {
      stepSize_m: step_m > 0 ? step_m : Number(textOf(els.step)),
      batteryCapacity_Wh: Number(textOf(els.cap)),
    };
  }

  function getEvSettings() {
    return els.evEnabled?.checked ? {
      // The deadline the server made the plan on screen for, never worked out
      // here: the form may hold an edit that plan does not know yet.
      departureTime: lastEvReadyBy,
      targetSoc_percent: effectiveTargetSoc(els.evTargetSocEntityValue?.dataset.haState, textOf(els.evTargetSoc)),
    } : null;
  }

  return {
    debounceRun,
    followServerPlans,
    holdStatus,
    hydrateFromCachedPlan,
    hydrateServerSettings,
    markSettingsDirty,
    onFlowsAggregationChange,
    onRun,
    onTableDisplayChange,
    persistConfig,
    persistConfigDebounced,
    queuePersistSnapshot,
    renderScheduleTable,
    solveAfterEdit,
    trackSettingsEdits,
  };
}

function hasRows(result) {
  return Array.isArray(result?.rows) && result.rows.length > 0;
}

function isNonOptimal(solverStatus) {
  return typeof solverStatus === "string" && solverStatus.toLowerCase() !== "optimal";
}

function formatPlanAge(ageMs) {
  /* age is Infinity when the cached plan carries no computedAtMs */
  if (!Number.isFinite(ageMs)) return "age unknown";
  const minutes = Math.round(ageMs / 60_000);
  if (minutes < 1) return "just now";
  return `${minutes} min ago`;
}
