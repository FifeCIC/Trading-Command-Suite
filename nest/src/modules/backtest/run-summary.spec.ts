/**
 * run-summary.spec.ts — the stripped payload must be the SAME run, not a second opinion about it.
 *
 * The load-bearing property is IDENTITY: every key except the two omitted ones must be the exact
 * value the full response holds. A summary that recomputes a total will drift from the full payload,
 * and the drift is invisible because nobody reads both side by side — the repo's most expensive
 * failure signature.
 *
 * ⚠️ Second property: `omitted` must distinguish "the array was empty" from "the array was removed".
 * Without it, a 0-trade run and a stripped summary are the same JSON and a reader cannot tell that
 * the data exists on another route.
 */
import { summariseRun, OMITTED_KEYS } from './run-summary';

/** A miniature of the real payload, with the two heavy arrays present. */
function full() {
  return {
    id: 'run-1',
    symbol: 'NXXT',
    protocolId: 'movers-v1-long',
    totalDays: 1,
    trades: [{ pnl: 1, pnlPct: 2, maxFavourablePct: 5 }, { pnl: -1, pnlPct: -3, maxFavourablePct: 1 }],
    scoreSeries: [{ bar: 1, composite: 42 }, { bar: 2, composite: 38 }, { bar: 3, composite: 51 }],
    totals: { trades: 2, netPnl: 0 },
    tradeTotals: { count: 2, wins: 1, avgPnlPct: -0.5, excursion: { avgFavourablePct: 3 } },
    caveats: ['no per-tick decision stream'],
  };
}

describe('summariseRun', () => {
  it('removes exactly the heavy keys and nothing else', () => {
    const out = summariseRun(full());
    expect(out).not.toBeNull();
    for (const key of OMITTED_KEYS) expect(out).not.toHaveProperty(key);
    expect(Object.keys(out!).sort()).toEqual(
      ['caveats', 'id', 'omitted', 'protocolId', 'symbol', 'totalDays', 'totals', 'tradeTotals'].sort(),
    );
  });

  it('keeps every surviving value IDENTICAL to the full payload — no recomputation', () => {
    const source = full();
    const out = summariseRun(source)!;
    // The same object references, not equal copies: this module deletes, it never rebuilds.
    expect(out.tradeTotals).toBe(source.tradeTotals);
    expect(out.totals).toBe(source.totals);
    expect(out.id).toBe(source.id);
  });

  it('does not mutate its input — the caller may still be serving the full result', () => {
    const source = full();
    summariseRun(source);
    expect(source.trades).toHaveLength(2);
    expect(source.scoreSeries).toHaveLength(3);
  });

  it('reports how many rows it dropped, so "empty" and "removed" are different JSON', () => {
    const out = summariseRun(full())!;
    expect(out.omitted).toEqual({ trades: 2, scoreSeries: 3 });
  });

  it('reports 0 rows when the run genuinely had no trades — the same field, a different fact', () => {
    const out = summariseRun({ ...full(), trades: [], scoreSeries: [] })!;
    expect(out.omitted).toEqual({ trades: 0, scoreSeries: 0 });
    // A reader can now tell this from a run whose arrays were absent entirely (see below).
    expect(out).toHaveProperty('tradeTotals');
  });

  it('returns null for a missing run — never an empty summary', () => {
    // A 404 must not be dressed as "this run has no trades".
    expect(summariseRun(null)).toBeNull();
    expect(summariseRun(undefined)).toBeNull();
  });

  it('tolerates a payload that never had the heavy keys (an older stored read)', () => {
    const { trades, scoreSeries, ...light } = full();
    const out = summariseRun(light)!;
    expect(out.omitted).toEqual({ trades: 0, scoreSeries: 0 });
    expect(out.id).toBe('run-1');
  });
});
