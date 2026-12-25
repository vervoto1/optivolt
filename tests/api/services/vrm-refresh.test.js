import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { loadSettings, saveSettings, updateSettings } from '../../../api/services/settings-store.ts';
import { wireUpdateSettings } from '../helpers/settings-store-mock.js';
import { loadData, saveData, updateData } from '../../../api/services/data-store.ts';
import { wireUpdateData } from '../helpers/data-store-mock.js';
import * as mqttService from '../../../api/services/mqtt-service.ts';

// ---------------------------------------------------------------------------
// Hoisted mock factories for VRMClient methods
// ---------------------------------------------------------------------------
const { mockFetchForecasts, mockFetchPrices, mockFetchDessSettings } = vi.hoisted(() => ({
  mockFetchForecasts: vi.fn(),
  mockFetchPrices: vi.fn(),
  mockFetchDessSettings: vi.fn(),
}));

vi.mock('../../../lib/vrm-api.ts', () => ({
  VRMClient: class {
    constructor() {
      this.fetchForecasts = mockFetchForecasts;
      this.fetchPrices = mockFetchPrices;
      this.fetchDynamicEssSettings = mockFetchDessSettings;
    }
  },
}));

vi.mock('../../../api/services/settings-store.ts');
vi.mock('../../../api/services/data-store.ts');
vi.mock('../../../api/services/mqtt-service.ts');
vi.mock('../../../api/services/ha-price-service.ts', () => ({
  fetchPricesFromHA: vi.fn().mockResolvedValue(null),
}));
vi.mock('../../../api/services/load-prediction-service.ts', () => ({
  runForecast: vi.fn(),
}));
vi.mock('../../../api/services/pv-prediction-service.ts', () => ({
  runPvForecast: vi.fn(),
}));
vi.mock('../../../api/services/prediction-config-store.ts', () => ({
  loadPredictionConfig: vi.fn(),
}));
vi.mock('../../../api/services/price-forecast-service.ts', () => ({
  maybeRefreshPriceForecast: vi.fn(() => new Promise(() => {})), // never settles: the refresh must not wait on it
}));

vi.mock('../../../api/services/sensor-alarm.ts', async (importOriginal) => ({ ...await importOriginal(), updateSensorAlarm: vi.fn() }));

const { MissingSensorError, updateSensorAlarm } = await import('../../../api/services/sensor-alarm.ts');
const { maybeRefreshPriceForecast } = await import('../../../api/services/price-forecast-service.ts');
const { refreshSeriesFromVrmAndPersist, refreshSettingsFromVrmAndPersist } = await import(
  '../../../api/services/vrm-refresh.ts'
);

// ---------------------------------------------------------------------------
// Shared defaults
// ---------------------------------------------------------------------------
const baseSettings = {
  stepSize_m: 15,
  batteryCapacity_Wh: 10000,
  minSoc_percent: 20,
  maxSoc_percent: 100,
  maxChargePower_W: 5000,
  maxDischargePower_W: 5000,
  maxGridImport_W: 5000,
  maxGridExport_W: 5000,
  batteryCost_cent_per_kWh: 5,
  dataSources: { load: 'vrm', pv: 'vrm', prices: 'vrm', soc: 'mqtt' },
};

const baseData = {
  load: { start: '2024-01-01T00:00:00.000Z', step: 15, values: [100] },
  pv: { start: '2024-01-01T00:00:00.000Z', step: 15, values: [50] },
  importPrice: { start: '2024-01-01T00:00:00.000Z', step: 15, values: [10] },
  exportPrice: { start: '2024-01-01T00:00:00.000Z', step: 15, values: [5] },
  soc: { value: 60, timestamp: '2024-01-01T00:00:00.000Z' },
};

const forecasts = {
  timestamps: [new Date('2024-01-01T10:00:00.000Z').getTime()],
  step_minutes: 15,
  load_W: [500],
  pv_W: [200],
};

const prices = {
  timestamps: [new Date('2024-01-01T10:00:00.000Z').getTime()],
  step_minutes: 15,
  importPrice_cents_per_kwh: [12],
  exportPrice_cents_per_kwh: [6],
};

describe('refreshSeriesFromVrmAndPersist — MQTT SoC', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.VRM_INSTALLATION_ID = '123';
    process.env.VRM_TOKEN = 'tok';

    loadSettings.mockResolvedValue({ ...baseSettings });
    loadData.mockResolvedValue({ ...baseData });
    saveData.mockResolvedValue();
    saveSettings.mockResolvedValue();
    wireUpdateSettings({ loadSettings, saveSettings, updateSettings });
    wireUpdateData({ loadData, saveData, updateData });
    mockFetchForecasts.mockResolvedValue({ ...forecasts });
    mockFetchPrices.mockResolvedValue({ ...prices });
  });

  afterEach(() => {
    delete process.env.VRM_INSTALLATION_ID;
    delete process.env.VRM_TOKEN;
  });

  it('uses MQTT SoC when soc source is mqtt and reading succeeds', async () => {
    mqttService.readVictronSocPercent.mockResolvedValue(75);

    await refreshSeriesFromVrmAndPersist();

    const savedData = saveData.mock.calls[0][0];
    expect(savedData.soc.value).toBe(75);
    expect(savedData.soc.timestamp).toBeDefined();
  });

  it('falls back to existing SoC when MQTT read fails', async () => {
    mqttService.readVictronSocPercent.mockRejectedValue(new Error('MQTT timeout'));

    await refreshSeriesFromVrmAndPersist();

    const savedData = saveData.mock.calls[0][0];
    // Falls back to baseData.soc
    expect(savedData.soc).toEqual(baseData.soc);
  });

  it('does not call readVictronSocPercent when soc source is not mqtt', async () => {
    loadSettings.mockResolvedValue({
      ...baseSettings,
      dataSources: { load: 'vrm', pv: 'vrm', prices: 'vrm', soc: 'api' },
    });

    await refreshSeriesFromVrmAndPersist();

    expect(mqttService.readVictronSocPercent).not.toHaveBeenCalled();
  });

  it('preserves existing soc when soc source is api', async () => {
    loadSettings.mockResolvedValue({
      ...baseSettings,
      dataSources: { load: 'vrm', pv: 'vrm', prices: 'vrm', soc: 'api' },
    });

    await refreshSeriesFromVrmAndPersist();

    const savedData = saveData.mock.calls[0][0];
    expect(savedData.soc).toEqual(baseData.soc);
  });
});

