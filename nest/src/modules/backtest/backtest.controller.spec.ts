import { BadRequestException, NotFoundException } from '@nestjs/common';
import { BacktestController } from './backtest.controller';

/**
 * backtest.controller.spec.ts — a MISSING RUN IS A 404, not `200 { error }`.
 *
 * WHY THIS EXISTS (measured 2026-10-27)
 * --------------------------------------
 * `GET /api/backtest/results/:runId`, `/equity/:runId` and `/replay/:runId` all answered
 * **HTTP 200** with `{error: 'Run not found'}`. Every reader that branches on the transport result saw
 * SUCCESS, so a deleted run rendered as a run whose every field was `undefined` — the page showed
 * "Accepted baseline — undefine" over a table of dashes. That is the "plausible output, no error"
 * defect at the transport layer, and it is invisible in a unit test of the service because the service
 * was honest; only the controller lied.
 *
 * The three routes are asserted together because they share the defect: fixing one and leaving a
 * sibling returning 200 is how the next reader concludes that 200-with-error is the convention.
 */

function controllerWith(service: Record<string, unknown>) {
  return new BacktestController(
    service as never,
    {} as never,
    {} as never,
    {} as never,
  );
}

describe('BacktestController — stop-sweep population (#1365)', () => {
  /** A trade carrying the stamp columns; `null` means the run predates them. */
  const tr = (admissionStatus, selectionKept) => ({
    entryDate: '2026-11-11T15:35:00.000Z',
    maxAdversePct: -5,
    pnlPct: 2,
    admissionStatus,
    selectionKept,
  });

  it('defaults to the engine population and reports it beside the run size', async () => {
    const c = controllerWith({ getResult: async () => ({ trades: [tr('admitted', true), tr('cap', true)] }) });
    const r = await c.stopSweep({ runId: 'r', candidates: [5] });
    expect(r.population).toBe('all');
    expect(r.populationTrades).toBe(2);
    expect(r.runTrades).toBe(2);
  });

  it('screens only the ADMITTED trades when asked, so the screen answers for the bot', async () => {
    const c = controllerWith({ getResult: async () => ({ trades: [tr('admitted', true), tr('cap', true), tr('cooldown', true)] }) });
    const r = await c.stopSweep({ runId: 'r', candidates: [5], population: 'admitted' });
    expect(r.populationTrades).toBe(1);
    expect(r.runTrades).toBe(3);
    expect(r.measured).toBe(1);
  });

  it('screens only the KEPT trades when asked', async () => {
    const c = controllerWith({ getResult: async () => ({ trades: [tr(null, true), tr(null, false)] }) });
    const r = await c.stopSweep({ runId: 'r', candidates: [5], population: 'kept' });
    expect(r.populationTrades).toBe(1);
  });

  it('⚠️ REFUSES a filtered sweep on an unstamped run instead of returning zero rows', async () => {
    // Zero rows reads as "no trade would have been stopped", which is the opposite of "this run
    // predates the stamps". A 400 names the reason so the caller fixes the request.
    const c = controllerWith({ getResult: async () => ({ trades: [tr(null, null), tr(null, null)] }) });
    await expect(c.stopSweep({ runId: 'r', candidates: [5], population: 'admitted' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('still allows the ALL population on an unstamped run — that is what the screen always did', async () => {
    const c = controllerWith({ getResult: async () => ({ trades: [tr(null, null)] }) });
    const r = await c.stopSweep({ runId: 'r', candidates: [5], population: 'all' });
    expect(r.populationTrades).toBe(1);
  });
});

describe('BacktestController — a missing run is 404', () => {
  it('results/:runId throws NotFound for an unknown id and returns the run when present', async () => {
    const run = { id: 'abc', symbol: 'BTC' };
    const missing = controllerWith({ getResult: () => Promise.resolve(null) });
    await expect(missing.getResult('abc')).rejects.toBeInstanceOf(NotFoundException);

    const present = controllerWith({ getResult: () => Promise.resolve(run) });
    await expect(present.getResult('abc')).resolves.toBe(run);
  });

  it('replay/:runId throws NotFound for an unknown id', async () => {
    const missing = controllerWith({ getReplay: () => Promise.resolve(null) });
    await expect(missing.getReplay('abc')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('equity/:runId throws NotFound when the service answers with its `{ error }` sentinel', async () => {
    const missing = controllerWith({
      getEquityCurve: () => Promise.resolve({ error: 'Run not found' }),
    });
    await expect(missing.getEquityCurve('abc')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('equity/:runId still returns a real curve unchanged', async () => {
    const curve = { equity: [{ time: '2026-10-01T00:00:00Z', equity: 1 }] };
    const present = controllerWith({ getEquityCurve: () => Promise.resolve(curve) });
    await expect(present.getEquityCurve('abc')).resolves.toBe(curve);
  });
});

/**
 * ⚠️ ONE WINDOW IS A VALID REQUEST (measured 2026-10-27, on the running app).
 *
 * The A/B tab always sends its own pair as window 1, because its totals table reads that measurement.
 * The route used to reject a single window with 400 — and the client ALSO posted a bare array instead
 * of `{ windows }`, so every call it did make failed too. Both failures landed on screen as `—` and
 * `…` placeholders, which read as "nothing was measured" and looked exactly like data.
 *
 * These two cases pin the contract the UI depends on: the measurement is returned for one window, and
 * the verdict for one window is `cannot-judge` WITH a reason — not a refusal, and not a pass.
 */
describe('BacktestController — repeat-check accepts one window', () => {
  const bars = (n: number, value: number) =>
    Array.from({ length: n }, (_, i) => ({
      time: 1_789_000_000 + i * 900,
      signalPct: value,
      opportunityPct: value * 2,
      opportunityScore: value * 10,
      opportunityMax: 100,
    }));

  function withRuns(aSeries: unknown, bSeries: unknown) {
    return controllerWith({
      getResult: (id: string) =>
        Promise.resolve({
          id,
          protocolId: 'btc-speed-v1-long',
          scoreSeries: id === 'aaa' ? aSeries : bSeries,
        }),
    });
  }

  it('returns the measurement for a single window and says why it cannot judge', async () => {
    const c = withRuns(bars(30, 40), bars(30, 45));
    const out = await c.repeatCheck({ windows: [{ aId: 'aaa', bId: 'bbb', label: 'w1' }] });

    expect(out.windows).toHaveLength(1);
    expect(out.windows[0].blocked).toBeUndefined();
    expect(out.windows[0].bars).toBe(30);
    expect(out.windows[0].scores.signal.sumA).toBe(1200);
    expect(out.windows[0].scores.signal.sumB).toBe(1350);
    expect(out.windows[0].scores.signal.delta).toBe(150);
    expect(out.verdict).toBe('cannot-judge');
    expect(out.reason).toMatch(/two windows/);
  });

  it('rejects the empty body the server would otherwise answer with a fake verdict', async () => {
    const c = withRuns(bars(30, 40), bars(30, 45));
    await expect(c.repeatCheck({})).rejects.toBeInstanceOf(BadRequestException);
    // A bare array deserialises to an object with no `windows`, so this is the shape the client sent.
    await expect(c.repeatCheck([{ aId: 'aaa', bId: 'bbb' }] as never)).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });
});

/**
 * ── THE DATASET PICKER'S QUERY COUNT IS THE PAGE'S FIRST PAINT (2026-12-04) ──────────────────────
 * `GET /api/backtest/movers-datasets` answered in **27,756 ms** on a cold call, and the page sat on
 * its loading skeleton for the whole of it. The cause was one `marketBar.findMany` **per dataset
 * group** — fifteen round trips over one table for bars that one query per timeframe returns.
 *
 * ⚠️ A REGRESSION HERE IS SILENT AND EXPENSIVE. Restoring a per-group query changes no value in the
 * response, so nothing fails, no test notices, and the page simply takes 28 s again. So the assertion
 * is on the NUMBER OF QUERIES, not only on the numbers — and it is paired with a value assertion so a
 * "fix" that issues one query and returns nothing cannot pass either.
 */
describe('BacktestController — movers-datasets batches its bars (#1330)', () => {
  const at = (iso: string) => new Date(iso);

  function withDatasets(opts: {
    periods: Array<{ name: string; timeframe: string; fromDate: Date; toDate: Date; symbolId: string }>;
    symbols: Array<{ id: string; ticker: string }>;
    bars: Array<{ symbolId: string; timestamp: Date; high: number; low: number; close: number }>;
  }) {
    const barCalls: Array<{ where: { symbolId: { in: string[] }; timeframe: string; timestamp: { gte: Date; lte: Date } } }> = [];
    const prisma = {
      backtestPeriod: { findMany: async () => opts.periods.map((p) => ({ ...p, note: null })) },
      symbol: { findMany: async () => opts.symbols },
      marketBar: {
        findMany: async (args: (typeof barCalls)[number]) => {
          barCalls.push(args);
          const w = args.where;
          return opts.bars
            .filter(
              (b) =>
                w.symbolId.in.includes(b.symbolId) &&
                b.timestamp.getTime() >= w.timestamp.gte.getTime() &&
                b.timestamp.getTime() <= w.timestamp.lte.getTime(),
            )
            .sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime());
        },
      },
    };
    const c = new BacktestController(
      {} as never, {} as never, prisma as never, {} as never, {} as never, {} as never,
    );
    return { c, barCalls };
  }

  /** Two days sharing `1m`, and AAA is in BOTH — the case where the old code queried twice. */
  const twoDaysOneTimeframe = {
    periods: [
      { name: 'movers-winners-2026-11-11', timeframe: '1m', fromDate: at('2026-11-10T00:00:00Z'), toDate: at('2026-11-11T23:59:00Z'), symbolId: 'sA' },
      { name: 'movers-winners-2026-11-11', timeframe: '1m', fromDate: at('2026-11-10T00:00:00Z'), toDate: at('2026-11-11T23:59:00Z'), symbolId: 'sB' },
      { name: 'movers-losers-2026-11-12', timeframe: '1m', fromDate: at('2026-11-11T00:00:00Z'), toDate: at('2026-11-12T23:59:00Z'), symbolId: 'sA' },
      { name: 'movers-losers-2026-11-12', timeframe: '1m', fromDate: at('2026-11-11T00:00:00Z'), toDate: at('2026-11-12T23:59:00Z'), symbolId: 'sC' },
    ],
    symbols: [
      { id: 'sA', ticker: 'AAA' },
      { id: 'sB', ticker: 'BBB' },
      { id: 'sC', ticker: 'CCC' },
    ],
    bars: [
      { symbolId: 'sA', timestamp: at('2026-11-10T20:00:00Z'), high: 101, low: 99, close: 100 },
      { symbolId: 'sA', timestamp: at('2026-11-11T15:00:00Z'), high: 121, low: 119, close: 120 },
      { symbolId: 'sA', timestamp: at('2026-11-11T16:00:00Z'), high: 132, low: 129, close: 130 },
      { symbolId: 'sA', timestamp: at('2026-11-11T20:00:00Z'), high: 111, low: 109, close: 110 },
      { symbolId: 'sA', timestamp: at('2026-11-12T15:00:00Z'), high: 100, low: 98, close: 99 },
      { symbolId: 'sB', timestamp: at('2026-11-10T20:00:00Z'), high: 51, low: 49, close: 50 },
      { symbolId: 'sB', timestamp: at('2026-11-11T15:00:00Z'), high: 61, low: 59, close: 60 },
      { symbolId: 'sC', timestamp: at('2026-11-11T20:00:00Z'), high: 202, low: 198, close: 200 },
      { symbolId: 'sC', timestamp: at('2026-11-12T15:00:00Z'), high: 181, low: 179, close: 180 },
    ],
  };

  it('issues ONE bar query for two days sharing a timeframe, and still measures both', async () => {
    const { c, barCalls } = withDatasets(twoDaysOneTimeframe);
    const out = await c.getMoversDatasets('15:30');

    // The guard: two groups, one query. A per-group regression makes this 2 and nothing else fails.
    expect(barCalls).toHaveLength(1);
    expect(barCalls[0].where.symbolId.in.sort()).toEqual(['sA', 'sB', 'sC']);
    expect(out.datasets).toHaveLength(2);

    const winners = out.datasets.find((d) => d.name === 'movers-winners-2026-11-11') as never as {
      symbolMovesAtCutoff: Record<string, number | null>;
      symbolMoves: Record<string, number | null>;
    };
    // The cutoff move is the 15:00 close against the previous session's close: 120/100 and 60/50.
    expect(winners.symbolMovesAtCutoff.AAA).toBeCloseTo(20, 6);
    expect(winners.symbolMovesAtCutoff.BBB).toBeCloseTo(20, 6);
    // …and the peak is the day's HIGH, which for AAA is 3½ hours AFTER the cutoff: 132/100.
    expect(winners.symbolMoves.AAA).toBeCloseTo(32, 6);

    const losers = out.datasets.find((d) => d.name === 'movers-losers-2026-11-12') as never as {
      symbolMovesAtCutoff: Record<string, number | null>;
    };
    // AAA's previous close here is the 11-11 bar (110), NOT the 100 the winners day measured from.
    expect(losers.symbolMovesAtCutoff.AAA).toBeCloseTo((99 / 110 - 1) * 100, 6);
    expect(losers.symbolMovesAtCutoff.CCC).toBeCloseTo(-10, 6);
  });

  it('issues one query PER TIMEFRAME — a daily list is never served from minute bars', async () => {
    const mixed = {
      ...twoDaysOneTimeframe,
      periods: twoDaysOneTimeframe.periods.map((p) =>
        p.name === 'movers-losers-2026-11-12' ? { ...p, timeframe: '1d' } : p,
      ),
    };
    const { c, barCalls } = withDatasets(mixed);
    await c.getMoversDatasets('15:30');

    expect(barCalls).toHaveLength(2);
    expect(barCalls.map((b) => b.where.timeframe).sort()).toEqual(['1d', '1m']);
  });
});
