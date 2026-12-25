// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../app/src/charts.js', () => ({
  SOLUTION_COLORS: {
    g2ev: 'rgb(185, 38, 55)',
    b2ev: 'rgb(20, 78, 160)',
    pv2ev: 'rgb(142, 158, 22)',
    ev_charge: 'rgb(16, 185, 129)',
    soc: 'rgb(71, 144, 208)',
  },
  toRGBA: (rgb, a) => rgb.replace('rgb', 'rgba').replace(')', `, ${a})`),
  drawEvPowerChart: vi.fn(),
  drawEvSocChartTab: vi.fn(),
}));

vi.mock('../../app/src/state.js', () => ({
  formatKWh: (v) => `${(Number(v) || 0).toFixed(2)} kWh`,
  updateStackedBarContainer: vi.fn(),
}));

vi.mock('../../app/src/api/api.js', () => ({
  fetchEvStatus: vi.fn(),
}));

import { updateEvPanel, updateEvModeBadge, noChargingText } from '../../app/src/ev-tab.js';
import { drawEvSocChartTab } from '../../app/src/charts.js';
import { createShownValues } from '../../app/src/form-save.js';
import { updateStackedBarContainer } from '../../app/src/state.js';
import { fetchEvStatus } from '../../app/src/api/api.js';

function makeEls() {
  return {
    evNoCharging: document.createElement('div'),
    evChargingSummary: document.createElement('div'),
    evSocValue: { dataset: { haState: null } },
    evTabCurrentSocRow: document.createElement('div'),
    evTabCurrentSoc: document.createElement('span'),
    evTabPlugValue: { dataset: { haState: null } },
    evTabPlugRow: document.createElement('div'),
    evTabPlugStatus: document.createElement('span'),
    evTargetSoc: { value: '' },
    evDepartureTime: { value: '' },
    evTabGridKwh: document.createElement('span'),
    evTabPvKwh: document.createElement('span'),
    evTabBattKwh: document.createElement('span'),
    evTabTotalKwh: document.createElement('span'),
    evTabSplitBar: document.createElement('div'),
    evTabTotalCost: document.createElement('span'),
    evTabEffectiveRate: document.createElement('span'),
    evTabFreeSolar: document.createElement('span'),
    evTabModeRows: document.createElement('div'),
    evPowerChart: document.createElement('canvas'),
    evSocChartTab: document.createElement('canvas'),
    evScheduleTable: document.createElement('table'),
  };
}