describe('refreshSeriesFromVrmAndPersist — VRM data fetch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.VRM_INSTALLATION_ID = '123';
    process.env.VRM_TOKEN = 'tok';

    loadSettings.mockResolvedValue({ ...baseSettings });
    loadData.mockResolvedValue({ ...baseData });
    saveData.mockResolvedValue();
    saveSettings.mockResolvedValue();
    wireUpdateSettings({ loadSettings, saveSettings, updateSettings });
    wireUpdateData({ loadData, saveData, updateData });
    mqttService.readVictronSocPercent.mockResolvedValue(50);
  });

  afterEach(() => {
    delete process.env.VRM_INSTALLATION_ID;
    delete process.env.VRM_TOKEN;
  });

  it('persists VRM load data from forecasts', async () => {
    mockFetchForecasts.mockResolvedValue({ ...forecasts });
    mockFetchPrices.mockResolvedValue({ ...prices });

    await refreshSeriesFromVrmAndPersist();

    const savedData = saveData.mock.calls[0][0];
    expect(savedData.load.values).toEqual([500]);
    expect(savedData.load.start).toBe('2024-01-01T10:00:00.000Z');
  });

  it('persists VRM pv data from forecasts', async () => {
    mockFetchForecasts.mockResolvedValue({ ...forecasts });
    mockFetchPrices.mockResolvedValue({ ...prices });

    await refreshSeriesFromVrmAndPersist();

    const savedData = saveData.mock.calls[0][0];
    expect(savedData.pv.values).toEqual([200]);
  });

  it('persists VRM import/export price data', async () => {
    mockFetchForecasts.mockResolvedValue({ ...forecasts });
    mockFetchPrices.mockResolvedValue({ ...prices });

    await refreshSeriesFromVrmAndPersist();

    const savedData = saveData.mock.calls[0][0];
    expect(savedData.importPrice.values).toEqual([12]);
    expect(savedData.exportPrice.values).toEqual([6]);
  });

  it('keeps existing load/pv when forecast fetch fails', async () => {
    mockFetchForecasts.mockRejectedValue(new Error('VRM down'));
    mockFetchPrices.mockResolvedValue({ ...prices });

    await refreshSeriesFromVrmAndPersist();

    const savedData = saveData.mock.calls[0][0];
    // Falls back to baseData values
    expect(savedData.load).toEqual(baseData.load);
    expect(savedData.pv).toEqual(baseData.pv);
  });

  it('keeps existing prices when prices fetch fails', async () => {
    mockFetchForecasts.mockResolvedValue({ ...forecasts });
    mockFetchPrices.mockRejectedValue(new Error('prices unavailable'));

    await refreshSeriesFromVrmAndPersist();

    const savedData = saveData.mock.calls[0][0];
    expect(savedData.importPrice).toEqual(baseData.importPrice);
    expect(savedData.exportPrice).toEqual(baseData.exportPrice);
  });

  it('skips forecast fetch when both load and pv sources are not vrm', async () => {
    loadSettings.mockResolvedValue({
      ...baseSettings,
      dataSources: { load: 'api', pv: 'api', prices: 'vrm', soc: 'mqtt' },
    });
    mockFetchPrices.mockResolvedValue({ ...prices });

    await refreshSeriesFromVrmAndPersist();

    expect(mockFetchForecasts).not.toHaveBeenCalled();
  });

  it('skips price fetch when prices source is not vrm', async () => {
    loadSettings.mockResolvedValue({
      ...baseSettings,
      dataSources: { load: 'vrm', pv: 'vrm', prices: 'api', soc: 'mqtt' },
    });
    mockFetchForecasts.mockResolvedValue({ ...forecasts });

    await refreshSeriesFromVrmAndPersist();

    expect(mockFetchPrices).not.toHaveBeenCalled();
  });

  it('updates stepSize_m in settings from forecast step_minutes', async () => {
    mockFetchForecasts.mockResolvedValue({ ...forecasts, step_minutes: 30 });
    mockFetchPrices.mockResolvedValue({ ...prices });

    await refreshSeriesFromVrmAndPersist();

    expect(saveSettings).toHaveBeenCalledWith(
      expect.objectContaining({ stepSize_m: 30 }),
    );
  });

  it('patches stepSize_m onto the settings at write time and skips the write when it is unchanged', async () => {
    // The refresh loaded its settings before the multi-second VRM fetches; a
    // POST /settings that landed meanwhile must survive, so only stepSize_m is
    // overlaid on a fresh load — and nothing is written when it already matches.
    mockFetchForecasts.mockResolvedValue({ ...forecasts, step_minutes: 30 });
    mockFetchPrices.mockResolvedValue({ ...prices });
    loadSettings
      .mockResolvedValueOnce({ ...baseSettings })
      .mockResolvedValueOnce({ ...baseSettings, rebalanceEnabled: true });

    await refreshSeriesFromVrmAndPersist();

    expect(updateSettings).toHaveBeenCalledOnce();
    expect(saveSettings).toHaveBeenCalledWith(expect.objectContaining({ stepSize_m: 30, rebalanceEnabled: true }));

    vi.clearAllMocks();
    wireUpdateSettings({ loadSettings, saveSettings, updateSettings });
    wireUpdateData({ loadData, saveData, updateData });
    loadSettings.mockResolvedValue({ ...baseSettings });
    mockFetchForecasts.mockResolvedValue({ ...forecasts, step_minutes: baseSettings.stepSize_m });
    mockFetchPrices.mockResolvedValue({ ...prices });
    await refreshSeriesFromVrmAndPersist();
    expect(saveSettings).not.toHaveBeenCalled();
  });

  it('throws when VRM_INSTALLATION_ID is not set', async () => {
    delete process.env.VRM_INSTALLATION_ID;
    await expect(refreshSeriesFromVrmAndPersist()).rejects.toThrow('VRM Site ID not configured');
  });

  it('throws when VRM_TOKEN is not set', async () => {
    delete process.env.VRM_TOKEN;
    await expect(refreshSeriesFromVrmAndPersist()).rejects.toThrow('VRM API token not configured');
  });
});

