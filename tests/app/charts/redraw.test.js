// @vitest-environment jsdom
// Redrawing a plan chart with the real, vendored Chart.js: what the reader did
// to the chart stays. jsdom has no canvas, so only the 2D context is faked.
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { drawFlowsBarStackSigned, drawPricesStepLines } from '../../../app/src/charts.js';
import { dismissChartHighlights } from '../../../app/src/charts/core.js';

const SLOT = 15 * 60_000;
const START = Date.parse('2026-12-24T09:00:00Z');

const context = (canvas) => new Proxy({ canvas, length: undefined }, {
  get: (target, key) => (key in target ? target[key] : () => ({ width: 10, addColorStop() {} })),
  set: () => true,
});

let Chart;
let canvas;
beforeEach(() => {
  Chart ??= (() => {
    const module = { exports: {} };
    new Function('module', 'exports', readFileSync('app/vendor/chart.umd.js', 'utf8'))(module, module.exports);
    return module.exports;
  })();
  vi.stubGlobal('Chart', Chart);
  HTMLCanvasElement.prototype.getContext = function getContext() {
    this.ctx ??= context(this);
    return this.ctx;
  };
  document.body.innerHTML = '<div><canvas width="600" height="200"></canvas></div>';
  for (const [name, px] of [['clientWidth', 600], ['clientHeight', 200], ['offsetWidth', 600]]) {
    vi.spyOn(HTMLElement.prototype, name, 'get').mockReturnValue(px);
  }
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  canvas = document.querySelector('canvas');
});
afterEach(() => {
  canvas._chart?.destroy();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const rows = (first, price, n = 12) => Array.from({ length: n }, (_, i) => ({
  timestampMs: START + (first + i) * SLOT, ic: price + first + i, ec: 5, g2l: 400, b2l: 100, soc_percent: 50,
}));
const tooltip = () => document.querySelector('.ov-tt');
const point = (chart, index) => chart.tooltip.setActiveElements(
  chart.data.datasets.map((_, datasetIndex) => ({ datasetIndex, index })), { x: 0, y: 0 },
);
const visible = (chart) => chart.data.datasets.filter((_, i) => chart.isDatasetVisible(i)).map((d) => d.label);

describe('redrawing a chart', () => {
  it('keeps the tooltip open at its moment, with the new values, and it can still be closed', () => {
    drawPricesStepLines(canvas, rows(0, 100));
    point(canvas._chart, 6);
    expect(tooltip().textContent).toContain('106.0');

    // One slot later: the same moment is now the sixth bar, at a new price.
    drawPricesStepLines(canvas, rows(1, 200));
    expect(canvas._chart.tooltip.getActiveElements().map((e) => e.index)).toEqual([5, 5]);
    expect(tooltip().textContent).toContain('206.0');
    expect(tooltip().style.opacity).toBe('1');
    expect(document.querySelectorAll('.ov-tt')).toHaveLength(1);

    dismissChartHighlights(null);
    expect(tooltip().style.opacity).toBe('0');
  });

  it('closes a tooltip whose moment has passed', () => {
    drawPricesStepLines(canvas, rows(0, 100));
    point(canvas._chart, 0);
    drawPricesStepLines(canvas, rows(1, 200));
    expect(tooltip().style.opacity).toBe('0');
    expect(canvas._chart.tooltip.getActiveElements()).toEqual([]);
  });

  it('keeps series off that were switched off in the legend, until they are switched on', () => {
    drawFlowsBarStackSigned(canvas, rows(0, 10));
    const [first, second] = visible(canvas._chart);
    canvas._chart.hide(canvas._chart.data.datasets.findIndex((d) => d.label === first));

    drawFlowsBarStackSigned(canvas, rows(1, 10));
    expect(visible(canvas._chart)).toEqual([second]);
    point(canvas._chart, 3);
    drawFlowsBarStackSigned(canvas, rows(1, 10));
    expect(canvas._chart.tooltip.getActiveElements()).toHaveLength(1);

    canvas._chart.show(canvas._chart.data.datasets.findIndex((d) => d.label === first));
    drawFlowsBarStackSigned(canvas, rows(2, 10));
    expect(visible(canvas._chart)).toEqual([first, second]);
  });

  it('remembers a series that was switched off while there are plans without it', () => {
    const sunny = rows(0, 10).map((r) => ({ ...r, pv2g: 800 }));
    drawFlowsBarStackSigned(canvas, sunny);
    const all = visible(canvas._chart);
    expect(all).toContain('Solar → Grid');
    canvas._chart.hide(canvas._chart.data.datasets.findIndex((d) => d.label === 'Solar → Grid'));

    for (const plan of [rows(1, 10), rows(2, 10), sunny]) drawFlowsBarStackSigned(canvas, plan);
    expect(canvas._chart.data.datasets.map((d) => d.label)).toEqual(all);
    expect(visible(canvas._chart)).toEqual(all.filter((label) => label !== 'Solar → Grid'));

    // Switched on again: that is remembered too.
    canvas._chart.show(canvas._chart.data.datasets.findIndex((d) => d.label === 'Solar → Grid'));
    for (const plan of [rows(1, 10), sunny]) drawFlowsBarStackSigned(canvas, plan);
    expect(visible(canvas._chart)).toEqual(all);
  });

  it('remembers it per chart', () => {
    drawPricesStepLines(canvas, rows(0, 10));
    canvas._chart.hide(0);
    drawPricesStepLines(canvas, rows(1, 10));
    expect(visible(canvas._chart)).toHaveLength(1);
    canvas._chart.destroy();

    document.body.innerHTML = '<div><canvas width="600" height="200"></canvas></div>';
    canvas = document.querySelector('canvas');
    drawPricesStepLines(canvas, rows(0, 10));
    expect(visible(canvas._chart)).toHaveLength(2);
  });

  it('closes the box of the "i" at a negative sell price with the chart it belongs to', () => {
    const box = () => document.querySelector('.ov-icon-tt');
    const moveOverIcon = () => {
      const chart = canvas._chart;
      chart.resize(600, 200); // jsdom has no layout, so the chart starts at 0 x 0
      chart.draw();
      const { left, right, top } = chart.chartArea;
      for (let x = left; x < right && box()?.style.opacity !== '1'; x += 4) {
        chart.notifyPlugins('afterEvent', { event: { type: 'mousemove', x, y: top + 13 } });
      }
    };
    const negative = rows(0, 10).map((r, i) => (i > 3 && i < 9 ? { ...r, ec: -5, pv2g: 900 } : r));
    drawFlowsBarStackSigned(canvas, negative);
    moveOverIcon();
    expect([box().style.opacity, canvas.style.cursor]).toEqual(['1', 'help']);

    drawFlowsBarStackSigned(canvas, rows(1, 10));
    expect([box().style.opacity, canvas.style.cursor]).toEqual(['0', '']);

    drawFlowsBarStackSigned(canvas, negative);
    moveOverIcon();
    expect([box().style.opacity, canvas.style.cursor]).toEqual(['1', 'help']);
  });

  it('skips the entry animation only while a tooltip is open, so that it is placed by the final values', () => {
    drawPricesStepLines(canvas, rows(0, 100));
    expect(canvas._chart.options.animation).not.toBe(false);
    point(canvas._chart, 6);
    drawPricesStepLines(canvas, rows(1, 200));
    expect(canvas._chart.options.animation).toBe(false);
    dismissChartHighlights(null);
    drawPricesStepLines(canvas, rows(2, 200));
    expect(canvas._chart.options.animation).not.toBe(false);
  });

  it('leaves one chart per canvas', () => {
    for (let i = 0; i < 20; i++) drawPricesStepLines(canvas, rows(i, 10));
    expect(Object.keys(Chart.instances)).toHaveLength(1);
  });
});
