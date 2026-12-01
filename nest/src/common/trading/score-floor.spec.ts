/**
 * #1275 — the floor verdict is a REPORTED state, so both directions are asserted.
 *
 * ⚠️ The `null` cases are the ones that matter. `null <= 0` is true in JS, so a naive comparison
 * reports a missing measurement as "every bot is above the floor" — the exact silent-GREEN shape
 * this repo keeps re-finding. Each `unknown` case below fails if that guard is removed.
 */

import { floorVerdict, floorMarginPct } from './score-floor';

describe('floorVerdict (#1275)', () => {
  it('reports AT OR BELOW when the bar sits under the floor', () => {
    expect(floorVerdict(57.14, 0)).toBe('at-or-below-floor');
  });

  it('reports AT OR BELOW when the bar EQUALS the floor — equal trades noise', () => {
    // The measured cliff: floor 8.39, bar 8.0 → −£1,002; bar 8.4 → +£66. Equality is not a pass.
    expect(floorVerdict(8.391608, 8.391608)).toBe('at-or-below-floor');
  });

  it('reports ABOVE when the bar clears the floor', () => {
    expect(floorVerdict(8.391608, 9)).toBe('above-floor');
    expect(floorVerdict(8.391608, 8.4)).toBe('above-floor');
  });

  it('reports UNKNOWN when the floor was never measured — not "above"', () => {
    expect(floorVerdict(null, 9)).toBe('unknown');
    expect(floorVerdict(undefined, 9)).toBe('unknown');
  });

  it('reports UNKNOWN when the bar is absent — not "above"', () => {
    expect(floorVerdict(8.39, null)).toBe('unknown');
    expect(floorVerdict(8.39, undefined)).toBe('unknown');
  });

  it('reports UNKNOWN for non-finite inputs rather than pretending to compare', () => {
    expect(floorVerdict(Number.NaN, 9)).toBe('unknown');
    expect(floorVerdict(8.39, Number.POSITIVE_INFINITY)).toBe('unknown');
  });
});

describe('floorMarginPct (#1275)', () => {
  it('gives the margin in percentage points above the floor', () => {
    expect(floorMarginPct(8.391608, 10)).toBeCloseTo(1.608392, 5);
  });

  it('is negative when the bar is below the floor, so the direction is visible in the number', () => {
    expect(floorMarginPct(57.14, 0)).toBe(-57.14);
  });

  it('is null when nothing was measured — never 0, which would read as "exactly at the floor"', () => {
    expect(floorMarginPct(null, 9)).toBeNull();
    expect(floorMarginPct(8.39, null)).toBeNull();
  });
});