describe('refreshSeriesFromVrmAndPersist — HA prices and EV load', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.VRM_INSTALLATION_ID = '123';
    process.env.VRM_TOKEN = 'tok';

    loadSettings.mockResolvedValue({
      ...baseSettings,
      dataSources: { load: 'vrm', pv: 'vrm', prices: 'ha', soc: 'mqtt' },
    });
    loadData.mockResolvedValue({ ...baseData });
    saveData.mockResolvedValue();
    saveSettings.mockResolvedValue();
    wireUpdateSettings({ loadSettings, saveSettings, updateSettings });
    wireUpdateData({ loadData, saveData, updateData });
    mqttService.readVictronSocPercent.mockResolvedValue(50);
    mockFetchForecasts.mockResolvedValue({ ...forecasts });
    mockFetchPrices.mockResolvedValue({ ...prices });
  });

  afterEach(() => {
    delete process.env.VRM_INSTALLATION_ID;
    delete process.env.VRM_TOKEN;
  });

  it('uses HA prices when dataSources.prices is ha', async () => {
    const { fetchPricesFromHA } = await import('../../../api/services/ha-price-service.ts');
    fetchPricesFromHA.mockResolvedValueOnce({
      importPrice: { start: '2024-01-01T10:00:00.000Z', step: 15, values: [20] },
      exportPrice: { start: '2024-01-01T10:00:00.000Z', step: 15, values: [10] },
    });

    await refreshSeriesFromVrmAndPersist();

    const savedData = saveData.mock.calls[0][0];
    expect(savedData.importPrice.values).toEqual([20]);
    expect(savedData.exportPrice.values).toEqual([10]);
  });

  it('falls back to VRM prices when HA price fetch throws', async () => {
    const { fetchPricesFromHA } = await import('../../../api/services/ha-price-service.ts');
    fetchPricesFromHA.mockRejectedValueOnce(new Error('HA unavailable'));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await refreshSeriesFromVrmAndPersist();

    // Falls back to baseData prices (VRM fetch also skipped because prices='ha', so baseData)
    const savedData = saveData.mock.calls[0][0];
    expect(savedData.importPrice).toEqual(baseData.importPrice);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('[vrm-refresh]'),
      expect.stringContaining('HA unavailable'),
    );
    warnSpy.mockRestore();
  });
});

describe('refreshSeriesFromVrmAndPersist — HA market price', () => {
  const haDataSources = { load: 'vrm', pv: 'vrm', prices: 'ha', soc: 'mqtt' };
  const storedMarket = { start: '2024-01-01T00:00:00.000Z', step: 15, values: [3] };
  const haImport = { start: '2024-01-01T10:00:00.000Z', step: 15, values: [20] };
  const haExport = { start: '2024-01-01T10:00:00.000Z', step: 15, values: [20] };
  const haMarket = { start: '2024-01-01T10:00:00.000Z', step: 15, values: [7] };
  let fetchPricesFromHA;

  const useSettings = (haPriceConfig, dataSources = haDataSources) => {
    loadSettings.mockResolvedValue({ ...baseSettings, dataSources, haPriceConfig });
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    process.env.VRM_INSTALLATION_ID = '123';
    process.env.VRM_TOKEN = 'tok';

    loadData.mockResolvedValue({ ...baseData, marketPrice: storedMarket });
    saveData.mockResolvedValue();
    saveSettings.mockResolvedValue();
    wireUpdateSettings({ loadSettings, saveSettings, updateSettings });
    wireUpdateData({ loadData, saveData, updateData });
    mqttService.readVictronSocPercent.mockResolvedValue(50);
    mockFetchForecasts.mockResolvedValue({ ...forecasts });
    mockFetchPrices.mockResolvedValue({ ...prices });
    ({ fetchPricesFromHA } = await import('../../../api/services/ha-price-service.ts'));
  });

  afterEach(() => {
    delete process.env.VRM_INSTALLATION_ID;
    delete process.env.VRM_TOKEN;
  });

  it('persists the market price returned by the HA fetch', async () => {
    useSettings({ sensor: 'sensor.import', exportSensor: 'sensor.market' });
    fetchPricesFromHA.mockResolvedValueOnce({ importPrice: haImport, exportPrice: haExport, marketPrice: haMarket });

    await refreshSeriesFromVrmAndPersist();

    const savedData = saveData.mock.calls[0][0];
    expect(savedData.marketPrice).toEqual(haMarket);
    expect(savedData.importPrice).toEqual(haImport);
  });

  it('keeps the stored market price when the market fetch failed', async () => {
    useSettings({ sensor: 'sensor.import', exportSensor: 'sensor.market' });
    fetchPricesFromHA.mockResolvedValueOnce({ importPrice: haImport, exportPrice: haExport });

    await refreshSeriesFromVrmAndPersist();

    const savedData = saveData.mock.calls[0][0];
    expect(savedData.marketPrice).toEqual(storedMarket);
    expect(savedData.importPrice).toEqual(haImport);
  });

  it('keeps the stored market price when the whole HA fetch returned nothing', async () => {
    useSettings({ sensor: 'sensor.import', exportSensor: 'sensor.market' });
    fetchPricesFromHA.mockResolvedValueOnce(null);

    await refreshSeriesFromVrmAndPersist();

    expect(saveData.mock.calls[0][0].marketPrice).toEqual(storedMarket);
  });

  it.each([
    ['empty', { sensor: 'sensor.import', exportSensor: '' }],
    ['whitespace', { sensor: 'sensor.import', exportSensor: '   ' }],
    ['missing', { sensor: 'sensor.import' }],
    ['missing haPriceConfig', undefined],
  ])('removes a stored market price when exportSensor is %s', async (_label, haPriceConfig) => {
    useSettings(haPriceConfig);
    fetchPricesFromHA.mockResolvedValueOnce({ importPrice: haImport, exportPrice: haExport });

    await refreshSeriesFromVrmAndPersist();

    const savedData = saveData.mock.calls[0][0];
    expect(savedData).not.toHaveProperty('marketPrice');
    expect(savedData.importPrice).toEqual(haImport);
  });

  it('removes a stored market price without a sensor even when the HA fetch failed', async () => {
    useSettings({ sensor: 'sensor.import', exportSensor: '' });
    fetchPricesFromHA.mockResolvedValueOnce(null);

    await refreshSeriesFromVrmAndPersist();

    expect(saveData.mock.calls[0][0]).not.toHaveProperty('marketPrice');
  });

  it('leaves a POST /data market price alone with API prices', async () => {
    useSettings({ sensor: '', exportSensor: '' }, { ...haDataSources, prices: 'api' });

    await refreshSeriesFromVrmAndPersist();

    expect(fetchPricesFromHA).not.toHaveBeenCalled();
    expect(saveData.mock.calls[0][0].marketPrice).toEqual(storedMarket);
  });

  it('removes a market price left from an earlier source once prices come from VRM', async () => {
    // Even with the old HA market sensor still configured: VRM prices cannot refresh it.
    useSettings({ sensor: 'sensor.import', exportSensor: 'sensor.market' }, { ...haDataSources, prices: 'vrm' });

    await refreshSeriesFromVrmAndPersist();

    expect(fetchPricesFromHA).not.toHaveBeenCalled();
    expect(saveData.mock.calls[0][0]).not.toHaveProperty('marketPrice');
  });
});

