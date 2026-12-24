import { fetchServerTimeZone, refreshVrmSettings } from "./src/api/api.js";
import { setDisplayTimeZone } from "./src/time-zone.js";
import { loadInitialConfig } from "./src/config-store.js";
import { initPredictionsTab } from "./src/predictions.js";
import { initEssTab, deactivateEssTab } from "./src/ess-tab.js";
import { initBatterySettings, deactivateBatterySettings } from "./src/battery-settings.js";
import {
  refreshEvSensorStates,
  wireEvSensorInputs,
} from "./src/ev-settings.js";
import { wireEvOverrideControls, refreshEvOverrideState } from "./src/ev-tab.js";
import { TAB_PILL_ACTIVE_CLS, TAB_PILL_INACTIVE_CLS } from "./src/tab-classes.js";
import { initOptimizerQuickSettings } from "./src/optimizer-quick-settings.js";
import { createOptimizerController } from "./src/optimizer-controller.js";
import {
  getElements,
  wireGlobalInputs,
  wireVrmSettingInput,
} from "./src/ui-binding.js";
import {
  hydrateUI,
  updateTerminalCustomUI,
} from "./src/state.js";
import { updateExportTariffUI } from "./src/export-tariff.js";
import { updateExtendedHorizonUI } from "./src/extended-horizon.js";
import { setupSettingsSubtabs } from "./src/settings-subtabs.js";

// ---------- Helpers ----------
function revealCards(panel) {
  const cards = panel.querySelectorAll('.card');
  cards.forEach((card, i) => {
    card.style.animationDelay = `${i * 50}ms`;
    card.classList.add('revealed');
  });
}

// ---------- DOM ----------
const els = getElements();
let optimizerQuickSettings = null;
const optimizer = createOptimizerController({
  els,
  services: {
    // Refilled source fields must show in their pinned quick-settings copies.
    onSettingsRehydrated: () => optimizerQuickSettings?.syncMirrors(),
  },
});

// How stale the server's cached plan may be before boot kicks off a fresh
// solve in the background (the cached plan still renders immediately).
const CACHED_PLAN_MAX_AGE_MS = 15 * 60_000;

// Predictions is lazy like ESS/Settings: its API fetches and the forecast run
// (load prediction + Open-Meteo) happen on first tab open, not on page load.
// Once-only — initPredictionsTab wires listeners; re-running would double-wire.
let predictionsTabStarted = false;
function ensurePredictionsTab() {
  if (predictionsTabStarted) return;
  predictionsTabStarted = true;
  void initPredictionsTab();
}

// ---------- Boot ----------
boot();

function setupTabSwitcher() {
  const ACTIVE_CLS = TAB_PILL_ACTIVE_CLS;
  const INACTIVE_CLS = TAB_PILL_INACTIVE_CLS;

  const tabs = [
    { tab: document.getElementById('tab-optimizer'),   panel: document.getElementById('panel-optimizer') },
    { tab: document.getElementById('tab-predictions'), panel: document.getElementById('panel-predictions'),
      onActivate: ensurePredictionsTab },
    { tab: document.getElementById('tab-ev'),          panel: document.getElementById('panel-ev'),
      onActivate: () => { void refreshEvOverrideState(els); } },
    // ESS tab is lazy: it does no HA traffic until first activated, and stops
    // polling on deactivation so the interval never leaks after a tab switch.
    { tab: document.getElementById('tab-ess'),         panel: document.getElementById('panel-ess'),
      onActivate: () => { void initEssTab(); }, onDeactivate: deactivateEssTab },
    // Settings tab polls battery-controller status (charge + balance) only while
    // visible; the poll is stopped on deactivation so the interval never leaks.
    { tab: document.getElementById('tab-settings'),    panel: document.getElementById('panel-settings'),
      onActivate: () => { initBatterySettings(); }, onDeactivate: deactivateBatterySettings },
  ].filter(t => t.tab && t.panel);

  let activeIndex = 0;
  let pendingSwitch = null;

  function activateTab(newIndex) {
    // Update tab button styles immediately
    tabs.forEach(({ tab }, i) => {
      tab.setAttribute('aria-selected', String(i === newIndex));
      tab.className = i === newIndex ? ACTIVE_CLS : INACTIVE_CLS;
    });

    if (newIndex === activeIndex) return;

    // Cancel any in-progress transition and snap to clean state
    if (pendingSwitch !== null) {
      clearTimeout(pendingSwitch);
      pendingSwitch = null;
      tabs.forEach(({ panel }, i) => {
        panel.classList.remove('panel-exit', 'panel-enter');
        panel.classList.toggle('panel-hidden', i !== activeIndex);
      });
    }

    const outgoing = tabs[activeIndex];
    const incoming = tabs[newIndex];

    outgoing.panel.classList.add('panel-exit');

    pendingSwitch = setTimeout(() => {
      pendingSwitch = null;
      outgoing.panel.classList.add('panel-hidden');
      outgoing.panel.classList.remove('panel-exit');

      // Pre-reveal cards so they don't double-fade during the panel crossfade
      incoming.panel.querySelectorAll('.card').forEach(card => {
        card.style.animationDelay = '';
        card.classList.add('revealed');
      });

      // Show incoming, start transparent
      incoming.panel.classList.remove('panel-hidden');
      incoming.panel.classList.add('panel-enter');

      // Force reflow, then remove panel-enter to trigger fade-in transition
      incoming.panel.getBoundingClientRect();
      incoming.panel.classList.remove('panel-enter');

      // Run per-tab lifecycle hooks once the panel is actually the active one
      // (activeIndex flips here, after the crossfade — keying off this avoids
      // starting/leaking polling on rapid switches).
      outgoing.onDeactivate?.();
      incoming.onActivate?.();

      activeIndex = newIndex;
    }, 200);
  }

  tabs.forEach(({ tab }, i) => tab.addEventListener('click', () => activateTab(i)));
  activateTab(0);
}

