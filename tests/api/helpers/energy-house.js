/**
 * Energy statistics of a simulated house as Home Assistant sends them: nine
 * sensors, two of which share a name twice, and the load worked out from them.
 */
export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;

export const sensors = [
  { id: 'sensor.battery_charged', name: 'Battery Charge', unit: 'kWh' },
  { id: 'sensor.battery_discharged', name: 'Battery Discharge', unit: 'kWh' },
  { id: 'sensor.import_t1', name: 'Grid Import', unit: 'kWh' },
  { id: 'sensor.import_t2', name: 'Grid Import', unit: 'kWh' },
  { id: 'sensor.export_t1', name: 'Grid Export', unit: 'kWh' },
  { id: 'sensor.export_t2', name: 'Grid Export', unit: 'kWh' },
  { id: 'sensor.solar_dc', name: 'Solar DC', unit: 'kWh' },
  { id: 'sensor.solar_roof', name: 'Solar Roof', unit: 'MWh' },
  { id: 'sensor.car_charger', name: 'Car', unit: 'kWh' },
];
export const derived = [
  { name: 'Solar', formula: ['+Solar DC', '+Solar Roof'] },
  { name: 'Total Load', formula: ['+Solar', '+Grid Import', '+Battery Discharge', '-Grid Export', '-Battery Charge'] },
  { name: 'Load without car', formula: ['+Total Load', '-Car'] },
];

/** What each sensor counts in one hour (kWh): the house uses 0.5 kWh, and 1 kWh between 16:00 and 20:00 UTC. */
function flowsAt(ms) {
  const hour = new Date(ms).getUTCHours();
  const load = hour >= 16 && hour < 20 ? 1 : 0.5;
  const solar = hour >= 9 && hour < 15 ? 2 : 0;
  const discharge = hour >= 16 && hour < 20 ? 4 : 0;
  const charge = hour === 1 || hour === 2 ? 9 : 0;
  const car = hour === 3 ? 7 : 0;
  const net = load + charge + car - solar - discharge;
  const isNight = hour < 6;
  return {
    'sensor.battery_charged': charge,
    'sensor.battery_discharged': discharge,
    'sensor.import_t1': isNight ? Math.max(0, net) : 0,
    'sensor.import_t2': isNight ? 0 : Math.max(0, net),
    'sensor.export_t1': isNight ? Math.max(0, -net) : 0,
    'sensor.export_t2': isNight ? 0 : Math.max(0, -net),
    'sensor.solar_dc': solar / 2,
    'sensor.solar_roof': solar / 2 / 1000,
    'sensor.car_charger': car,
  };
}

/**
 * The hourly rows from `fromMs` until `nowMs`. `lost(id, ms)`: Home Assistant had
 * no data from that sensor in that hour. The meter goes on counting, so the
 * first row after a gap holds the energy of the whole gap.
 */
export function energyStats(entityIds, fromMs, nowMs, lost = () => false) {
  const result = {};
  for (const id of entityIds) {
    let meter = id === 'sensor.solar_roof' ? 5 : 5000;
    let sum = 1000;
    let waiting = 0;
    const rows = [];
    for (let ms = Math.ceil(fromMs / HOUR) * HOUR; ms + HOUR <= nowMs; ms += HOUR) {
      waiting += flowsAt(ms)[id] ?? 0;
      if (lost(id, ms)) continue;
      meter += waiting;
      sum += waiting;
      rows.push({ start: ms, end: ms + HOUR, change: waiting, state: meter, sum });
      waiting = 0;
    }
    if (rows.length > 0) result[id] = rows;
  }
  return result;
}