describe('ev-tab.js', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    vi.clearAllMocks();
    fetchEvStatus.mockReset();
  });

  describe('updateEvPanel -- no EV', () => {
    it('hides charging summary and shows no-charging when evTotal <= 0', () => {
      const els = makeEls();
      updateEvPanel(els, [], {});
      expect(els.evChargingSummary.classList.contains('hidden')).toBe(true);
      expect(els.evNoCharging.classList.contains('hidden')).toBe(false);
    });

    it('does not set kwh values when no EV', () => {
      const els = makeEls();
      updateEvPanel(els, [], {});
      expect(els.evTabGridKwh.textContent).toBe('');
      expect(els.evTabTotalCost.textContent).toBe('');
    });
  });

  describe('updateEvModeBadge', () => {
    function badgeEls() {
      return {
        evTabModeBadge: document.createElement('span'),
        evTabModeRow: document.createElement('div'),
        evTabTargetMet: document.createElement('span'),
      };
    }

    it('returns early when els is missing', async () => {
      await updateEvModeBadge(null);
      expect(fetchEvStatus).not.toHaveBeenCalled();
    });

    it('returns early when the mode badge element is absent', async () => {
      await updateEvModeBadge({ evTabModeRow: document.createElement('div') });
      expect(fetchEvStatus).not.toHaveBeenCalled();
    });

    it('renders a known decision badge, reveals the row, and marks target met', async () => {
      const els = badgeEls();
      fetchEvStatus.mockResolvedValue({ mode: 'low_price', targetMet: true });
      await updateEvModeBadge(els);
      expect(els.evTabModeBadge.textContent).toBe('Low price');
      expect(els.evTabModeBadge.className).toContain('bg-sky-100');
      expect(els.evTabModeRow.classList.contains('hidden')).toBe(false);
      expect(els.evTabTargetMet.textContent).toBe('✓ met');
      expect(els.evTabTargetMet.className).toContain('text-emerald-600');
    });

    it('falls back to the idle badge for an unknown mode', async () => {
      const els = badgeEls();
      fetchEvStatus.mockResolvedValue({ mode: 'nonsense', targetMet: false });
      await updateEvModeBadge(els);
      expect(els.evTabModeBadge.textContent).toBe('Idle');
      expect(els.evTabModeBadge.className).toContain('bg-slate-100');
    });

    it('marks below target when targetMet is false', async () => {
      const els = badgeEls();
      fetchEvStatus.mockResolvedValue({ mode: 'planned', targetMet: false });
      await updateEvModeBadge(els);
      expect(els.evTabTargetMet.textContent).toBe('below target');
      expect(els.evTabTargetMet.className).toContain('text-amber-600');
    });

    it('shows a dash when targetMet is unknown (null)', async () => {
      const els = badgeEls();
      fetchEvStatus.mockResolvedValue({ mode: 'idle', targetMet: null });
      await updateEvModeBadge(els);
      expect(els.evTabTargetMet.textContent).toBe('—');
      expect(els.evTabTargetMet.className).toContain('text-slate-400');
    });

    it('says the charge is waiting when the target is due in a forecast row', async () => {
      const els = badgeEls();
      fetchEvStatus.mockResolvedValue({ mode: 'idle', targetMet: null, targetDeferred: true });
      await updateEvModeBadge(els);
      expect(els.evTabTargetMet.textContent).toBe('waiting for forecast days');
    });

    it('renders the badge without touching optional row/target nodes when absent', async () => {
      const els = { evTabModeBadge: document.createElement('span') }; // no row, no targetMet
      fetchEvStatus.mockResolvedValue({ mode: 'keep_on', targetMet: true });
      await expect(updateEvModeBadge(els)).resolves.toBeUndefined();
      expect(els.evTabModeBadge.textContent).toBe('Keep on');
    });

    it('hides the mode row when the status fetch fails', async () => {
      const els = badgeEls();
      els.evTabModeRow.classList.remove('hidden');
      fetchEvStatus.mockRejectedValue(new Error('no plan'));
      await updateEvModeBadge(els);
      expect(els.evTabModeRow.classList.contains('hidden')).toBe(true);
    });

    it('swallows a fetch failure even when the mode row element is absent', async () => {
      const els = { evTabModeBadge: document.createElement('span') };
      fetchEvStatus.mockRejectedValue(new Error('boom'));
      await expect(updateEvModeBadge(els)).resolves.toBeUndefined();
    });
  });

  describe('updateEvPanel -- preview banner', () => {
    it('shows the preview banner and live SoC when a preview is supplied', () => {
      const els = makeEls();
      els.evPreviewBanner = document.createElement('div');
      els.evPreviewSoc = document.createElement('span');
      updateEvPanel(els, [], {}, 15, { liveSoc_percent: 54.6 });
      expect(els.evPreviewBanner.classList.contains('hidden')).toBe(false);
      expect(els.evPreviewSoc.textContent).toBe('55%'); // rounded
    });

    it('hides the preview banner when no preview is supplied', () => {
      const els = makeEls();
      els.evPreviewBanner = document.createElement('div');
      els.evPreviewSoc = document.createElement('span');
      updateEvPanel(els, [], {}, 15, null);
      expect(els.evPreviewBanner.classList.contains('hidden')).toBe(true);
      expect(els.evPreviewSoc.textContent).toBe(''); // not written without a preview
    });

    it('shows the banner but skips SoC text when liveSoc is null', () => {
      const els = makeEls();
      els.evPreviewBanner = document.createElement('div');
      els.evPreviewSoc = document.createElement('span');
      updateEvPanel(els, [], {}, 15, { liveSoc_percent: null });
      expect(els.evPreviewBanner.classList.contains('hidden')).toBe(false);
      expect(els.evPreviewSoc.textContent).toBe('');
    });
  });

  describe('updateEvPanel -- with EV', () => {
    const rows = [
      { timestampMs: Date.now(), ev_soc_percent: 30, ev_charge: 3000, g2ev: 1500, b2ev: 500, pv2ev: 1000, ev_charge_mode: 'solar_grid', ic: 12 },
      { timestampMs: Date.now() + 900000, ev_soc_percent: 40, ev_charge: 3000, g2ev: 0, b2ev: 2000, pv2ev: 1000, ev_charge_mode: 'solar_only', ic: 10 },
      { timestampMs: Date.now() + 1800000, ev_soc_percent: 50, ev_charge: 3000, g2ev: 3000, b2ev: 0, pv2ev: 0, ev_charge_mode: 'max', ic: 8 },
    ];
    const summary = {
      evChargeTotal_kWh: 12.5,
      evChargeFromGrid_kWh: 4.5,
      evChargeFromPv_kWh: 3.0,
      evChargeFromBattery_kWh: 5.0,
    };

    it('shows charging summary and hides no-charging', () => {
      const els = makeEls();
      updateEvPanel(els, rows, summary);
      expect(els.evChargingSummary.classList.contains('hidden')).toBe(false);
      expect(els.evNoCharging.classList.contains('hidden')).toBe(true);
    });

    it('sets kwh values from summary', () => {
      const els = makeEls();
      updateEvPanel(els, rows, summary);
      expect(els.evTabGridKwh.textContent).toBe('4.50 kWh');
      expect(els.evTabPvKwh.textContent).toBe('3.00 kWh');
      expect(els.evTabBattKwh.textContent).toBe('5.00 kWh');
      expect(els.evTabTotalKwh.textContent).toBe('12.50 kWh');
    });

    it('sets cost and effective rate', () => {
      const els = makeEls();
      updateEvPanel(els, rows, summary);
      // row0: 1500 * 0.25 / 1000 * 12 = 4.5 cents
      // row2: 3000 * 0.25 / 1000 * 8 = 6.0 cents
      expect(els.evTabTotalCost.textContent).toContain('10.5');
      expect(els.evTabEffectiveRate.textContent).toContain('0.8'); // 10.5/12.5 ~ 0.84
    });

    it('shows free solar badge when pv > 0', () => {
      const els = makeEls();
      updateEvPanel(els, rows, summary);
      expect(els.evTabFreeSolar.textContent).toContain('3.00 kWh free');
      expect(els.evTabFreeSolar.className).toContain('text-emerald-600');
    });

    it('hides free solar badge when pv === 0', () => {
      const els = makeEls();
      const zeroPvSummary = { ...summary, evChargeFromPv_kWh: 0 };
      updateEvPanel(els, rows, zeroPvSummary);
      expect(els.evTabFreeSolar.textContent).toContain('0.00 kWh free');
      expect(els.evTabFreeSolar.className).not.toContain('text-emerald-600');
    });

    it('renders stacked bar with updateStackedBarContainer', () => {
      const els = makeEls();
      updateEvPanel(els, rows, summary);
      expect(updateStackedBarContainer).toHaveBeenCalledWith(
        els.evTabSplitBar,
        12.5,
        expect.arrayContaining([
          expect.objectContaining({ value: 4.5 }),
          expect.objectContaining({ value: 5.0 }),
          expect.objectContaining({ value: 3.0 }),
        ])
      );
    });
  });

  describe('updateEvPanel -- EV settings', () => {
    it('reads targetSoc from the form and takes the deadline from the plan, not from the form', () => {
      const els = makeEls();
      els.evTargetSoc = { value: '80' };
      // The form holds an edit the plan on screen was not made for.
      els.evDepartureTime = { value: '07:30' };
      els.evDepartureDay = { value: 'today' };
      updateEvPanel(els, [], {}, 15, null, '2024-01-15T08:00:00.000Z');
      expect(drawEvSocChartTab).toHaveBeenCalledWith(
        els.evSocChartTab,
        [],
        expect.objectContaining({
          targetSoc_percent: 80,
          departureTime: '2024-01-15T08:00:00.000Z',
        })
      );
    });

    it('goes on with the stored target while somebody has emptied its field', () => {
      const els = makeEls();
      els.evTargetSoc = Object.assign(document.createElement('input'), { type: 'number', value: '' });
      createShownValues(() => [els.evTargetSoc]).hear({ evTargetSoc_percent: 81 });
      updateEvPanel(els, [], {});
      expect(drawEvSocChartTab).toHaveBeenCalledWith(els.evSocChartTab, [], expect.objectContaining({ targetSoc_percent: 81 }));
    });

    it('handles null targetSoc (empty string)', () => {
      const els = makeEls();
      els.evTargetSoc = { value: '' };
      updateEvPanel(els, [], {});
      expect(drawEvSocChartTab).toHaveBeenCalledWith(
        els.evSocChartTab,
        [],
        expect.objectContaining({ targetSoc_percent: null, departureTime: null })
      );
    });
  });

  describe('updateEvPanel -- SOC and Plug display', () => {
    it('shows current SOC when evSocValue has haState', () => {
      const els = makeEls();
      els.evSocValue = { dataset: { haState: '42' } };
      els.evTabCurrentSocRow = document.createElement('div');
      els.evTabCurrentSoc = document.createElement('span');
      updateEvPanel(els, [], {});
      expect(els.evTabCurrentSocRow.classList.contains('hidden')).toBe(false);
      expect(els.evTabCurrentSoc.textContent).toBe('42%');
    });

    it('hides current SOC row when no haState', () => {
      const els = makeEls();
      els.evSocValue = { dataset: { haState: null } };
      els.evTabCurrentSocRow = document.createElement('div');
      updateEvPanel(els, [], {});
      expect(els.evTabCurrentSocRow.classList.contains('hidden')).toBe(true);
    });

    it('shows plug status when evPlugValue has haState on', () => {
      const els = makeEls();
      els.evTabPlugRow = document.createElement('div');
      els.evTabPlugStatus = document.createElement('span');
      els.evPlugValue = { dataset: { haState: 'on' } };
      updateEvPanel(els, [], {});
      expect(els.evTabPlugRow.classList.contains('hidden')).toBe(false);
      expect(els.evTabPlugStatus.textContent).toBe('Connected');
      expect(els.evTabPlugStatus.className).toContain('text-emerald-600');
    });

    it('shows Disconnected when plug is off', () => {
      const els = makeEls();
      els.evTabPlugRow = document.createElement('div');
      els.evTabPlugStatus = document.createElement('span');
      els.evPlugValue = { dataset: { haState: 'off' } };
      updateEvPanel(els, [], {});
      expect(els.evTabPlugStatus.textContent).toBe('Disconnected');
      expect(els.evTabPlugStatus.className).toContain('text-slate-400');
    });

    it('shows Connected when plug is true', () => {
      const els = makeEls();
      els.evTabPlugRow = document.createElement('div');
      els.evTabPlugStatus = document.createElement('span');
      els.evPlugValue = { dataset: { haState: 'true' } };
      updateEvPanel(els, [], {});
      expect(els.evTabPlugStatus.textContent).toBe('Connected');
    });

    it('hides plug row when no haState', () => {
      const els = makeEls();
      els.evTabPlugRow = document.createElement('div');
      els.evTabPlugStatus = document.createElement('span');
      els.evPlugValue = { dataset: { haState: null } };
      updateEvPanel(els, [], {});
      expect(els.evTabPlugRow.classList.contains('hidden')).toBe(true);
    });
  });

  describe('updateEvPanel -- missing elements', () => {
    it('handles all null els gracefully', () => {
      expect(() => updateEvPanel({}, [], {})).not.toThrow();
    });
  });

  describe('renderModeRows (via updateEvPanel)', () => {
    it('renders mode rows with counts when EV charging present', () => {
      const els = makeEls();
      const rows = [
        { timestampMs: Date.now(), ev_soc_percent: 30, ev_charge: 3000, ev_charge_mode: 'solar_only', g2ev: 0, b2ev: 0, pv2ev: 1000, ic: 0 },
        { timestampMs: Date.now() + 900000, ev_soc_percent: 40, ev_charge: 3000, ev_charge_mode: 'solar_only', g2ev: 0, b2ev: 0, pv2ev: 1000, ic: 0 },
        { timestampMs: Date.now() + 1800000, ev_soc_percent: 50, ev_charge: 3000, ev_charge_mode: 'max', g2ev: 3000, b2ev: 0, pv2ev: 0, ic: 0 },
      ];
      updateEvPanel(els, rows, { evChargeTotal_kWh: 10 });
      expect(els.evTabModeRows.innerHTML).toContain('solar only');
      expect(els.evTabModeRows.innerHTML).toContain('max');
      expect(els.evTabModeRows.innerHTML).toContain('2'); // solar only count
      expect(els.evTabModeRows.innerHTML).toContain('1'); // max count
    });

    it('does not render mode rows when no EV', () => {
      const els = makeEls();
      updateEvPanel(els, [], {});
      // evTabModeRows is never touched when hasEv is false
      expect(els.evTabModeRows.innerHTML).toBe('');
    });

    it('skips rows missing ev_soc_percent when computing the EV row set', () => {
      const els = makeEls();
      const rows = [
        { timestampMs: Date.now(), ev_charge: 3000, ev_charge_mode: 'max', g2ev: 1500, ic: 10 },
        { timestampMs: Date.now() + 900000, ev_soc_percent: 50, ev_charge: 3000, ev_charge_mode: 'max', g2ev: 1500, ic: 10 },
      ];
      updateEvPanel(els, rows, { evChargeTotal_kWh: 1.5 });
      // Mode-row counts reflect only rows whose ev_soc_percent > 0.
      expect(els.evTabModeRows.innerHTML).toContain('max');
      expect(els.evTabModeRows.innerHTML).toContain('1');
    });

    it('handles null evTabModeRows gracefully', () => {
      const els = makeEls();
      delete els.evTabModeRows;
      const rows = [{ timestampMs: Date.now(), ev_soc_percent: 30, ev_charge: 3000, ev_charge_mode: 'max', ic: 0 }];
      updateEvPanel(els, rows, { evChargeTotal_kWh: 1 });
      // Should not throw
    });
  });

  describe('a charge waiting for forecast days', () => {
    const Q = 15 * 60_000;
    const T0 = Date.parse('2026-10-18T10:00:00Z'); // Sun 12:00 CEST
    const firm = (i, extra = {}) => ({ timestampMs: T0 - (8 - i) * Q, ev_soc_percent: 40, ev_charge: 0, g2ev: 0, b2ev: 0, pv2ev: 0, ic: 30, ...extra });
    const fc = (i, extra = {}) => ({ timestampMs: T0 + i * Q, ev_soc_percent: 50, ev_charge: 11040, ev_charge_mode: 'max', g2ev: 11040, b2ev: 0, pv2ev: 0, ic: 20, priceForecast: true, ...extra });

    it('names the waiting charge in the empty state', () => {
      expect(noChargingText([firm(0), fc(0), fc(1), fc(2)])).toMatch(/^Charging planned on forecast days \(Sun 1\d:00–1\d:45\)$/);
      expect(noChargingText([firm(0)])).toBe('No EV charging in current plan');
      expect(noChargingText(undefined)).toBe('No EV charging in current plan');
      const els = { ...makeEls(), evNoChargingText: document.createElement('div') };
      updateEvPanel(els, [firm(0), fc(0)], { evChargeTotal_kWh: 0 });
      expect(els.evNoCharging.classList.contains('hidden')).toBe(false);
      expect(els.evNoChargingText.textContent).toContain('Charging planned on forecast days');
    });

    it('marks forecast rows in the table and leaves them out of the totals, cost and mode counts', () => {
      const rows = [firm(0, { ev_charge: 4000, ev_charge_mode: 'fixed', g2ev: 4000 }), fc(0)];
      const els = makeEls();
      updateEvPanel(els, rows, { evChargeTotal_kWh: 1 });
      const html = els.evScheduleTable.innerHTML;
      expect(html.match(/>forecast</g)).toHaveLength(1);
      expect(html).toContain('opacity:0.6');
      expect(html).toContain('published-price slots only');
      // Σ cost: 4 kW × 0.25 h × 30 c = 30.0 c (the forecast row's 55.2 c is not summed).
      expect(html).toContain('30.0¢</th>');
      expect(els.evTabTotalCost.textContent).toBe('30.0¢');
      expect(els.evTabEffectiveRate.textContent).toBe('30.0¢/kWh');
      expect(els.evTabModeRows.textContent).not.toMatch(/max/i);
    });
  });

  describe('renderEvTable (via updateEvPanel)', () => {
    it('renders empty message when no rows', () => {
      const els = makeEls();
      updateEvPanel(els, [], {});
      expect(els.evScheduleTable.innerHTML).toContain('No EV charging in current plan.');
    });

    it('renders table with EV columns when rows have ev_charge > 0', () => {
      const rows = [
        { timestampMs: Date.now(), ev_soc_percent: 30, ev_charge: 3000, ev_charge_mode: 'solar_grid', g2ev: 1500, b2ev: 500, pv2ev: 1000, ic: 12 },
      ];
      const els = makeEls();
      updateEvPanel(els, rows, { evChargeTotal_kWh: 1 });
      const html = els.evScheduleTable.innerHTML;
      expect(html).toContain('<thead>');
      expect(html).toContain('<tbody>');
      expect(html).toContain('Grid');
      expect(html).toContain('Batt');
      expect(html).toContain('Solar');
    });

    it('shows ready badge at departure time', () => {
      const departure = new Date(Date.now() + 1800000);
      const rows = [
        { timestampMs: Date.now(), ev_soc_percent: 30, ev_charge: 3000, ev_charge_mode: 'solar_grid', g2ev: 1500, b2ev: 500, pv2ev: 1000, ic: 12 },
        { timestampMs: departure.getTime(), ev_soc_percent: 60, ev_charge: 3000, ev_charge_mode: 'solar_grid', g2ev: 1500, b2ev: 500, pv2ev: 1000, ic: 12 },
      ];
      const els = makeEls();
      els.evTargetSoc = { value: '80' };
      updateEvPanel(els, rows, { evChargeTotal_kWh: 2 }, 15, null, departure.toISOString());
      expect(els.evScheduleTable.innerHTML).toContain('ready');
    });

    it('shows the pinned plan target on its row even with no departure time set', () => {
      const t0 = Date.now();
      const row = (i, extra = {}) => ({ timestampMs: t0 + i * 900_000, ev_soc_percent: 50 + i, ev_charge: 3000, ev_charge_mode: 'solar_grid', g2ev: 3000, ic: 12, ...extra });
      const rows = [row(0), row(1), row(2, { ev_target_soc_percent: 90 })];
      const els = makeEls();
      els.evTargetSoc = { value: '80' }; // stale static setting; the plan used 90
      updateEvPanel(els, rows, { evChargeTotal_kWh: 2 });

      const html = els.evScheduleTable.innerHTML;
      expect(html).toContain('Target');
      expect(html).toContain('90%');
      expect(html).not.toContain('80%');
      expect(html).not.toContain('>ready<');
    });

    it('drops the ready badge when the departure row is nowhere near the pinned target', () => {
      const t0 = Date.now();
      const row = (i, extra = {}) => ({ timestampMs: t0 + i * 900_000, ev_soc_percent: 50 + i, ev_charge: 3000, ev_charge_mode: 'solar_grid', g2ev: 3000, ic: 12, ...extra });
      const rows = [row(0), row(1), row(2), row(3, { ev_target_soc_percent: 90 })];
      const els = makeEls();
      // The deadline is at row 1; the server pinned the target at the end.
      updateEvPanel(els, rows, { evChargeTotal_kWh: 2 }, 15, null, new Date(t0 + 900_000).toISOString());
      expect(els.evScheduleTable.innerHTML).not.toContain('>ready<');

      // A departure on the row right after the pinned one keeps its badge.
      const rows2 = [row(0), row(1, { ev_target_soc_percent: 90 }), row(2)];
      updateEvPanel(els, rows2, { evChargeTotal_kWh: 2 }, 15, null, new Date(t0 + 2 * 900_000).toISOString());
      expect(els.evScheduleTable.innerHTML).toContain('>ready<');
    });

    it('drops the ready badge while the charge for the last deadline is still being finished', () => {
      const t0 = Date.now();
      const row = (i, extra = {}) => ({ timestampMs: t0 + i * 900_000, ev_soc_percent: 50 + i, ev_charge: 3000, ev_charge_mode: 'solar_grid', g2ev: 3000, ic: 12, ...extra });
      // Due as soon as possible (row 1); the next deadline is at row 4.
      const rows = [row(0), row(1, { ev_target_soc_percent: 80 }), row(2), row(3), row(4)];
      const els = makeEls();
      updateEvPanel(els, rows, { evChargeTotal_kWh: 2 }, 15, null, new Date(t0 + 4 * 900_000).toISOString());
      expect(els.evScheduleTable.innerHTML).not.toContain('>ready<');
      expect(els.evScheduleTable.innerHTML).toContain('80%');
    });

    it('shows the ready badge for a deadline inside the running slot', () => {
      const t0 = Date.now();
      const row = (i, extra = {}) => ({ timestampMs: t0 + i * 900_000, ev_soc_percent: 50 + i, ev_charge: 3000, ev_charge_mode: 'solar_grid', g2ev: 3000, ic: 12, ...extra });
      const rows = [row(0, { ev_target_soc_percent: 80 }), row(1), row(2)];
      const els = makeEls();
      updateEvPanel(els, rows, { evChargeTotal_kWh: 2 }, 15, null, new Date(t0 + 10 * 60_000).toISOString());
      expect(els.evScheduleTable.innerHTML).toContain('>ready<');
    });

    it('keeps the ready badge for an in-horizon deadline that is not on a slot boundary', () => {
      const t0 = Math.floor(Date.now() / 900_000) * 900_000;
      const row = (i, extra = {}) => ({ timestampMs: t0 + i * 900_000, ev_soc_percent: 50 + i, ev_charge: 3000, ev_charge_mode: 'solar_grid', g2ev: 3000, ic: 12, ...extra });
      // Deadline t0 + 70 min: the server floors it to slot 4 and pins row 3;
      // the first row at or after the deadline is row 5 (t0 + 75 min).
      const rows = [0, 1, 2, 3, 4, 5, 6].map(i => row(i, i === 3 ? { ev_target_soc_percent: 90 } : {}));
      const els = makeEls();
      updateEvPanel(els, rows, { evChargeTotal_kWh: 2 }, 15, null, new Date(t0 + 70 * 60_000).toISOString());
      expect(els.evScheduleTable.innerHTML).toContain('>ready<');

      // Hourly slots with a :15 deadline: pinned row 0 (ends t0 + 60), ready on row 2.
      const hourly = (i, extra = {}) => ({ ...row(0, extra), timestampMs: t0 + i * 3_600_000 });
      const rowsH = [hourly(0, { ev_target_soc_percent: 90 }), hourly(1), hourly(2)];
      updateEvPanel(els, rowsH, { evChargeTotal_kWh: 2 }, 60, null, new Date(t0 + 75 * 60_000).toISOString());
      expect(els.evScheduleTable.innerHTML).toContain('>ready<');

      // A deadline a full step past what the pinned row allows is not the one the plan used.
      updateEvPanel(els, rowsH, { evChargeTotal_kWh: 2 }, 60, null, new Date(t0 + 120 * 60_000).toISOString());
      expect(els.evScheduleTable.innerHTML).not.toContain('>ready<');
    });

    it('shows Target column when targetSoc_percent is set', () => {
      const rows = [
        { timestampMs: Date.now(), ev_soc_percent: 30, ev_charge: 3000, ev_charge_mode: 'solar_grid', g2ev: 1500, b2ev: 500, pv2ev: 1000, ic: 12 },
      ];
      const els = makeEls();
      els.evTargetSoc = { value: '80' };
      updateEvPanel(els, rows, { evChargeTotal_kWh: 1 });
      expect(els.evScheduleTable.innerHTML).toContain('Target');
    });

    it('does not show Target column when targetSoc_percent is null', () => {
      const rows = [
        { timestampMs: Date.now(), ev_soc_percent: 30, ev_charge: 3000, ev_charge_mode: 'solar_grid', g2ev: 1500, b2ev: 500, pv2ev: 1000, ic: 12 },
      ];
      const els = makeEls();
      els.evTargetSoc = { value: '' };
      updateEvPanel(els, rows, { evChargeTotal_kWh: 1 });
      expect(els.evScheduleTable.innerHTML).not.toContain('Target');
    });

    it('renders mode badges correctly', () => {
      const rows = [
        { timestampMs: Date.now(), ev_soc_percent: 30, ev_charge: 3000, ev_charge_mode: 'fixed', g2ev: 0, b2ev: 3000, pv2ev: 0, ic: 10 },
        { timestampMs: Date.now() + 900000, ev_soc_percent: 40, ev_charge: 3000, ev_charge_mode: 'solar_only', g2ev: 0, b2ev: 0, pv2ev: 3000, ic: 0 },
      ];
      const els = makeEls();
      updateEvPanel(els, rows, { evChargeTotal_kWh: 1 });
      expect(els.evScheduleTable.innerHTML).toContain('fixed');
      expect(els.evScheduleTable.innerHTML).toContain('solar only');
    });

    it('renders totals row with column totals', () => {
      const rows = [
        { timestampMs: Date.now(), ev_soc_percent: 30, ev_charge: 3000, ev_charge_mode: 'solar_grid', g2ev: 1500, b2ev: 500, pv2ev: 1000, ic: 10 },
        { timestampMs: Date.now() + 900000, ev_soc_percent: 40, ev_charge: 3000, ev_charge_mode: 'solar_grid', g2ev: 2000, b2ev: 0, pv2ev: 1000, ic: 12 },
      ];
      const els = makeEls();
      updateEvPanel(els, rows, { evChargeTotal_kWh: 3 });
      expect(els.evScheduleTable.innerHTML).toContain('Σ');
    });

    it('handles null table element', () => {
      const els = { evScheduleTable: null };
      const rows = [{ timestampMs: Date.now(), ev_soc_percent: 30, ev_charge: 3000, ev_charge_mode: 'max', ic: 0 }];
      updateEvPanel(els, rows, { evChargeTotal_kWh: 1 });
      // Should not throw
    });

    it('renders mode column with solar_grid badge', () => {
      const rows = [
        { timestampMs: Date.now(), ev_soc_percent: 30, ev_charge: 3000, ev_charge_mode: 'solar_grid', g2ev: 0, b2ev: 0, pv2ev: 3000, ic: 0 },
      ];
      const els = makeEls();
      updateEvPanel(els, rows, { evChargeTotal_kWh: 1 });
      expect(els.evScheduleTable.innerHTML).toContain('solar+grid');
    });

    it('renders EV SoC values', () => {
      const rows = [
        { timestampMs: Date.now(), ev_soc_percent: 45.7, ev_charge: 3000, ev_charge_mode: 'max', g2ev: 3000, b2ev: 0, pv2ev: 0, ic: 10 },
      ];
      const els = makeEls();
      updateEvPanel(els, rows, { evChargeTotal_kWh: 1 });
      expect(els.evScheduleTable.innerHTML).toContain('45.7%');
    });

    it('renders amp values with 1 decimal', () => {
      const rows = [
        { timestampMs: Date.now(), ev_soc_percent: 30, ev_charge: 3000, ev_charge_mode: 'max', ev_charge_A: 13.5, g2ev: 0, b2ev: 3000, pv2ev: 0, ic: 10 },
      ];
      const els = makeEls();
      updateEvPanel(els, rows, { evChargeTotal_kWh: 1 });
      expect(els.evScheduleTable.innerHTML).toContain('13.5');
    });
  });
});