// Show times in the server's zone (what the plan is built in), not the
// browser's: a browser reporting UTC would otherwise shift every slot. On
// failure the browser's zone is kept.
async function loadDisplayTimeZone() {
  try {
    const { timeZone } = await fetchServerTimeZone();
    setDisplayTimeZone(timeZone);
  } catch (err) {
    console.warn("Could not load the server time zone; showing browser time.", err);
  }
}

async function boot() {
  const [{ config: initialConfig, source }] = await Promise.all([
    loadInitialConfig(),
    loadDisplayTimeZone(),
  ]);

  hydrateUI(els, initialConfig);
  optimizerQuickSettings = initOptimizerQuickSettings({
    selectionInput: els.optimizerQuickSettingsSelection,
    section: els.optimizerQuickSettingsSection,
    body: els.optimizerQuickSettingsBody,
    onSelectionChange: () => {
      // Pin buttons write the hidden selection input from code (no input
      // event), so mark the key edited here.
      optimizer.markSettingsDirty("optimizerQuickSettings");
      void optimizer.persistConfig();
    },
  });

  setupTabSwitcher();
  setupSettingsSubtabs();

  // Wire inputs with callbacks
  wireGlobalInputs(els, {
    onInput: ({ target }) => {
      optimizer.queuePersistSnapshot();
      optimizer.solveAfterEdit(target);
    },
    onSave: optimizer.queuePersistSnapshot,
    onRun: optimizer.onRun,
    onTableDisplayChange: optimizer.onTableDisplayChange,
    onFlowsAggregationChange: optimizer.onFlowsAggregationChange,
    updateTerminalCustomUI: () => updateTerminalCustomUI(els),
    updateExportTariffUI: () => updateExportTariffUI(els),
    updateExtendedHorizonUI: () => updateExtendedHorizonUI(els),
  });
  // The export-tariff status changes with time (at the switch instant).
  setInterval(() => updateExportTariffUI(els), 60_000);

  wireVrmSettingInput(els, {
    onRefresh: onRefreshVrmSettings,
  });

  wireEvSensorInputs(els, {
    persistConfig: optimizer.persistConfig,
    persistConfigDebounced: optimizer.persistConfigDebounced,
    debounceRun: optimizer.debounceRun,
  });

  // From here on, a user edit of a settings control marks its key for the
  // next save; hydrating from code (above, or a VRM refresh) marks nothing,
  // so the initial run doesn't POST the server's settings straight back.
  optimizer.trackSettingsEdits(document);

  if (els.status) {
    els.status.textContent =
      source === "api" ? "Loaded settings from API." : "No settings yet (use the VRM buttons).";
  }

  // Fire-and-forget: fetch HA sensor states so the EV Status card shows current values.
  // Not awaited — HA may be slow or unconfigured; the initial solve should not wait for it.
  void refreshEvSensorStates(els);
  // Re-read them while the page is open, so a charge limit changed in the car's
  // app reaches the Target SoC field without a reload.
  setInterval(() => { void refreshEvSensorStates(els); }, 60_000);

  // Wire the manual charging override (Auto/Charge/Stop) and seed its active state.
  wireEvOverrideControls(els);

  // Reveal the optimizer panel immediately — the charts have designed empty
  // states, so first paint no longer waits on a solve round-trip.
  const optimizerPanel = document.getElementById('panel-optimizer');
  if (optimizerPanel) revealCards(optimizerPanel);

  // Hydrate from the server's cached plan when one exists (auto-calculate
  // keeps it fresh) instead of paying for a boot-time solve. Solve only when
  // there is no cached plan (fresh server start); refresh a stale one in the
  // background — the UI is already populated either way.
  const cached = await optimizer.hydrateFromCachedPlan();
  optimizer.followServerPlans();
  if (!cached) {
    await optimizer.onRun();
  } else if (cached.ageMs > CACHED_PLAN_MAX_AGE_MS) {
    void optimizer.onRun();
  }
}

// ---------- Actions ----------
async function onRefreshVrmSettings() {
  try {
    optimizer.holdStatus(() => true);
    if (els.status) els.status.textContent = "Refreshing system settings from VRM…";
    const payload = await refreshVrmSettings();
    const saved = payload?.settings || {};
    // Fields with an unsaved edit keep it; the rest show the stored values.
    optimizer.hydrateServerSettings(saved);
    optimizerQuickSettings?.refresh();
    optimizer.holdStatus(null);
    if (els.status) els.status.textContent = "System settings saved from VRM.";
  } catch (err) {
    console.error(err);
    optimizer.holdStatus(() => true); // the age of the plan must not replace an error
    if (els.status) els.status.textContent = `VRM error: ${err.message}`;
  }
}