describe('refreshSeriesFromVrmAndPersist — SoC null result and HA prices null', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.VRM_INSTALLATION_ID = '123';
    process.env.VRM_TOKEN = 'tok';

    loadSettings.mockResolvedValue({ ...baseSettings });
    loadData.mockResolvedValue({ ...baseData });
    saveData.mockResolvedValue();
    saveSettings.mockResolvedValue();
    wireUpdateSettings({ loadSettings, saveSettings, updateSettings });
    wireUpdateData({ loadData, saveData, updateData });
    mockFetchForecasts.mockResolvedValue({ ...forecasts });
    mockFetchPrices.mockResolvedValue({ ...prices });
  });

  afterEach(() => {
    delete process.env.VRM_INSTALLATION_ID;
    delete process.env.VRM_TOKEN;
  });

  it('keeps existing soc when MQTT returns null socPercent (fulfilled with null)', async () => {
    // Line 19: shouldFetchSoc=true but socPercent=null → uses baseData.soc
    mqttService.readVictronSocPercent.mockResolvedValue(null);

    await refreshSeriesFromVrmAndPersist();

    const savedData = saveData.mock.calls[0][0];
    expect(savedData.soc).toEqual(baseData.soc);
  });

  it('keeps existing prices when HA prices fetch returns null', async () => {
    // Line 146: haPrices is null — importPrice/exportPrice not updated
    loadSettings.mockResolvedValue({
      ...baseSettings,
      dataSources: { load: 'vrm', pv: 'vrm', prices: 'ha', soc: 'mqtt' },
    });
    mqttService.readVictronSocPercent.mockResolvedValue(50);

    const { fetchPricesFromHA } = await import('../../../api/services/ha-price-service.ts');
    fetchPricesFromHA.mockResolvedValueOnce(null);

    await refreshSeriesFromVrmAndPersist();

    const savedData = saveData.mock.calls[0][0];
    // importPrice/exportPrice should fall back to baseData since HA returned null
    expect(savedData.importPrice).toEqual(baseData.importPrice);
    expect(savedData.exportPrice).toEqual(baseData.exportPrice);
  });
});

describe('refreshSettingsFromVrmAndPersist', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.VRM_INSTALLATION_ID = '123';
    process.env.VRM_TOKEN = 'tok';

    loadSettings.mockResolvedValue({ ...baseSettings });
    saveSettings.mockResolvedValue();
    wireUpdateSettings({ loadSettings, saveSettings, updateSettings });
    wireUpdateData({ loadData, saveData, updateData });
    mqttService.readVictronSocLimits.mockResolvedValue({
      minSoc_percent: 15,
      maxSoc_percent: 95,
    });
    mockFetchDessSettings.mockResolvedValue({
      batteryCapacity_Wh: 12000,
      dischargePower_W: 6000,
      chargePower_W: 5000,
      maxPowerFromGrid_W: 8000,
      maxPowerToGrid_W: 7000,
      batteryCosts_cents_per_kWh: 4,
    });
  });

  afterEach(() => {
    delete process.env.VRM_INSTALLATION_ID;
    delete process.env.VRM_TOKEN;
  });

  it('persists VRM settings values into settings store', async () => {
    await refreshSettingsFromVrmAndPersist();

    expect(saveSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        batteryCapacity_Wh: 12000,
        maxDischargePower_W: 6000,
        maxChargePower_W: 5000,
        maxGridImport_W: 8000,
        maxGridExport_W: 7000,
        batteryCost_cent_per_kWh: 4,
      }),
    );
  });

  it('uses MQTT SoC limits when available', async () => {
    await refreshSettingsFromVrmAndPersist();

    expect(saveSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        minSoc_percent: 15,
        maxSoc_percent: 95,
      }),
    );
  });

  it('keeps existing SoC limits when MQTT read fails', async () => {
    mqttService.readVictronSocLimits.mockRejectedValue(new Error('MQTT error'));

    await refreshSettingsFromVrmAndPersist();

    // Falls back to baseSettings values
    expect(saveSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        minSoc_percent: baseSettings.minSoc_percent,
        maxSoc_percent: baseSettings.maxSoc_percent,
      }),
    );
  });
});

