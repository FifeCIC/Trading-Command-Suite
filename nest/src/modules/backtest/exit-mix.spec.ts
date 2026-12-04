/**
 * exit-mix.spec.ts — the mix must describe the population it is printed beside.
 *
 * The load-bearing assertion is the SUM. Measured 2026-12-03: an admission filter reduced a movers row
 * to `trades: 12` while its `exitMix` still summed to **29**, so the row read `sl: 22` on twelve
 * trades. Nothing errored; the number was simply about a different population. A sum invariant is the
 * cheapest thing that can catch that, and it catches the reverse defect too — a new engine exit reason
 * that this counter has not learned would make the mix smaller than the trade count.
 */
import { countExitMix, emptyExitMix } from './exit-mix';

describe('countExitMix', () => {
  it('sums to the population size for every reason the engine emits', () => {
    const trades = [
      { exitReason: 'TP' },
      { exitReason: 'TARGET' },
      { exitReason: 'SL' },
      { exitReason: 'TRAIL' },
      { exitReason: 'TIME' },
      { exitReason: 'EOD' },
      { exitReason: 'SESSION' },
    ];
    const mix = countExitMix(trades);
    expect(mix).toEqual({ tp: 2, sl: 1, trail: 1, time: 1, eod: 1, session: 1 });
    expect(Object.values(mix).reduce((a, b) => a + b, 0)).toBe(trades.length);
  });

  it('is case-insensitive — the engine and the live vocabulary differ in case', () => {
    expect(countExitMix([{ exitReason: 'sl' }, { exitReason: 'Sl' }]).sl).toBe(2);
  });

  it('returns a zeroed mix for an empty population, not undefined fields', () => {
    expect(countExitMix([])).toEqual(emptyExitMix());
    expect(Object.keys(countExitMix([])).sort()).toEqual(['eod', 'session', 'sl', 'time', 'tp', 'trail']);
  });

  it('treats a missing reason as uncounted rather than guessing one', () => {
    // The sum then differs from the population — which is the signal the caller reports, not something
    // this function should invent a reason for.
    const mix = countExitMix([{ exitReason: 'SL' }, {}, { exitReason: null }]);
    expect(mix.sl).toBe(1);
    expect(Object.values(mix).reduce((a, b) => a + b, 0)).toBe(1);
  });

  it('canary — the sum invariant FAILS when a reason is unknown, so it is a real assertion', () => {
    // If this ever stopped being true, every other test above would still pass and the guard would be
    // decoration. It is asserted as a negative so the invariant is exercised in the failing direction.
    const mix = countExitReasonUnknown();
    expect(Object.values(mix).reduce((a, b) => a + b, 0)).toBeLessThan(2);
  });

  it('does not mutate its input', () => {
    const trades = [{ exitReason: 'SL' }];
    countExitMix(trades);
    expect(trades[0]).toEqual({ exitReason: 'SL' });
  });
});

/** A mix for a trade whose reason the counter does not know — deliberately uncounted. */
function countExitReasonUnknown() {
  return countExitMix([{ exitReason: 'SL' }, { exitReason: 'SOMETHING_NEW' }]);
}
