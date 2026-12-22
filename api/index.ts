import app from './app.ts';
import { accessWarning } from './access-guard.ts';
import { startAutoCalculate, stopAutoCalculate } from './services/auto-calculate.ts';
import { startDessPriceRefresh, stopDessPriceRefresh } from './services/dess-price-refresh.ts';
import { reconcilePvCurtailmentAtBoot, startPvCurtailment, stopPvCurtailment } from './services/pv-curtailment.ts';
import { releaseShoreLimitOnShutdown, startShoreOptimizer, stopShoreOptimizer } from './services/shore-optimizer.ts';
import { startEvActuator, stopEvActuator } from './services/ev-actuator-service.ts';
import { startBatteryChargeController, stopBatteryChargeController } from './services/battery-charge-controller.ts';
import { startBalanceTuner, stopBalanceTuner } from './services/balance-tuner.ts';
import { startPredictionAutoSelect, stopPredictionAutoSelect } from './services/prediction-auto-select.ts';
import { startPlanAlarm, stopPlanAlarm } from './services/plan-alarm.ts';
import { shutdownVictronClient } from './services/mqtt-service.ts';
import { loadSettings } from './services/settings-store.ts';
import { resolveDataDir, sweepTempFiles } from './services/json-store.ts';
import { createShutdown } from './shutdown.ts';

const rawPort = Number.parseInt(process.env.PORT ?? '', 10);
const port = Number.isFinite(rawPort) ? rawPort : 3000;
const host = process.env.HOST ?? '0.0.0.0';

const shutdown = createShutdown({
  stopTimers: () => {
    stopAutoCalculate();
    stopDessPriceRefresh();
    stopShoreOptimizer();
    stopEvActuator();
    stopBatteryChargeController();
    stopBalanceTuner();
    stopPredictionAutoSelect();
    stopPlanAlarm();
  },
  restorePv: (restoreTimeoutMs) => stopPvCurtailment({ restoreTimeoutMs }),
  releaseShoreLimit: (timeoutMs) => releaseShoreLimitOnShutdown({ timeoutMs }),
  closeMqtt: (timeoutMs) => shutdownVictronClient({ timeoutMs }),
  exit: (code) => process.exit(code),
});
process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
process.on('SIGINT', () => { void shutdown('SIGINT'); });

const server = app.listen(port, host, () => {
  console.log(`Server listening on http://${host === '0.0.0.0' ? 'localhost' : host}:${port}`);
  console.log(`Node version: ${process.version}`);
  const warning = accessWarning();
  if (warning) console.warn(warning);

  // Temp files left by a write that a hard kill interrupted (non-blocking).
  void sweepTempFiles(resolveDataDir());

  // On its own, so that it also warns when the settings below cannot be read and
  // planning never starts. It reads the settings itself, at every check.
  startPlanAlarm();

  // Start timers (non-blocking)
  loadSettings()
    .then(settings => {
      startAutoCalculate(settings);
      startDessPriceRefresh(settings);
      startPvCurtailment(settings);
      // Undo a PV disable that an earlier process left behind (killed, crashed, power loss).
      reconcilePvCurtailmentAtBoot()
        .catch(err => console.error('[boot] PV curtailment reconcile failed:', (err as Error).message));
      startShoreOptimizer(settings);
      startEvActuator(settings);
      startBatteryChargeController(settings);
      startBalanceTuner(settings);
      // Only the boot path arms the catch-up run (see startPredictionAutoSelect).
      startPredictionAutoSelect(settings, { runCatchUp: true });
    })
    .catch(err => console.error('[boot] Failed to start timers:', err.message));
});

// Node closes idle keep-alive sockets after 5 s, while Home Assistant's shared
// aiohttp pool reuses them for longer. A POST (e.g. the price push to /data)
// that lands on a socket we just closed fails with "Server disconnected" and
// is not retried. Outlast the client so it always closes first.
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;