describe('refreshSeriesFromVrmAndPersist — API data sources', () => {
  let runForecast, runPvForecast, loadPredictionConfig;

  beforeEach(async () => {
    vi.clearAllMocks();
    process.env.VRM_INSTALLATION_ID = '123';
    process.env.VRM_TOKEN = 'tok';

    ({ runForecast } = await import('../../../api/services/load-prediction-service.ts'));
    ({ runPvForecast } = await import('../../../api/services/pv-prediction-service.ts'));
    ({ loadPredictionConfig } = await import('../../../api/services/prediction-config-store.ts'));

    loadData.mockResolvedValue({ ...baseData });
    saveData.mockResolvedValue();
    saveSettings.mockResolvedValue();
    wireUpdateSettings({ loadSettings, saveSettings, updateSettings });
    wireUpdateData({ loadData, saveData, updateData });
    mqttService.readVictronSocPercent.mockResolvedValue(50);
    mockFetchForecasts.mockResolvedValue({ ...forecasts });
    mockFetchPrices.mockResolvedValue({ ...prices });

    loadPredictionConfig.mockResolvedValue({ pvConfig: { latitude: 50.85, longitude: 4.35 } });
  });

  afterEach(() => {
    delete process.env.VRM_INSTALLATION_ID;
    delete process.env.VRM_TOKEN;
  });

  it('calls runForecast and saves result to data.load when dataSources.load is api', async () => {
    loadSettings.mockResolvedValue({
      ...baseSettings,
      dataSources: { load: 'api', pv: 'vrm', prices: 'vrm', soc: 'mqtt' },
      haUrl: 'http://ha.local',
      haToken: 'token123',
    });

    const apiForecast = { start: '2024-01-02T00:00:00.000Z', step: 15, values: [300, 400] };
    runForecast.mockResolvedValue({ forecast: apiForecast });

    await refreshSeriesFromVrmAndPersist();

    expect(runForecast).toHaveBeenCalledTimes(1);
    const savedData = saveData.mock.calls[0][0];
    expect(savedData.load).toEqual(apiForecast);
  });

  it('calls runPvForecast and saves result to data.pv when dataSources.pv is api', async () => {
    loadSettings.mockResolvedValue({
      ...baseSettings,
      dataSources: { load: 'vrm', pv: 'api', prices: 'vrm', soc: 'mqtt' },
      haUrl: 'http://ha.local',
      haToken: 'token123',
    });

    const apiForecast = { start: '2024-01-02T00:00:00.000Z', step: 15, values: [150, 200] };
    runPvForecast.mockResolvedValue({ forecast: apiForecast });

    await refreshSeriesFromVrmAndPersist();

    expect(runPvForecast).toHaveBeenCalledTimes(1);
    const savedData = saveData.mock.calls[0][0];
    expect(savedData.pv).toEqual(apiForecast);
  });

  it('retries and keeps existing data.load when runForecast keeps failing', async () => {
    loadSettings.mockResolvedValue({
      ...baseSettings,
      dataSources: { load: 'api', pv: 'vrm', prices: 'vrm', soc: 'mqtt' },
      haUrl: 'http://ha.local',
      haToken: 'token123',
    });

    runForecast.mockRejectedValue(new Error('HA connection refused'));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await refreshSeriesFromVrmAndPersist();

    // Should have retried 3 times before giving up
    expect(runForecast).toHaveBeenCalledTimes(3);

    const savedData = saveData.mock.calls[0][0];
    expect(savedData.load).toEqual(baseData.load);

    // Final failure surfaces via console.error with a clear "stale data" signal
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('Load forecast failed after retries'),
      expect.stringContaining('HA connection refused'),
    );
    warnSpy.mockRestore();
    errorSpy.mockRestore();
  }, 15_000);

  it.each([
    ['missing', {}],
    ['blank (null)', { pvConfig: { latitude: null, longitude: 4.35 } }],
    ['the 0,0 sentinel', { pvConfig: { latitude: 0, longitude: 0 } }],
  ])('skips the PV forecast and keeps data.pv when the coordinates are %s', async (_label, predConfig) => {
    loadSettings.mockResolvedValue({
      ...baseSettings,
      dataSources: { load: 'vrm', pv: 'api', prices: 'vrm', soc: 'mqtt' },
    });
    loadPredictionConfig.mockResolvedValue(predConfig);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await refreshSeriesFromVrmAndPersist();

    expect(runPvForecast).not.toHaveBeenCalled();
    expect(saveData.mock.calls[0][0].pv).toEqual(baseData.pv);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('PV forecast skipped'));
    errorSpy.mockRestore();
  });

  it('keeps data.load when a sensor has no data, asks once, and says which one without waiting for it', async () => {
    const settings = { ...baseSettings, dataSources: { load: 'api', pv: 'api', prices: 'vrm', soc: 'mqtt' }, haUrl: 'http://ha.local', haToken: 'token123' };
    loadSettings.mockResolvedValue(settings);
    const error = new MissingSensorError('load', [{ id: 'sensor.solar', name: 'Solar', sinceMs: null, isMissing: true }]);
    runForecast.mockRejectedValue(error);
    const pv = { forecast: { start: '2024-01-02T00:00:00.000Z', step: 15, values: [150, 200] } };
    runPvForecast.mockResolvedValue(pv);
    updateSensorAlarm.mockReturnValueOnce(new Promise(() => {}));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await refreshSeriesFromVrmAndPersist();

    expect(runForecast).toHaveBeenCalledTimes(1);
    expect(saveData.mock.calls[0][0].load).toEqual(baseData.load);
    expect(saveData.mock.calls[0][0].pv).toEqual(pv.forecast);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('keeping stale data'), expect.stringContaining('Solar (sensor.solar)'));
    expect(updateSensorAlarm.mock.calls).toEqual([[settings, { status: 'rejected', reason: error }, { status: 'fulfilled', value: pv }]]);
    errorSpy.mockRestore();
  });

  it('ends the message about a sensor when neither series is made here any more', async () => {
    loadSettings.mockResolvedValue({ ...baseSettings });
    await refreshSeriesFromVrmAndPersist();
    expect(updateSensorAlarm.mock.calls).toEqual([[{ ...baseSettings }]]);
  });

  it('retries and keeps existing data.pv when runPvForecast keeps failing', async () => {
    loadSettings.mockResolvedValue({
      ...baseSettings,
      dataSources: { load: 'vrm', pv: 'api', prices: 'vrm', soc: 'mqtt' },
      haUrl: 'http://ha.local',
      haToken: 'token123',
    });

    runPvForecast.mockRejectedValue(new Error('Open-Meteo 502'));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await refreshSeriesFromVrmAndPersist();

    expect(runPvForecast).toHaveBeenCalledTimes(3);

    const savedData = saveData.mock.calls[0][0];
    expect(savedData.pv).toEqual(baseData.pv);

    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('PV forecast failed after retries'),
      expect.stringContaining('Open-Meteo 502'),
    );
    warnSpy.mockRestore();
    errorSpy.mockRestore();
  }, 15_000);

  // The data store rejects a non-finite value on write, which would fail the
  // whole refresh: such a forecast is treated like a failed one.
  it.each([
    ['load', 'Load', { load: 'api', pv: 'vrm' }],
    ['pv', 'PV', { load: 'vrm', pv: 'api' }],
  ])('keeps the stored %s series when its forecast has a non-finite value, and still refreshes prices', async (key, label, sources) => {
    loadSettings.mockResolvedValue({
      ...baseSettings,
      dataSources: { ...sources, prices: 'vrm', soc: 'mqtt' },
      haUrl: 'http://ha.local',
      haToken: 'token123',
    });
    const bad = { forecast: { start: '2024-01-02T00:00:00.000Z', step: 15, values: [300, null, 400] } };
    (key === 'load' ? runForecast : runPvForecast).mockResolvedValue(bad);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await refreshSeriesFromVrmAndPersist();

    const savedData = saveData.mock.calls[0][0];
    expect(savedData[key]).toEqual(baseData[key]);
    expect(savedData.importPrice.values).toEqual([12]);
    expect(errorSpy).toHaveBeenCalledWith(`[vrm-refresh] ${label} forecast has a non-finite value at slot 1 — keeping stale data`);
    errorSpy.mockRestore();
  });

  it('does not call runForecast or runPvForecast when neither source is api', async () => {
    loadSettings.mockResolvedValue({
      ...baseSettings,
      dataSources: { load: 'vrm', pv: 'vrm', prices: 'vrm', soc: 'mqtt' },
    });

    await refreshSeriesFromVrmAndPersist();

    expect(runForecast).not.toHaveBeenCalled();
    expect(runPvForecast).not.toHaveBeenCalled();
  });
});

