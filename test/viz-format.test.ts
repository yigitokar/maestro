// Formatting shared by the viz page and widget: the same functions run on the server and, as source
// text (FORMAT_JS), inside both browser scripts.

import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { FORMAT_JS, fmtDur, fmtLost, fmtTok } from '../src/viz-format.js';
import { vizPage } from '../src/viz-page.js';

describe('viz formatting', () => {
  it('fmtDur never shows 60 seconds or 60 minutes and has an hours form', () => {
    expect(fmtDur(850)).toBe('850 ms');
    expect(fmtDur(4200)).toBe('4.2 s');
    expect(fmtDur(59_600)).toBe('1 min 00 s');
    expect(fmtDur(187_000)).toBe('3 min 07 s');
    expect(fmtDur(3_599_700)).toBe('1 h 00 min');
    expect(fmtDur(7_500_000)).toBe('2 h 05 min');
    expect(fmtDur(Number.NaN)).toBe('–');
    expect(fmtDur(-5)).toBe('0 ms');
  });

  it('fmtTok never shows 1000k', () => {
    expect(fmtTok(950)).toBe('950');
    expect(fmtTok(9500)).toBe('9.5k');
    expect(fmtTok(9996)).toBe('10k');
    expect(fmtTok(250_000)).toBe('250k');
    expect(fmtTok(999_500)).toBe('1.00M');
    expect(fmtTok(2_500_000)).toBe('2.50M');
  });

  it('fmtLost says what a result is missing, and nothing when it is complete', () => {
    expect(fmtLost(3, 3, 0, 0)).toBe('');
    expect(fmtLost(3, 2, 1, 0)).toBe('The result may be incomplete: 1 of 3 agents has no result.');
    expect(fmtLost(3, 3, 0, 1)).toBe(
      'The result may be incomplete: 1 parallel()/pipeline() slot was dropped.',
    );
    expect(fmtLost(5, 3, 2, 2)).toBe(
      'The result may be incomplete: 2 of 5 agents have no result and 2 parallel()/pipeline() slots were dropped.',
    );
    expect(fmtLost(3, 0, 3, 0)).toBe('No agent succeeded (0 of 3).');
    expect(fmtLost(0, 0, 0, 2)).toBe('No agent ran: 2 parallel()/pipeline() slots were dropped.');
  });

  it('FORMAT_JS is the same functions as standalone script source, embedded in the page', () => {
    const ctx = vm.createContext({});
    vm.runInContext(FORMAT_JS, ctx);
    expect(vm.runInContext('fmtDur(59600) + "|" + fmtTok(999500)', ctx)).toBe('1 min 00 s|1.00M');
    expect(vm.runInContext('fmtLost(3, 0, 3, 0)', ctx)).toBe(fmtLost(3, 0, 3, 0));
    expect(vizPage({ mode: 'live', runId: 'r' })).toContain('function fmtDur(');
  });
});