describe('refreshSeriesFromVrmAndPersist — API data sources failure paths', () => {
  let runForecast, runPvForecast, loadPredictionConfig;

  beforeEach(async () => {
    vi.clearAllMocks();
    process.env.VRM_INSTALLATION_ID = '123';
    process.env.VRM_TOKEN = 'tok';

    ({ runForecast } = await import('../../../api/services/load-prediction-service.ts'));
    ({ runPvForecast } = await import('../../../api/services/pv-prediction-service.ts'));
    ({ loadPredictionConfig } = await import('../../../api/services/prediction-config-store.ts'));

    loadData.mockResolvedValue({ ...baseData });
    saveData.mockResolvedValue();
    saveSettings.mockResolvedValue();
    wireUpdateSettings({ loadSettings, saveSettings, updateSettings });
    wireUpdateData({ loadData, saveData, updateData });
    mqttService.readVictronSocPercent.mockResolvedValue(50);
    mockFetchForecasts.mockResolvedValue({ ...forecasts });
    mockFetchPrices.mockResolvedValue({ ...prices });
  });

  afterEach(() => {
    delete process.env.VRM_INSTALLATION_ID;
    delete process.env.VRM_TOKEN;
  });

  it('keeps base data when loadPredictionConfig throws (line 134-135)', async () => {
    loadSettings.mockResolvedValue({
      ...baseSettings,
      dataSources: { load: 'api', pv: 'vrm', prices: 'vrm', soc: 'mqtt' },
      haUrl: 'http://ha.local',
      haToken: 'token123',
    });

    loadPredictionConfig.mockRejectedValue(new Error('config store locked'));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await refreshSeriesFromVrmAndPersist();

    // Should fall back to baseData.load since we never called runForecast
    const savedData = saveData.mock.calls[0][0];
    expect(savedData.load).toEqual(baseData.load);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('[vrm-refresh]'),
      'config store locked',
    );
    warnSpy.mockRestore();
  });

  it('keeps base data when loadPredictionConfig returns null (line 138)', async () => {
    loadSettings.mockResolvedValue({
      ...baseSettings,
      dataSources: { load: 'api', pv: 'vrm', prices: 'vrm', soc: 'mqtt' },
      haUrl: 'http://ha.local',
      haToken: 'token123',
    });

    loadPredictionConfig.mockResolvedValue(null);

    await refreshSeriesFromVrmAndPersist();

    const savedData = saveData.mock.calls[0][0];
    expect(savedData.load).toEqual(baseData.load);
    expect(runForecast).not.toHaveBeenCalled();
  });

  it('keeps base data when load forecast succeeds but has no values array (line 147-148)', async () => {
    loadSettings.mockResolvedValue({
      ...baseSettings,
      dataSources: { load: 'api', pv: 'vrm', prices: 'vrm', soc: 'mqtt' },
      haUrl: 'http://ha.local',
      haToken: 'token123',
    });

    // resolve with a result that has no forecast.values (fulfilled but incomplete)
    runForecast.mockResolvedValue({ forecast: { start: 'x', step: 15 } });

    await refreshSeriesFromVrmAndPersist();

    const savedData = saveData.mock.calls[0][0];
    // forecast.values is missing, so should keep base data
    expect(savedData.load).toEqual(baseData.load);
  });

  it('keeps base data when pv forecast resolves with no values (line 155-156)', async () => {
    loadSettings.mockResolvedValue({
      ...baseSettings,
      dataSources: { load: 'vrm', pv: 'api', prices: 'vrm', soc: 'mqtt' },
      haUrl: 'http://ha.local',
      haToken: 'token123',
    });

    runPvForecast.mockResolvedValue({ forecast: { start: 'x', step: 15 } });

    await refreshSeriesFromVrmAndPersist();

    const savedData = saveData.mock.calls[0][0];
    expect(savedData.pv).toEqual(baseData.pv);
  });
});

describe('refreshSeriesFromVrmAndPersist — empty timestamps', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.VRM_INSTALLATION_ID = '123';
    process.env.VRM_TOKEN = 'tok';
    loadSettings.mockResolvedValue({ ...baseSettings });
    loadData.mockResolvedValue({ ...baseData });
    saveData.mockResolvedValue();
    saveSettings.mockResolvedValue();
    wireUpdateSettings({ loadSettings, saveSettings, updateSettings });
    wireUpdateData({ loadData, saveData, updateData });
    mockFetchPrices.mockResolvedValue({ ...prices });
  });

  it('throws when VRM returns empty timestamps for forecasts', async () => {
    mockFetchForecasts.mockResolvedValue({
      timestamps: [],
      step_minutes: 15,
      load_W: [],
      pv_W: [],
    });

    await expect(refreshSeriesFromVrmAndPersist()).rejects.toThrow('VRM returned no timestamps');
  });
});

describe('refreshSeriesFromVrmAndPersist — patches data.json at write time', () => {
  let runForecast, loadPredictionConfig, fetchPricesFromHA;

  beforeEach(async () => {
    vi.clearAllMocks();
    process.env.VRM_INSTALLATION_ID = '123';
    process.env.VRM_TOKEN = 'tok';
    ({ runForecast } = await import('../../../api/services/load-prediction-service.ts'));
    ({ loadPredictionConfig } = await import('../../../api/services/prediction-config-store.ts'));
    ({ fetchPricesFromHA } = await import('../../../api/services/ha-price-service.ts'));
    saveSettings.mockResolvedValue();
    wireUpdateSettings({ loadSettings, saveSettings, updateSettings });
    wireUpdateData({ loadData, saveData, updateData });
    loadPredictionConfig.mockResolvedValue({ sensors: [] });
    fetchPricesFromHA.mockResolvedValue(null);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.VRM_INSTALLATION_ID;
    delete process.env.VRM_TOKEN;
  });

  it('keeps a prediction adjustment and an evLoad written while the forecast was running', async () => {
    loadSettings.mockResolvedValue({
      ...baseSettings,
      dataSources: { load: 'api', pv: 'vrm', prices: 'vrm', soc: 'api' },
    });
    mockFetchForecasts.mockResolvedValue({ ...forecasts });
    mockFetchPrices.mockResolvedValue({ ...prices });
    let disk = structuredClone(baseData);
    loadData.mockImplementation(async () => structuredClone(disk));
    saveData.mockImplementation(async (d) => { disk = structuredClone(d); });
    const adjustment = {
      id: 'adj-1', series: 'load', mode: 'add', value_W: 100,
      start: '2024-01-01T10:00:00.000Z', end: '2099-01-01T00:00:00.000Z',
      createdAt: '2024-01-01T00:00:00.000Z', updatedAt: '2024-01-01T00:00:00.000Z',
    };
    const evLoad = { start: '2024-01-01T10:00:00.000Z', step: 15, values: [3000] };
    const apiForecast = { start: '2024-01-01T10:00:00.000Z', step: 15, values: [777] };
    runForecast.mockImplementation(async () => {
      // Other writers land during the multi-second forecast run.
      disk = { ...disk, predictionAdjustments: [adjustment], evLoad };
      return { forecast: apiForecast };
    });

    await refreshSeriesFromVrmAndPersist();

    expect(disk.predictionAdjustments).toEqual([adjustment]);
    expect(disk.evLoad).toEqual(evLoad);
    expect(disk.load).toEqual(apiForecast);
    expect(disk.pv.values).toEqual(forecasts.pv_W);
    expect(disk.importPrice.values).toEqual(prices.importPrice_cents_per_kwh);
    expect(disk.soc).toEqual(baseData.soc);
  });

  it('a failed fetch keeps the series as it is on disk at write time, not the early snapshot', async () => {
    loadSettings.mockResolvedValue({
      ...baseSettings,
      dataSources: { load: 'api', pv: 'vrm', prices: 'ha', soc: 'api' },
    });
    mockFetchForecasts.mockResolvedValue({ ...forecasts });
    let disk = structuredClone(baseData);
    loadData.mockImplementation(async () => structuredClone(disk));
    saveData.mockImplementation(async (d) => { disk = structuredClone(d); });
    const postedPrices = { start: '2024-01-01T10:00:00.000Z', step: 15, values: [42] };
    runForecast.mockRejectedValue(new Error('HA down'));
    fetchPricesFromHA.mockImplementation(async () => {
      disk = { ...disk, importPrice: postedPrices };
      throw new Error('price sensor unavailable');
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    await refreshSeriesFromVrmAndPersist();

    expect(disk.importPrice).toEqual(postedPrices);
    expect(disk.load).toEqual(baseData.load);
    expect(disk.pv.values).toEqual(forecasts.pv_W);
  });
});

describe('refreshSeriesFromVrmAndPersist — price forecast hook', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.VRM_INSTALLATION_ID = '123';
    process.env.VRM_TOKEN = 'tok';
    loadData.mockResolvedValue({ ...baseData });
    saveData.mockResolvedValue();
    saveSettings.mockResolvedValue();
    wireUpdateSettings({ loadSettings, saveSettings, updateSettings });
    wireUpdateData({ loadData, saveData, updateData });
    mockFetchForecasts.mockResolvedValue({ ...forecasts });
    mockFetchPrices.mockResolvedValue({ ...prices });
    mqttService.readVictronSocPercent.mockResolvedValue(70);
  });

  afterEach(() => {
    delete process.env.VRM_INSTALLATION_ID;
    delete process.env.VRM_TOKEN;
  });

  const horizon = (mode) => ({ mode, extraDays: 3, forecastUrl: 'https://epexpredictor.batzill.com', region: 'NL', importVat_percent: 21, riskMargin_cents_per_kWh: 1, refreshMinutes: 60 });

  it('starts a background forecast refresh with the persisted data, without waiting for it', async () => {
    for (const mode of ['collect', 'on']) {
      maybeRefreshPriceForecast.mockClear();
      const settings = { ...baseSettings, extendedHorizon: horizon(mode) };
      loadSettings.mockResolvedValue(settings);

      // Resolves although the (mocked) forecast refresh never settles.
      await refreshSeriesFromVrmAndPersist();

      expect(maybeRefreshPriceForecast).toHaveBeenCalledTimes(1);
      const [passedSettings, passedData, nowMs] = maybeRefreshPriceForecast.mock.calls[0];
      expect(passedSettings.extendedHorizon.mode).toBe(mode);
      expect(passedData).toEqual(saveData.mock.lastCall[0]);
      expect(passedData.soc.value).toBe(70);
      expect(typeof nowMs).toBe('number');
    }
  });

  it('does not touch the forecast when the mode is off or the block is absent', async () => {
    loadSettings.mockResolvedValue({ ...baseSettings, extendedHorizon: horizon('off') });
    await refreshSeriesFromVrmAndPersist();
    loadSettings.mockResolvedValue({ ...baseSettings });
    await refreshSeriesFromVrmAndPersist();
    expect(maybeRefreshPriceForecast).not.toHaveBeenCalled();
  });
});

describe('refreshSeriesFromVrmAndPersist — multi-day horizon inputs', () => {
  const stored = { ...baseData, importPricePublishedUntil: '2024-01-01T23:00:00.000Z' };
  let runForecast, runPvForecast, loadPredictionConfig, fetchPricesFromHA;

  beforeEach(async () => {
    vi.clearAllMocks();
    process.env.VRM_INSTALLATION_ID = '123';
    process.env.VRM_TOKEN = 'tok';

    ({ runForecast } = await import('../../../api/services/load-prediction-service.ts'));
    ({ runPvForecast } = await import('../../../api/services/pv-prediction-service.ts'));
    ({ loadPredictionConfig } = await import('../../../api/services/prediction-config-store.ts'));
    ({ fetchPricesFromHA } = await import('../../../api/services/ha-price-service.ts'));

    loadSettings.mockResolvedValue({ ...baseSettings });
    loadData.mockResolvedValue({ ...stored });
    saveData.mockResolvedValue();
    saveSettings.mockResolvedValue();
    wireUpdateSettings({ loadSettings, saveSettings, updateSettings });
    wireUpdateData({ loadData, saveData, updateData });
    mqttService.readVictronSocPercent.mockResolvedValue(50);
    mockFetchForecasts.mockResolvedValue({ ...forecasts });
    mockFetchPrices.mockResolvedValue({ ...prices, publishedUntil: '2024-01-01T10:15:00.000Z' });
    loadPredictionConfig.mockResolvedValue({ pvConfig: { latitude: 50.85, longitude: 4.35 } });
  });

  afterEach(() => {
    delete process.env.VRM_INSTALLATION_ID;
    delete process.env.VRM_TOKEN;
  });

  it('persists where VRM\'s published prices end next to the import series', async () => {
    await refreshSeriesFromVrmAndPersist();
    const savedData = saveData.mock.calls[0][0];
    expect(savedData.importPricePublishedUntil).toBe('2024-01-01T10:15:00.000Z');
    expect(savedData.importPrice.values).toEqual([12]);
  });

  it('keeps the stored value with the stored series when the VRM price fetch fails', async () => {
    mockFetchPrices.mockRejectedValue(new Error('prices unavailable'));
    await refreshSeriesFromVrmAndPersist();
    const savedData = saveData.mock.calls[0][0];
    expect(savedData.importPricePublishedUntil).toBe(stored.importPricePublishedUntil);
    expect(savedData.importPrice).toEqual(stored.importPrice);
  });

  it.each(['ha', 'api'])('drops it once prices come from %s', async (source) => {
    loadSettings.mockResolvedValue({ ...baseSettings, dataSources: { ...baseSettings.dataSources, prices: source } });
    fetchPricesFromHA.mockResolvedValueOnce({
      importPrice: { start: '2024-01-01T10:00:00.000Z', step: 15, values: [20] },
      exportPrice: { start: '2024-01-01T10:00:00.000Z', step: 15, values: [20] },
    });
    await refreshSeriesFromVrmAndPersist();
    expect(mockFetchPrices).not.toHaveBeenCalled();
    expect(saveData.mock.calls[0][0]).not.toHaveProperty('importPricePublishedUntil');
  });

  it('hands the extendedHorizon block to the load and PV forecasts', async () => {
    const extendedHorizon = { mode: 'collect', extraDays: 2 };
    loadSettings.mockResolvedValue({
      ...baseSettings,
      dataSources: { load: 'api', pv: 'api', prices: 'vrm', soc: 'mqtt' },
      haUrl: 'http://ha.local',
      haToken: 'token123',
      extendedHorizon,
    });
    runForecast.mockResolvedValue({ forecast: baseData.load });
    runPvForecast.mockResolvedValue({ forecast: baseData.pv });

    await refreshSeriesFromVrmAndPersist();

    expect(runForecast.mock.calls[0][0]).toMatchObject({ extendedHorizon, haUrl: 'http://ha.local' });
    expect(runPvForecast.mock.calls[0][0]).toMatchObject({ extendedHorizon });
  });

  it('adds no extendedHorizon key when the settings have none', async () => {
    loadSettings.mockResolvedValue({
      ...baseSettings,
      dataSources: { load: 'api', pv: 'vrm', prices: 'vrm', soc: 'mqtt' },
    });
    runForecast.mockResolvedValue({ forecast: baseData.load });

    await refreshSeriesFromVrmAndPersist();

    expect(runForecast.mock.calls[0][0]).not.toHaveProperty('extendedHorizon');
  });
});
