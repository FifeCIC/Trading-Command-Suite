import { Controller, Post, Get, Delete, Param, Body, Query, BadRequestException, NotFoundException, HttpException, Patch } from '@nestjs/common';
import {
  ScoreBar,
  RepeatWindowResult,
  RepeatVerdict,
  measureWindow,
  multiWindowVerdict,
} from './score-maths';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { BacktestService } from './backtest.service';
import { stopSweep } from './score-maths';
import { summariseRun } from './run-summary';
import { BacktestPeriodService } from './backtest-period.service';
import type { CreatePeriodInput } from './backtest-period.service';
import { buildSettingsInventory } from './settings-inventory';
import { PrismaService } from '../../database/prisma.service';
import { SettingsResolverService } from '../../common/settings/settings-resolver.service';
import type { BacktestRunRequest } from './backtest.service';
import { SelectionRunService } from './selection-run.service';
// #1341 — the best result per test, so the page can ask before a run as well as after one.
import { BestRunService } from './best-run.service';
// #1335 — the parity register: the same data the build gate checks, so the page cannot drift from it.
import { PARITY_REGISTER, paritySummary } from '../../common/trading/parity-register';
import type { SelectionRunRequest } from './selection-run.service';
// #1319 — ONE parser for "which day is this movers list a screen of", shared by the list endpoint and
// the run so the page can never offer a dataset the run would refuse.
import { parseMoversDatasetName } from './movers-dataset';
// Peak % change reached on a dataset's answer day, per symbol — shown in the dataset table.
import { peakChangeOnDay } from './peak-change';
import { moveSoFarPct, parseCutoffUtc } from './selection-ranking';
import { LongRunning } from '../../common/decorators/long-running.decorator';

/**
 * Backtest Controller — Historical Strategy Validation
 * ======================================================
 * CANONICAL ROLE (2026-07-29): Analytics, not scoring. Compares
 * strategy performance against benchmarks using historical data.
 *
 * NOT a scoring pipeline — does not evaluate directives or produce
 * trade signals. Reads from MarketBar 1d data and TradeRecord tables.
 *
 * Endpoints:
 *   GET  /api/backtest/datasets    — available pre-loaded datasets
 *   POST /api/backtest/run         — run a backtest
 *   GET  /api/backtest/runs        — list past runs
 *   GET  /api/backtest/benchmark   — compare strategy vs buy-and-hold
 *
 * @see #497 — handoff 2026-07-29-scoring-paths-audit-497.md (central docs store)
 */

@ApiTags('backtest')
@Controller('backtest')
export class BacktestController {
  constructor(
    private readonly backtestService: BacktestService,
    private readonly periods: BacktestPeriodService,
    private readonly prisma: PrismaService,
    private readonly settingsResolver: SettingsResolverService,
    private readonly selectionRun: SelectionRunService,
    // #1341 — the best result per test, read before a run as well as after one.
    private readonly bestRun: BestRunService,
  ) {}

  @Get('datasets')
  @ApiOperation({ summary: 'List available pre-loaded backtest datasets' })
  @ApiOkResponse({ description: 'Array of dataset metadata' })
  async getDatasets() {
    return this.backtestService.getDatasets();
  }

  /**
   * ── THE MOVERS PAGE'S ENTIRE DATASET LIST (#1319, reshaped 2026-11-19) ─────────────────────────
   *
   * Only datasets that NAME a day (`movers-{winners|losers}-YYYY-MM-DD`) are offered, because that is
   * the only shape this strategy can be measured on. Everything else is returned in `excluded` WITH a
   * reason — `dev-window-v1` covers 42 sessions and belongs to a different question, so showing it in
   * a "which day?" picker would invite a run that silently ranks symbols on days they were never
   * movers.
   *
   * ⚠️ The parse lives in `movers-dataset.ts` and is used by BOTH this endpoint and the run. A second
   * copy in the page would be the copy that goes stale the first time the convention changes.
   *
   * ⚠️ Each dataset's SYMBOLS are returned, not just a count. The owner's question was "what symbols
   * does this list hold?", and answering it needs the names — a count tells a reader nothing about
   * whether the list is the kind of thing the strategy trades.
   */
  @Get('movers-datasets')
  @ApiOperation({ summary: 'List only the day-scoped movers datasets, with their symbols' })
  @ApiOkResponse({ description: 'datasets: the offered ones. excluded: what was not, and why.' })
  async getMoversDatasets(@Query('cutoffUtc') cutoffUtc?: string) {
    /**
     * ── TWO DIFFERENT MOVES, AND THE PAGE WAS SHOWING ONLY THE MORE FLATTERING ONE ────────────────
     * Decided 2026-11-27, after the owner read a 1903.2% figure on the 11 Nov row and remembered the
     * same name reading around 401%. Both numbers are right, and they measure different things:
     *
     *   PEAK  — the day's high against the previous session's close (`peakChangeOnDay`). 11 Nov's peak
     *           was a 3.74 high at 19:00, which is **3½ hours after the 15:30 screen time**. 1903.2%.
     *   CUTOFF — the close of the last bar at or before the cutoff, same denominator. That is the
     *           number the RANKER sorts on, and it was 0.99 → 430.3%.
     *
     * The list showed the peak under a bare percentage, so the page displayed a move 4.4× larger than
     * the one the strategy could act on, with nothing saying so. `symbolMovesAtCutoff` is computed with
     * `moveSoFarPct` — the SAME function the ranker uses — so the preview cannot drift from the ranking
     * it is previewing. `symbolMoves` keeps its meaning (peak) because it answers the other question:
     * how far the name eventually ran.
     */
    let cutoffMinute = 15 * 60 + 30;
    if (cutoffUtc) {
      try {
        cutoffMinute = parseCutoffUtc(cutoffUtc);
      } catch {
        // A malformed cutoff falls back to the page's default rather than failing the whole list: this
        // endpoint is a picker, and refusing to list any day over an unreadable clock helps nobody.
        cutoffMinute = 15 * 60 + 30;
      }
    }
    const periods = await this.prisma.backtestPeriod.findMany({
      select: {
        name: true,
        timeframe: true,
        fromDate: true,
        toDate: true,
        note: true,
        symbolId: true,
      },
      orderBy: { name: 'asc' },
    });

    const symbolIds = [...new Set(periods.map((p) => p.symbolId))];
    const symbols = symbolIds.length
      ? await this.prisma.symbol.findMany({
        where: { id: { in: symbolIds } },
        select: { id: true, ticker: true },
      })
      : [];
    const tickerById = new Map(symbols.map((s) => [s.id, s.ticker]));

    const groups = new Map<string, Array<(typeof periods)[number]>>();
    for (const p of periods) {
      if (!groups.has(p.name)) groups.set(p.name, []);
      groups.get(p.name)!.push(p);
    }

    const datasets: Array<Record<string, unknown>> = [];
    const excluded: Array<{ name: string; reason: string }> = [];

    /**
     * ── ONE BAR QUERY PER TIMEFRAME, NOT ONE PER DATASET (2026-12-04) ────────────────────────────
     * Measured: this route answered in **27,756 ms** on a cold call, then 5,016 ms, then 1,738 ms —
     * and the page sat on its loading skeleton for the whole first figure, which reads as a broken
     * page (#1330 already made the wait visible; this makes it short). The cause was the loop below
     * issuing a separate `marketBar.findMany` **per dataset group**: fifteen round trips over one
     * table for bars that a single query per timeframe returns.
     *
     * ⚠️ THE RESULT IS UNCHANGED, and the reason is that the batching only widens the WHERE clause.
     * Each group still reads its own `[fromMs, toMs]` window and its own symbols, filtered in memory
     * from the shared result — the same predicate the per-group query applied. So `previousClose`,
     * the answer-day bars and the cutoff move are computed from exactly the rows they were before.
     * The classification pass (which groups are offered, and why the rest are not) is hoisted, not
     * changed, so `excluded` keeps its order and its reasons.
     */
    const metas: Array<{
      name: string;
      rows: Array<(typeof periods)[number]>;
      answerDate: string;
      side: 'winners' | 'losers';
      timeframe: string;
      fromMs: number;
      toMs: number;
    }> = [];

    for (const [name, rows] of groups) {
      const decl = parseMoversDatasetName(name);
      if (!decl.value) {
        excluded.push({ name, reason: decl.reason });
        continue;
      }
      const timeframes = [...new Set(rows.map((r) => r.timeframe))];
      if (timeframes.length > 1) {
        excluded.push({
          name,
          reason: `the group mixes timeframes (${timeframes.join(', ')}); a ranking needs one`,
        });
        continue;
      }
      metas.push({
        name,
        rows,
        answerDate: decl.value.answerDate,
        side: decl.value.side,
        timeframe: timeframes[0],
        fromMs: Math.min(...rows.map((r) => r.fromDate.getTime())),
        toMs: Math.max(...rows.map((r) => r.toDate.getTime())),
      });
    }

    const barsByTimeframe = new Map<
      string,
      Array<{ symbolId: string; timestamp: Date; high: number; low: number; close: number }>
    >();
    for (const timeframe of new Set(metas.map((m) => m.timeframe))) {
      const inWindow = metas.filter((m) => m.timeframe === timeframe);
      barsByTimeframe.set(
        timeframe,
        await this.prisma.marketBar.findMany({
          where: {
            symbolId: { in: [...new Set(inWindow.flatMap((m) => m.rows.map((r) => r.symbolId)))] },
            timeframe,
            // The union of every window in this timeframe; each group narrows it back to its own.
            timestamp: {
              gte: new Date(Math.min(...inWindow.map((m) => m.fromMs))),
              lte: new Date(Math.max(...inWindow.map((m) => m.toMs))),
            },
          },
          select: { symbolId: true, timestamp: true, high: true, low: true, close: true },
          orderBy: { timestamp: 'asc' },
        }),
      );
    }

    for (const meta of metas) {
      const { name, rows, answerDate, side: datasetSide, timeframe, fromMs, toMs } = meta;

      // Highest % change REACHED on the answer day, per symbol. The dataset carried only tickers, so
      // the page had no move to show beside a name. Convention (see `peak-change.ts`): previous
      // session's close as the denominator, the day's HIGH as "reached".
      const symbolIds = rows.map((r) => r.symbolId);
      const groupSymbols = new Set(symbolIds);
      const bars = (barsByTimeframe.get(timeframe) ?? []).filter(
        (b) => groupSymbols.has(b.symbolId) && b.timestamp.getTime() >= fromMs && b.timestamp.getTime() <= toMs,
      );
      const seriesBySymbol = new Map<string, Array<{ at: string; date: string; high: number; low: number; close: number }>>();
      for (const b of bars) {
        const arr = seriesBySymbol.get(b.symbolId) ?? [];
        // `at` is kept for the cutoff move; `date` alone is enough for the peak.
        arr.push({ at: b.timestamp.toISOString(), date: b.timestamp.toISOString().slice(0, 10), high: b.high, low: b.low, close: b.close });
        seriesBySymbol.set(b.symbolId, arr);
      }
      const symbolMoves: Record<string, number | null> = {};
      const symbolMovesAtCutoff: Record<string, number | null> = {};
      for (const r of rows) {
        const ticker = tickerById.get(r.symbolId);
        if (!ticker) continue;
        const series = seriesBySymbol.get(r.symbolId) ?? [];
        let previousClose: number | null = null;
        const answerBars: Array<{ high: number; low: number; close: number }> = [];
        const answerRankBars: Array<{ timestamp: string; close: number }> = [];
        for (const s of series) {
          if (s.date < answerDate) previousClose = s.close;
          else if (s.date === answerDate) {
            answerBars.push({ high: s.high, low: s.low, close: s.close });
            answerRankBars.push({ timestamp: s.at, close: s.close });
          }
        }
        symbolMoves[ticker] = peakChangeOnDay(answerBars, previousClose, datasetSide).peakPct;
        // ⚠️ The canonical ranker function, not a second implementation of the same subtraction.
        symbolMovesAtCutoff[ticker] = moveSoFarPct(answerRankBars, previousClose, cutoffMinute).movePct;
      }

      /**
       * ⚠️ ORDERED BY THE MOVE THE RANKER WILL USE, NOT ALPHABETICALLY (2026-11-27).
       * This was `rows.map(...).sort()` — plain alphabetical — so the page's "Symbol 1…Symbol 5" columns
       * were the first five tickers by spelling. The owner read a 1903% mover sitting under "Symbol 5"
       * and reasonably asked whether the top-N pick ignored it. It did not; the column order was
       * arbitrary and the header implied a rank it never had.
       *
       * The order below is the RANKER'S: largest move first for `winners`, most negative first for
       * `losers`, unmeasured names last. It is the same ordering `rankCandidates()` applies, so column 1
       * is the name `TRADE THE TOP = 1` would take whenever it clears the floor.
       */
      const ordered = rows
        .map((r) => tickerById.get(r.symbolId))
        .filter((t): t is string => !!t)
        .sort((a, b) => {
          const ma = symbolMovesAtCutoff[a];
          const mb = symbolMovesAtCutoff[b];
          const aMeasured = typeof ma === 'number';
          const bMeasured = typeof mb === 'number';
          if (!aMeasured && !bMeasured) return a.localeCompare(b);
          if (!aMeasured) return 1;
          if (!bMeasured) return -1;
          return datasetSide === 'winners' ? (mb as number) - (ma as number) : (ma as number) - (mb as number);
        });

      datasets.push({
        name,
        answerDate,
        side: datasetSide,
        symbols: ordered,
        symbolMoves,
        symbolMovesAtCutoff,
        cutoffUtc: `${String(Math.floor(cutoffMinute / 60)).padStart(2, '0')}:${String(cutoffMinute % 60).padStart(2, '0')}`,
        timeframe,
        from: new Date(fromMs).toISOString(),
        to: new Date(toMs).toISOString(),
        note: rows.find((r) => r.note)?.note ?? null,
      });
    }

    datasets.sort((a, b) => String(a.answerDate).localeCompare(String(b.answerDate)));
    return { datasets, excluded };
  }

  /**
   * #1319 — a strategy that chooses its instrument each day.
   *
   * ⚠️ A SEPARATE ROUTE FROM `/run` ON PURPOSE. `run()` resolves exactly ONE symbol from a
   * `periodId` (and `backtest_period.symbolId` is singular), so a ranked strategy — "trade the top 3
   * of today's 10 candidates" — cannot be expressed through it. This route ranks, then calls `run()`
   * per selected symbol: one engine, one answer to "would the protocol have entered here?".
   *
   * ⚠️ `cutoffUtc` is not a convenience. Ranking on a day's full move and counting trades from the
   * open scores the strategy against the answer key. The ranking reads bars at or before the cutoff
   * ONLY, and entries before it are dropped.
   *
   * ⚠️ ONE DATASET IS ONE DAY. The day comes from the dataset's own name — its warm-up sessions are
   * never reported as results. A name that carries no day is a 400, not a guess.
   *
   * Long-running for the same reason as `/run`: it runs the engine once per selected symbol.
   */
  @LongRunning(600_000)
  @Post('selection-run')
  @ApiOperation({ summary: 'Run a ranked-selection backtest on one movers day (top N of its list)' })
  async runSelection(@Body() body: SelectionRunRequest) {
    try {
      return await this.selectionRun.runSelection(body);
    } catch (err) {
      if (err instanceof HttpException) throw err;
      const message = err instanceof Error ? err.message : String(err);
      // A failure must be a failure — see the comment on `/run` above.
      throw new BadRequestException(message || 'Selection backtest failed');
    }
  }

  /**
   * #1341 — THE BEST RESULT EVER RECORDED FOR A TEST, across every scope.
   *
   * ⚠️ A reader needs this BEFORE a run as well as after one: "am I about to beat the record, or am I
   * improving a deviation?" is the question the record exists to answer, and asking it only after a
   * run means every run is already measured against nothing.
   */
  @Get('best')
  @ApiOperation({ summary: 'The best recorded result per test, best first (#1341)' })
  async best(
    @Query('scope') scope?: string,
  ) {
    const SCOPES = ['movers-selection', 'protocol-backtest'] as const;
    const wanted = SCOPES.filter((s) => !scope || s === scope);
    if (scope && wanted.length === 0) {
      // An unknown scope must REFUSE, not return an empty list that reads as "no records yet".
      throw new BadRequestException(
        `Unknown scope "${scope}". Known scopes: ${SCOPES.join(', ')}.`,
      );
    }
    const scopes = await Promise.all(wanted.map(async (s) => ({
      scope: s,
      records: await this.bestRun.list(s),
    })));
    return { scopes };
  }

  /**
   * #1335 / #1345 — WHAT A RUN CANNOT REPRODUCE OF LIVE.
   *
   * ⚠️ A READ OF THE REGISTER, NOT A COMPUTATION. The mechanisms are declared once in
   * `common/trading/parity-register.ts` and checked against the source by
   * `validate-parity-register.cjs` on every build. An endpoint that re-derived the list would be the
   * second copy this repo keeps paying for.
   *
   * ⚠️ ONE HONESTY FIELD: `summary.outcomeGaps` counts mechanisms that move money and are NOT shared
   * verbatim. It is the number a reader should carry away from a profitable run, so it is computed here
   * rather than left to the page.
   */
  @Get('parity')
  @ApiOperation({ summary: 'Every mechanism that changes a trade outcome, and whether the engine shares it with live' })
  async parity() {
    return {
      summary: paritySummary(),
      rows: PARITY_REGISTER,
    };
  }

  /**
   * #1328 — the previous runs of a selection test. Read by the page's "previous tests" list and by
   * the delta on the stat tiles (which arrives on the run response itself).
   */
  @Get('selection-history')
  @ApiOperation({ summary: 'Previous runs of a movers test, by profile key / protocol / dataset (#1328)' })
  async selectionHistory(
    @Query('profileKey') profileKey?: string,
    @Query('protocolId') protocolId?: string,
    @Query('datasetName') datasetName?: string,
    @Query('limit') limit?: string,
  ) {
    return this.selectionRun.history({
      profileKey,
      protocolId,
      datasetName,
      limit: limit ? parseInt(limit, 10) : undefined,
    });
  }

  // ⚠️ A backtest scores ONE BAR AT A TIME and legitimately takes minutes (#1139). The global 30 s
  // request deadline returned 504 mid-run, so a real window could never produce a result — measured
  // 2026-10-26. 600 s matches the page's own client timeout, and covers the measured 298 s frozen-window run with headroom; if a run exceeds it, the client already
  // tells the reader the run may still be stored (see the page's timed-out guard).
  @LongRunning(600_000)
  @Post('run')
  @ApiOperation({ summary: 'Run backtest for a symbol over N days' })
  @ApiOkResponse({ description: 'Backtest result with entry signals and stats' })
  async run(@Body() body: BacktestRunRequest) {
    try {
      return await this.backtestService.run(body);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // ⚠️ A FAILURE MUST BE A FAILURE. This used to `return { error: true, message }`, which Nest
      // sends as **HTTP 201 Created** — so the browser saw SUCCESS, read `data.id` as undefined and
      // rendered nothing, while the API had answered correctly. Measured 2026-09-23: clicking “Run
      // Backtest” posted a valid request, received
      // `201 {"error":true,"message":"Backtest requires protocolId for canonical META.Stack scoring."}`
      // and the page showed NO error, because there was no HTTP error to show. It was reported it
      // as “the button does not work”, which is exactly what it looked like from outside.
      throw new BadRequestException(
        message || 'Backtest failed — check symbol, days range, or data availability',
      );
    }
  }

  /**
   * ⚠️ THE SUMMARY IS PART OF THE INDEX, NOT DECORATION (2026-12-03). This route returns every trade
   * of a stored run with its `maxFavourablePct` / `maxAdversePct` / `exitReason` / `barsHeld`, and
   * nothing above it said so: the docblock below is about the 404 contract, and a search for
   * *"backtest trades"* therefore did not return it. Measured cost of that omission: seven throwaway
   * Prisma scripts were written to reach data this handler already returns.
   * `validate-api-routes.cjs --find` reads this line, so the sentence is functional.
   */
  @ApiOperation({
    summary:
      'Every trade of one stored run — entry/exit prices and instants, P/L, exit reason, and the ' +
      'excursion (maxFavourablePct worst-case maxAdversePct) the position showed while open',
  })
  @Get('results/:runId')
  async getResult(@Param('runId') runId: string) {
    const result = await this.backtestService.getResult(runId);
    /**
     * ⚠️ A MISSING RUN IS 404, NOT `200 { error }`. Measured 2026-10-27: the old shape returned HTTP
     * 200 with `{error: 'Run not found'}`, so every reader that branches on the HTTP result saw
     * SUCCESS and rendered a run whose every field was `undefined` — and the deleted-baseline path
     * then showed "Accepted baseline — undefine" instead of "this run no longer exists".
     * A 200 carrying an error is the "plausible output, no error" defect at the transport layer.
     *
     * ── DECISION (2026-10-27, primary) ──
     * WHAT:      a missing run answers 404 on results/equity/replay — asserted by backtest.controller.spec.ts.
     * WHY:      the service was honest and only the controller lied, so a service test could not see it.
     * INSTEAD OF: keeping `200 { error }` and branching on the body — that convention is what made a
     *            deleted run render as a fabricated table of dashes.
     * REVERSE BY: returning the `{ error }` sentinel again and updating the three frontend readers
     *            (`RunComparisonPanels.useRun`, `BacktestPage.resultQuery`, `ReplayPlayer`).
     * REGISTER:  docs/SETTLED-DECISIONS.md row 94
     * GUARD:     nest/src/modules/backtest/backtest.controller.spec.ts
     */
    if (!result) throw new NotFoundException(`no stored backtest run "${runId}"`);
    return result;
  }

  /**
   * ── THE SAME RUN, 95% SMALLER (2026-12-03) ─────────────────────────────────────────────────────
   * Measured on `52e77b84` (63 trades): the full payload is **70.0 KB**, of which `scoreSeries` is
   * 43.6 KB and `trades` 21.6 KB, while `tradeTotals` — which already carries wins, average P/L, the
   * excursion and the per-exit breakdown — is **0.9 KB**. A summary therefore costs 3.4 KB.
   *
   * ⚠️ A SEPARATE ROUTE, NOT `?summary=1`, because a flag that changes a response's shape is invisible
   * in a URL and in a cached call. The path says which payload you get.
   * ⚠️ It is DERIVED from the full result (`summariseRun` deletes keys), so the two can never disagree
   * about a number — the failure mode of computing totals twice.
   */
  @ApiOperation({
    summary:
      'One stored run WITHOUT its per-bar score series or per-trade rows — totals, tradeTotals ' +
      '(wins, average P/L, excursion, per-exit breakdown), caveats and the omitted row counts. ' +
      'About 95% smaller than results/:runId',
  })
  @Get('run-summary/:runId')
  async getRunSummary(@Param('runId') runId: string) {
    const result = await this.backtestService.getResult(runId);
    if (!result) throw new NotFoundException(`no stored backtest run "${runId}"`);
    return summariseRun(result as unknown as Record<string, unknown>);
  }

  /**
   * POST /api/backtest/repeat-check — "does this change repeat on other windows?"
   *
   * WHY THIS ENDPOINT EXISTS (requirement, 2026-10-27): *"I see huge potential for agentic AI to use
   * it … Agentic AI will be able to make adjustments. Re-test, and keep doing that over and over again
   * for a set period or target a significant level of improvement."*
   *
   * A tuning loop is adjust → re-test → DECIDE, and the decision maths used to live only in the browser.
   * An agent would have had to re-derive totals, deltas and "did it repeat" from 399 KB payloads — a
   * second implementation that would drift from the UI's. The maths is now `score-maths.ts`, this route
   * serves it, and the A/B tab CALLS IT rather than computing.
   *
   * Body: `{ windows: [{ aId, bId, label? }] }` — one entry per window. **One window is accepted** so a
   * caller can obtain the measurement for a single A→B pair (that is what the A/B tab's diff table
   * reads); the verdict for a single window is `cannot-judge` with the reason "a repeat needs at least
   * two windows", which is honest rather than a request rejection. Two or more windows is what actually
   * answers "did it repeat".
   * Returns per-window measurements (bars, Δ Σ signal %, capacity per side, up/down/same) plus one
   * verdict with the counts. A window that cannot be measured comes back with `blocked` + `reason`,
   * never silently dropped: "cannot judge" is a result and "we looked at fewer windows than you think"
   * must be visible.
   *
   * ⚠️ REJECTING ONE WINDOW WAS A DEFECT (measured 2026-10-27, on the running app). The client's A/B tab
   * always includes its own pair as window 1, and it did not post at all until a second window existed —
   * so the diff table rendered `A total —`, `Δ —`, `…` as though nothing had been measured. The request
   * shape was also wrong (a bare array), so every call that DID fire returned 400. Both failures were
   * silent placeholders on screen. A caller should be able to ask for one window's measurement.
   */
  /**
   * ── STOP SWEEP (2026-10-29) ─────────────────────────────────────────────────────────────────────
   * *"is the stop too distant?"* answered from the excursions a run recorded. Returns one row per
   * candidate stop distance; see `score-maths.stopSweep` for what each column means and — importantly —
   * for the two ways this is NOT a re-simulation.
   *
   * ⚠️ IT IS AN ENDPOINT AND NOT A PANEL CALCULATION. A sweep is arithmetic a reader must be able to
   * reach without a browser (the tuning loop this repo is built around), and `src/core/backtest-totals.js`
   * forbids a second implementation in the client. The panel POSTs here.
   */
  @Post('stop-sweep')
  @ApiOperation({
    summary:
      'Screen candidate stop distances against a stored run’s recorded excursions — optionally only over ' +
      'the trades a filter admitted (#1365), so the answer is about a population the bot could trade',
  })
  async stopSweep(@Body() body: { runId?: string; candidates?: unknown; population?: unknown }) {
    if (!body?.runId) throw new BadRequestException('runId is required');
    const asked = Array.isArray(body.candidates) ? body.candidates.map(Number) : [];
    const candidates = asked.length
      ? asked
      : [0.25, 0.5, 0.75, 1, 1.5, 2, 3, 5];
    if (candidates.length > 20) throw new BadRequestException('at most 20 candidate stops per sweep');
    if (candidates.some((c) => !Number.isFinite(c) || c <= 0)) {
      throw new BadRequestException('every candidate stop must be a positive percentage of price');
    }

    const run = await this.backtestService.getResult(body.runId);
    if (!run) throw new NotFoundException(`Run ${body.runId} does not exist`);

    const trades = run.trades ?? [];
    /**
     * ── WHICH POPULATION TO SCREEN (#1365) ────────────────────────────────────────────────────────
     * A selection run stores the ENGINE's trades and stamps each with what admitted it. Screening the
     * default `all` population answers "what would every signal have done"; screening `admitted` answers
     * "what would the bot have earned" — and only the second is a question about a live account.
     *
     * ⚠️ AN UNSTAMPED RUN CANNOT ANSWER `admitted`, AND MUST SAY SO RATHER THAN RETURN ZERO ROWS. Zero
     * rows reads as "no trade would have been stopped", which is the opposite of "this run predates the
     * stamps". Refused with a 400 naming the reason, so a caller fixes the request instead of trusting a
     * confident empty result.
     */
    const population = body.population === 'admitted' ? 'admitted' : body.population === 'kept' ? 'kept' : 'all';
    const unstamped = trades.filter((t) => t.selectionKept === null || t.selectionKept === undefined).length;
    if (population !== 'all' && unstamped === trades.length && trades.length > 0) {
      throw new BadRequestException(
        `this run's trades carry no filter stamps (stored before 2026-12-04 or made by a plain /run), so ` +
          `population "${population}" cannot be resolved. Re-run the selection to stamp it, or omit "population".`,
      );
    }
    const screened =
      population === 'admitted'
        ? trades.filter((t) => t.admissionStatus === 'admitted')
        : population === 'kept'
          ? trades.filter((t) => t.selectionKept === true)
          : trades;
    const withExcursion = screened.filter((t) => t.maxAdversePct != null);
    return {
      runId: body.runId,
      population,
      /** The population screened and the run's total, so a filtered sweep cannot look like all of it. */
      populationTrades: screened.length,
      runTrades: trades.length,
      /** Trades the screen could use. */
      measured: withExcursion.length,
      /** Trades with no excursion — a run made before 2026-10-29. NOT a zero, an absence. */
      unmeasured: screened.length - withExcursion.length,
      rows: stopSweep(screened, candidates),
      /**
       * Said in the payload so a reader cannot mistake the net column for a measurement: the screen
       * assumes a tighter stop changes ONLY the trades whose excursion reached it.
       */
      basis:
        'first-order screen — for each candidate it asks which trades’ recorded adverse excursion would have '
        + 'fired it, and what those trades would then have realised at −candidate. It cannot see the path a '
        + 'surviving trade took. Use a re-run with `stopPlan` for the exact answer.',
    };
  }

  /**
   * ── NEWS PREVIEW (2026-10-30) ──────────────────────────────────────────────────────────────────
   * Requirement: *"when we make selections in [the news control] the panel should tell us what
   * records there actually are for the symbol and the selected period, what news actually applies and
   * will be part of the backtest?"*
   *
   * ⚠️ THE CONTROL IS OTHERWISE UNFALSIFIABLE. `exclude` is the default, and when `newsArticle` holds
   * no rows for the symbol the exclusion filter finds nothing and the run is **identical** to `none` —
   * so a reader choosing "skip news days" gets no warning that the choice did nothing. This endpoint
   * answers the question before the run instead of after it.
   *
   * ⚠️ `datesWouldExclude` IS MEASURED FROM THE BARS' OWN DATE RANGE, not from the requested window,
   * because that is what the engine uses. A preview computed from different bounds would promise a
   * filter the run does not apply.
   */
  @Get('news-preview')
  @ApiOperation({ summary: 'What news records exist for this symbol and window, and what a run would apply' })
  async newsPreview(
      @Query('symbol') symbol?: string,
      @Query('timeframe') timeframe?: string,
      @Query('from') from?: string,
      @Query('to') to?: string,
    ) {
      if (!symbol) throw new BadRequestException('symbol is required');
      const ticker = String(symbol).toUpperCase();

      /**
       * ⚠️ THE PREVIEW MUST USE THE RUN'S OWN BOUNDS. Asked with no window it answers for the whole
       * stored history, which is not what the run will measure — measured 2026-10-30: VIX 5m holds 5
       * articles across Jan–Oct, but only 1 of them falls inside `dev-window-v1` (Sep 9 – Oct 20). A
       * preview that said "5" for a window that will apply one would be worse than no preview.
       */
      const fromD = from ? new Date(from) : null;
      const toD = to ? new Date(to) : null;
      const explicit = fromD && toD && !Number.isNaN(fromD.getTime()) && !Number.isNaN(toD.getTime());
      const range = explicit ? { from: fromD, to: toD } : await this.backtestService.windowInstants({ timeframe });

    if (!range) {
      return {
        symbol: ticker,
        available: false,
        reason: 'no bars are stored for this symbol, so there is no window to preview news against',
      };
    }

    const rows = await this.backtestService.newsForSymbol(ticker, range.from, range.to);
    const byImpact: Record<string, number> = {};
    const dates = new Set<string>();
    for (const r of rows) {
      byImpact[r.impact] = (byImpact[r.impact] ?? 0) + 1;
      dates.add(r.date);
    }

    return {
      symbol: ticker,
      available: true,
      window: { from: range.from.toISOString(), to: range.to.toISOString() },
      /** Whether the window came from the caller (the selected period) or the whole stored history. */
      windowBasis: explicit ? 'selected-window' : 'whole-stored-history',
      /** Articles in the window. 0 is a real answer and changes the meaning of the control. */
      articles: rows.length,
      distinctDates: dates.size,
      byImpact,
      /** The first few dates, so a reader can see they are real rather than a count. */
      sampleDates: [...dates].sort().slice(0, 8),
      /**
       * ⚠️ THE HEADLINE THE PANEL MUST SHOW. With zero articles, `exclude` and `none` produce the same
       * run — the control is inert, and saying so is more useful than letting the reader believe they
       * filtered something.
       */
      excludesAnything: rows.length > 0,
      note: rows.length > 0
        ? `${rows.length} article(s) on ${dates.size} date(s) fall inside this window; "skip news-day bars" will drop those dates.`
        : 'No news records exist for this symbol in this window, so the news choice has NO EFFECT on the run — '
          + 'exclude, include and news-only all measure the same bars. Import news on the relevant data page first.',
    };
  }

  @Post('repeat-check')
  @ApiOperation({ summary: 'Measure an A→B change on one or more windows, and say whether it repeats' })
  async repeatCheck(
    @Body() body: { windows?: Array<{ aId?: string; bId?: string; label?: string }> },
  ) {
    const asked = Array.isArray(body?.windows) ? body.windows : [];
    if (!asked.length) {
      throw new BadRequestException(
        'body must be { windows: [{ aId, bId }] } — a bare array is not a body, and at least one window is required',
      );
    }
    if (asked.length > 10) {
      throw new BadRequestException('at most 10 windows per check');
    }

    const measured: RepeatWindowResult[] = [];
    for (const [i, w] of asked.entries()) {
      if (!w?.aId || !w?.bId) {
        measured.push({
          label: w?.label ?? `window ${i + 1}`,
          aId: w?.aId ?? '',
          bId: w?.bId ?? '',
          blocked: 'no-scores',
          reason: 'both run ids are required',
        });
        continue;
      }
      const [a, b] = await Promise.all([
        this.backtestService.getResult(w.aId),
        this.backtestService.getResult(w.bId),
      ]);
      const aSeries = (a as { scoreSeries?: ScoreBar[] } | null)?.scoreSeries ?? null;
      const bSeries = (b as { scoreSeries?: ScoreBar[] } | null)?.scoreSeries ?? null;
      const missingRun = !a || !b;
      measured.push(
        missingRun
          ? {
              label: w.label ?? `window ${i + 1}`,
              aId: w.aId,
              bId: w.bId,
              blocked: 'no-scores',
              reason: `${!a ? w.aId : w.bId} is not a stored run`,
            }
          : measureWindow({
              aId: w.aId,
              bId: w.bId,
              label: w.label ?? (a?.measuredPeriod?.name ?? a?.period ?? `window ${i + 1}`),
              aSeries,
              bSeries,
            }),
      );
    }

    const verdict: RepeatVerdict = multiWindowVerdict(measured);
    return {
      verdict: verdict.verdict,
      reason: verdict.reason,
      counted: verdict.counted,
      windows: measured,
      /** What `deltaSignalSum` is the difference OF, so a caller cannot read it as anything else. */
      signal: 'sum of signalPct across the bars both runs share, per window',
    };
  }

  @Get('summary/:symbol')
  async getSummary(@Param('symbol') symbol: string) {
    return this.backtestService.getSummary(symbol);
  }

  @Get('protocol/:protocolId')
  async listProtocolRuns(@Param('protocolId') protocolId: string, @Query('limit') limit?: string) {
    return this.backtestService.listProtocolRuns(protocolId, limit ? parseInt(limit, 10) : 20);
  }

  @Get('chart-data')
  @ApiOperation({ summary: 'Get chart-ready data with bars, signals, and indicators' })
  async getChartData(
    @Query('symbol') symbol: string,
    @Query('timeframe') timeframe?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('protocolId') protocolId?: string,
  ) {
    return this.backtestService.getChartData(symbol, timeframe || '1d', from, to, protocolId);
  }

  /**
   * ⚠️ `@LongRunning` IS NOT OPTIONAL HERE (#1140). This loops `await this.run(...)` once per grid
   * cell — a 5×5 default grid is **25 full backtests**, and ONE of those measured 298 s on the
   * frozen development window. On the 30 s default it did not return a partial answer, it returned
   * 504 with the grid half-computed and nothing stored.
   *
   * 30 min covers the default grid on a normal window. A finer grid or a 730-day window will still
   * exceed it, and the interceptor now WARNS at 80% naming this route rather than dying silently.
   * The real fix for an unbounded grid is a queued run with a polled status (the follow-up on
   * #1140), not a bigger number here.
   */
  @LongRunning(1_800_000)
  @Post('optimize')
  @ApiOperation({ summary: 'Grid search — optimize SL/TP parameters across a range' })
  async optimize(@Body() body: {
    symbol: string;
    days?: number;
    protocolId?: string;
    slRange?: { min: number; max: number; step: number };
    tpRange?: { min: number; max: number; step: number };
  }) {
    return this.backtestService.optimize(body);
  }

  /**
   * ⚠️ `@LongRunning` required (#1140): this calls `optimize()` — itself a 25-run grid — and then
   * RE-RUNS the training window with the winning params plus the out-of-sample test window. So it is
   * more than 2× the work of `optimize`, on the LONGER windows it defaults to (train 730 d, test
   * 365 d). 60 min is deliberately double `optimize`'s deadline because the work is more than double
   * and the windows are longer.
   */
  @LongRunning(3_600_000)
  @Post('walk-forward')
  @ApiOperation({ summary: 'Walk-forward — optimize on train period, validate on test period' })
  async walkForward(@Body() body: {
    symbol: string;
    trainDays?: number;
    testDays?: number;
    protocolId?: string;
    slRange?: { min: number; max: number; step: number };
    tpRange?: { min: number; max: number; step: number };
  }) {
    return this.backtestService.walkForward(body);
  }

  @Get('walk-forward-survivors')
  @ApiOperation({
    summary: 'Walk-forward survivors — ranked by OUT-of-sample, with the in-sample figure beside it (#1201)',
  })
  async walkForwardSurvivors() {
    return this.backtestService.walkForwardSurvivors();
  }

  @Get('data-inventory')
  @ApiOperation({ summary: 'Comprehensive market bar inventory — all symbols with bar counts, date ranges, providers, and backtest run stats' })
  async dataInventory(@Query('fresh') fresh?: string) {
    // `?fresh=1` bypasses the 60-second memo (see `getDataInventory`) — for a caller that has just
    // imported bars and wants the new rows now.
    return this.backtestService.getDataInventory({ fresh: fresh === '1' || fresh === 'true' });
  }

  /**
   * GET /api/backtest/settings-inventory — EVERY knob an operator could change, and whether a RUN
   * honours it (#1136).
   *
   * ⚠️ WHY THIS IS AN ENDPOINT AND NOT A HARDCODED LIST IN THE PAGE. `applied` is a claim about the
   * engine, and a claim in a JSX file cannot be checked. Here it comes from
   * `settings-inventory.ts`, whose declared maps are driven by `settings-inventory.spec.ts` against
   * the real `mergeBotConfig()` and against `backtest.service.ts` itself — so if the engine stops
   * reading `slPct`, or starts reading `minComposite`, the build goes red instead of the page going
   * quietly wrong.
   *
   * Read-only by design: this lists and judges, it edits nothing. Editing from the Lab is #1133.
   */
  @Get('settings-inventory')
  @ApiOperation({ summary: 'Every configurable knob, with whether a backtest run honours it (#1136)' })
  async settingsInventory(
    @Query('protocolId') protocolId?: string,
    @Query('botId') botId?: string,
  ) {
    const [settings, bot, protocolRow] = await Promise.all([
      this.settingsResolver.getAll().catch(() => []),
      botId
        ? this.prisma.tradingStrategy.findUnique({ where: { id: botId } }).catch(() => null)
        : Promise.resolve(null),
      // ⚠️ `protocol` BY SLUG, not `scoring_strategy`. Verified 2026-10-22 with `db-schema.cjs`:
      // `scoring_strategy` has NO `slug` column (it keys on `protocolId`), so a `findFirst({ where:
      // { slug } })` against it would have thrown on every request. `protocol.slug` is unique, and
      // it is what the Lab holds as `protocolId`.
      protocolId
        ? this.prisma.protocol.findUnique({ where: { slug: protocolId } }).catch(() => null)
        : Promise.resolve(null),
    ]);

    // Truthiness for `active`: it is a `tinyint(1)` and arrives as 0/1. Everything else is passed
    // through as stored — no derived fields are invented here.
    const protocol = protocolRow
      ? {
        ...(protocolRow as Record<string, unknown>),
        active: Boolean((protocolRow as Record<string, unknown>).active),
      }
      : null;

    // `getAll()` returns declared settings with { key, label, value, source, ... } — the registry is
    // the canonical list, so its rows are passed through rather than re-declared here.
    const inventory = buildSettingsInventory({
      settings: (settings as Array<Record<string, unknown>>) ?? [],
      bot: (bot as Record<string, unknown> | null) ?? null,
      protocol: protocol as Record<string, unknown> | null,
    });

    return {
      note:
        'applied: "honoured" = a backtest run reads it. "reported-only" = echoed into the result so a '
        + 'run can say which configuration it measured, but it decides nothing. "ignored" = it exists '
        + 'and does nothing inside a run, whatever the surface implies.',
      ...inventory,
    };
  }

  /**
   * GET /api/backtest/timeframe-coverage — which timeframes a symbol can ACTUALLY be scored at
   * inside a window. Answers "is this choice usable?" BEFORE the run rather than after it fails.
   * `minBars` should be the same `windowSize` the client will send to `/api/replay/run`.
   */
  @Get('timeframe-coverage')
  @ApiOperation({ summary: 'Bar counts per timeframe for one symbol in a window — marks each usable/not (#1128)' })
  async timeframeCoverage(
    @Query('symbol') symbol: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('minBars') minBars?: string,
  ) {
    if (!symbol) {
      throw new BadRequestException('symbol is required — coverage is meaningless without one');
    }
    return this.backtestService.getTimeframeCoverage(
      symbol,
      from,
      to,
      minBars ? parseInt(minBars, 10) : undefined,
    );
  }

  /** List all persisted backtest runs */
  @Get('runs')
  async listRuns(
    @Query('symbol') symbol?: string,
    @Query('protocolId') protocolId?: string,
    @Query('limit') limit?: string,
  ) {
    return this.backtestService.listAllRuns({
      symbol,
      protocolId,
      limit: limit ? parseInt(limit, 10) : 50,
    });
  }

  /** Compare multiple runs side-by-side */
  @Post('runs/compare')
  async compareRuns(@Body() body: { runIds: string[] }) {
    if (!body.runIds?.length) return { error: 'runIds array is required' };
    return this.backtestService.compareRuns(body.runIds);
  }

  /** Delete a backtest run */
  @Delete('runs/:runId')
  async deleteRun(@Param('runId') runId: string) {
    return this.backtestService.deleteRun(runId);
  }

  // ══════════════════════════════════════════════════════════════════════════════════════════
  // Backtest EXPERIMENTS (#1144) — the record of a tuning loop, so a series of runs is auditable.
  //
  // ⚠️ WHY THIS IS A ROUTE AND NOT A FRONTEND CONCEPT. The project's goal is *"agentic AI will be able
  // to make adjustments. Re-test, and keep doing that over and over"* — and an agent cannot group runs
  // it produced unless the grouping is server-side. `POST /run` with `experimentId` assigns the
  // iteration; these routes create, list and close the attempt.
  //
  // ⚠️ NO DELETE. An abandoned attempt keeps its runs; deleting it would destroy the evidence that the
  // avenue was tried, which is what the next agent needs before repeating it.
  // ══════════════════════════════════════════════════════════════════════════════════════════

  @Post('experiments')
  @ApiOperation({ summary: 'Open a tuning experiment (a loop) for a protocol (#1144)' })
  async createExperiment(
    @Body() body: { protocolId?: string; label?: string; goal?: string; windowLabel?: string; createdBy?: string },
  ) {
    try {
      return await this.backtestService.createExperiment(body ?? {});
    } catch (err) {
      throw new BadRequestException((err as Error).message);
    }
  }

  @Get('experiments')
  @ApiOperation({ summary: 'List tuning experiments, newest first (#1144)' })
  async listExperiments(@Query('protocolId') protocolId?: string) {
    return { experiments: await this.backtestService.listExperiments(protocolId) };
  }

  /** One experiment and every run in it, ordered by iteration — the audit trail of a single attempt. */
  @Get('experiments/:id')
  async getExperiment(@Param('id') id: string) {
    const experiment = await this.backtestService.getExperiment(id);
    // ⚠️ 404, never `200 { error }` — the same rule as `results/:runId` (register row 94).
    if (!experiment) throw new NotFoundException(`no backtest experiment "${id}"`);
    return experiment;
  }

  /** Close a loop: running | stopped | accepted | abandoned. `goal` and the window are NOT editable. */
  @Patch('experiments/:id')
  async setExperimentStatus(@Param('id') id: string, @Body() body: { status?: string }) {
    if (!body?.status) throw new BadRequestException('body must be { status } — one of running, stopped, accepted, abandoned');
    try {
      return await this.backtestService.setExperimentStatus(id, body.status);
    } catch (err) {
      throw new BadRequestException((err as Error).message);
    }
  }

  // ══════════════════════════════════════════════════════════════════════════════════════════
  // Backtest PERIODS (#986) — a named, noted window you capture once and reuse.
  //
  // ⚠️ ROUTE ORDER MATTERS: 'periods/import' and 'periods/:id/import' are declared BEFORE the
  // bare 'periods/:id' GET so Nest cannot match the literal segment 'import' as an id. The repo has
  // a route-order guard for this class (`nest/src/common/route-order.spec.ts`) because a shadowed
  // literal route answers 404 with no clue why.
  // ══════════════════════════════════════════════════════════════════════════════════════════

  /**
   * The list to pick from. ⚠️ `barCount: null` means NEVER IMPORTED; `0` means the window is
   * EMPTY. `runs` says how many backtests already measured this period.
   */
  @Get('periods')
  @ApiOperation({ summary: 'List stored backtest periods (named windows) for reuse (#986)' })
  async listPeriods(@Query('symbol') symbol?: string, @Query('limit') limit?: string) {
    return this.periods.list({ symbol, limit: limit ? parseInt(limit, 10) : undefined });
  }

  /**
   * Capture a window as an object: name + note + from/to (+ symbol/timeframe).
   * Does not fetch anything — defining a period and filling it are separate acts.
   */
  @Post('periods')
  @ApiOperation({ summary: 'Create a named, noted backtest period (#986)' })
  async createPeriod(@Body() body: CreatePeriodInput) {
    return this.periods.create(body);
  }

  /**
   * Create AND import in one call — the manual capture tool's single action.
   *
   * ⚠️ Returns `outcome`, and `no-bars` / `provider-unavailable` are NOT successes. HTTP 200 is
   * correct because the query genuinely succeeded, but `inserted` is 0 and `findings[]` say why.
   * Callers MUST branch on `outcome`, never on the status code alone.
   */
  @Post('periods/import')
  @ApiOperation({ summary: 'Create a period AND import its bars in one call (#986)' })
  async createAndImport(@Body() body: CreatePeriodInput & { import?: boolean }) {
    const period = await this.periods.create(body);
    // `import` defaults to TRUE here: this endpoint exists so the manual capture is one action, and
    // a default of false would let a capture look complete while holding no bars at all.
    if (body.import === false) return { period, import: null };
    return { period, import: await this.periods.importBars(period.id) };
  }

  /** Re-run the import for an existing period. A second run MUST report `inserted: 0`. */
  @Post('periods/:id/import')
  @ApiOperation({ summary: 'Import (or re-import) the bars for a stored period — idempotent (#986)' })
  async importPeriodBars(@Param('id') id: string) {
    return this.periods.importBars(id);
  }

  /** What `MarketBar` ACTUALLY holds for this window now, versus what was requested. */
  @Get('periods/:id/coverage')
  @ApiOperation({ summary: 'Bar coverage for a period — present rows, actual span, providers (#986)' })
  async periodCoverage(@Param('id') id: string) {
    return this.periods.coverage(id);
  }

  @Get('periods/:id')
  @ApiOperation({ summary: 'One stored period with its coverage and the runs that used it (#986)' })
  async getPeriod(@Param('id') id: string) {
    return this.periods.get(id);
  }

  /** Rename or re-note. The WINDOW is not editable — a measured window is evidence, not a draft. */
  @Patch('periods/:id')
  @ApiOperation({ summary: 'Rename or re-note a period (#986)' })
  async updatePeriod(@Param('id') id: string, @Body() body: { name?: string; note?: string | null }) {
    return this.periods.update(id, body);
  }

  /**
   * Delete a period. Refused while runs reference it unless `cascade: true` — see the service.
   * ⚠️ The BARS are retained: they belong to the symbol, not to this label.
   */
  @Delete('periods/:id')
  @ApiOperation({ summary: 'Delete a period (bars retained; runs must be unlinked on purpose) (#986)' })
  async deletePeriod(@Param('id') id: string, @Query('cascade') cascade?: string) {
    return this.periods.remove(id, { cascade: cascade === 'true' });
  }

  /** Equity curve + drawdown for a run */
  @Get('equity/:runId')
  @ApiOperation({ summary: 'Get equity curve and drawdown data for a backtest run' })
  async getEquityCurve(@Param('runId') runId: string) {
    const curve = await this.backtestService.getEquityCurve(runId);
    // `getEquityCurve` signals absence in the payload (`{ error }`); the HTTP status must agree with
    // it, or a caller that checks only the response status renders an empty curve as a real one.
    if (curve && typeof curve === 'object' && 'error' in curve) {
      throw new NotFoundException(`no stored backtest run "${runId}"`);
    }
    return curve;
  }

  /**
   * #819 — the replay payload: the run's trades in order, the bars they sit on, and an explicit
   * `caveats[]` naming what the run cannot show (no per-tick decision stream, no stored SL/TP,
   * pre-fix runs whose timestamps are all midnight). Read-only.
   */
  @Get('replay/:runId')
  @ApiOperation({ summary: 'Get a backtest run as a replayable trade list + bar timeline (#819)' })
  async getReplay(@Param('runId') runId: string) {
    const replay = await this.backtestService.getReplay(runId);
    // Same rule as results/:runId — a deleted run must not answer 200 (see the note there).
    if (!replay) throw new NotFoundException(`no stored backtest run "${runId}"`);
    return replay;
  }

  /**
   * Per-directive coverage: backtest every directive individually.
   *
   * 🛑 **NO `@LongRunning`, AND THAT IS A MEASUREMENT — not an oversight (#1140).**
   * I first decorated this route at 900 s by counting the loop's shape: 144 registered directives
   * × 365 days of bars "must be minutes". Measured 2026-11-13 instead:
   *
   *   POST /api/backtest/coverage { symbol: GER40, days: 365, timeframe: 1d }
   *   → HTTP 201 in **1.16 s**, 144 directives tested, 236 bars used
   *
   * The count was wrong about the cost because the service bounds the work itself:
   * `take: days + 30` caps the bar load at ~395 rows regardless of timeframe, and each directive
   * evaluation is cheap. So this route is fast, and a 900 s deadline here would be an over-applied
   * override — which this repo's own decorator docblock warns "is indistinguishable from no
   * timeout". Leaving it on the 30 s default keeps the hang guard sharp on a route that the tuning
   * loop calls repeatedly.
   *
   * ⚠️ If this ever DOES take minutes, the interceptor now warns at 80% naming this route. Take
   * that warning as the instruction to re-measure — do not add the decorator back on the strength
   * of the loop count.
   */
  @Post('coverage')
  @ApiOperation({ summary: 'Run every directive individually against historical data and report per-directive performance' })
  @ApiOperation({ summary: 'Run every directive individually against historical data and report per-directive performance' })
  async directiveCoverage(@Body() body: { symbol: string; days?: number; timeframe?: string }) {
    return this.backtestService.runDirectiveCoverage(body);
  }

  /**
   * GET /api/backtest/directive-audit — full directive performance audit.
   * Supports single symbol (?symbol=XAUUSD) or cross-symbol (?symbols=XAUUSD,EURUSD).
   * Includes protocol impact analysis and saves to trend storage.
   */
  @Get('directive-audit')
  async directiveAudit(
    @Query('symbol') symbol?: string,
    @Query('symbols') symbols?: string,
    @Query('days') days?: string,
  ) {
    const lookback = days ? parseInt(days, 10) : 365;
    const tickers = symbols
      ? symbols.split(',').map(s => s.trim().toUpperCase()).filter(Boolean)
      : [(symbol || 'XAUUSD').toUpperCase()];

    // ── Build protocol→directive map for impact analysis ──
    const protocolImpact = new Map<string, string[]>(); // directiveId → protocol slugs
    try {
      if (this.prisma.isAvailable) {
        const entries = await this.prisma.protocolDirectiveEntry.findMany({
          include: { group: { include: { protocol: { select: { slug: true } } } } },
        });
        for (const e of entries) {
          const slug = e.group?.protocol?.slug;
          if (!slug) continue;
          if (!protocolImpact.has(e.directiveId)) protocolImpact.set(e.directiveId, []);
          if (!protocolImpact.get(e.directiveId)!.includes(slug)) {
            protocolImpact.get(e.directiveId)!.push(slug);
          }
        }
      }
    } catch { /* DB may not have protocol tables */ }

    // ── Run audit per symbol ──
    const perSymbol: any[] = [];
    for (const ticker of tickers) {
      const raw = await this.backtestService.runDirectiveCoverage({
        symbol: ticker, days: lookback, timeframe: '1d',
      });
      if ((raw as any).error) { perSymbol.push({ symbol: ticker, error: (raw as any).error }); continue; }

      const results = (raw as any).results || [];
      const withSignals = results.filter((r: any) => !r.error && r.signals >= 3);
      const top = withSignals.filter((r: any) => r.winRate10d > 55).sort((a: any, b: any) => b.winRate10d - a.winRate10d);
      const refine = withSignals.filter((r: any) => r.winRate10d >= 45 && r.winRate10d <= 55);
      const stub = withSignals.filter((r: any) => r.winRate10d < 45);
      const noSignals = results.filter((r: any) => !r.error && r.signals < 3);

      const mapResult = (r: any) => ({
        directiveId: r.directiveId, name: r.name, signals: r.signals,
        winRate5d: r.winRate5d, avgReturn5d: r.avgReturn5d,
        winRate10d: r.winRate10d, avgReturn10d: r.avgReturn10d,
        protocols: protocolImpact.get(r.directiveId) || [],
      });

      perSymbol.push({
        symbol: ticker,
        days: lookback,
        summary: { totalDirectives: results.length, withSignals: withSignals.length, top: top.length, refine: refine.length, stub: stub.length, noSignals: noSignals.length },
        top: top.map(mapResult),
        refine: refine.map(mapResult),
        stub: stub.map(mapResult),
        noSignals: noSignals.map((r: any) => ({ directiveId: r.directiveId, name: r.name, protocols: protocolImpact.get(r.directiveId) || [] })),
      });
    }

    // ── Save to trend storage ──
    try {
      if (this.prisma.isAvailable && perSymbol.length > 0 && !perSymbol[0].error) {
        const s = perSymbol[0].summary;
        await this.prisma.directiveAuditRun.create({
          data: {
            symbol: tickers.join(','),
            days: lookback,
            topCount: s.top,
            refineCount: s.refine,
            stubCount: s.stub,
            noDataCount: s.noSignals,
            results: perSymbol,
          },
        });
      }
    } catch { /* non-critical */ }

    return {
      symbols: tickers,
      days: lookback,
      generatedAt: new Date().toISOString(),
      perSymbol,
    };
  }

  /**
   * GET /api/backtest/directive-audit/history — past audit runs for trend analysis.
   */
  @Get('directive-audit/history')
  async auditHistory(@Query('symbol') symbol?: string, @Query('limit') limit?: string) {
    if (!this.prisma.isAvailable) return { runs: [] };
    const take = Math.min(parseInt(limit || '10', 10) || 10, 50);
    try {
      const where: any = {};
      if (symbol) where.symbol = { contains: symbol.toUpperCase() };
      const runs = await this.prisma.directiveAuditRun.findMany({
        where, orderBy: { runAt: 'desc' }, take,
      });
      return {
        runs: runs.map((r: any) => ({
          id: r.id, symbol: r.symbol, days: r.days,
          topCount: r.topCount, refineCount: r.refineCount, stubCount: r.stubCount, noDataCount: r.noDataCount,
          runAt: r.runAt,
        })),
      };
    } catch { return { runs: [] }; }
  }

  // ── Benchmark Comparison ──────────────────────────────

  @Get('benchmark')
  @ApiOperation({ summary: 'Compare strategy returns against buy-and-hold benchmark' })
  async benchmark(
    @Query('symbol') symbol: string,
    @Query('days') days?: string,
  ) {
    const lookbackDays = days ? parseInt(days, 10) : 90;
    if (!symbol) return { error: 'symbol query parameter is required' };

    if (!this.prisma.isAvailable) {
      return { error: 'Database unavailable for benchmark comparison' };
    }

    try {
      // Fetch 1d bars for the lookback period
      const bars = await this.prisma.marketBar.findMany({
        where: {
          symbol: { ticker: symbol.toUpperCase() },
          timeframe: '1d',
        },
        orderBy: { timestamp: 'desc' },
        take: lookbackDays + 5,
      });

      if (!bars || bars.length < 5) {
        return { error: `Insufficient daily bar data for ${symbol} (need 5+, have ${bars?.length || 0})` };
      }

      bars.sort((a: any, b: any) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());

      const firstBar = bars[0];
      const lastBar = bars[bars.length - 1];
      const firstPrice = firstBar.close;
      const lastPrice = lastBar.close;

      // Buy-and-hold return
      const bhReturnPct = ((lastPrice - firstPrice) / firstPrice) * 100;
      const bhReturn = bhReturnPct;

      // Max drawdown for buy-and-hold
      let peak = firstPrice;
      let maxDrawdownPct = 0;
      for (const bar of bars) {
        if (bar.close > peak) peak = bar.close;
        const dd = ((bar.close - peak) / peak) * 100;
        if (dd < maxDrawdownPct) maxDrawdownPct = dd;
      }

      // Get strategy trades for this symbol
      let strategyReturn = 0;
      let strategyWinRate = 0;
      let strategyTrades = 0;
      try {
        const trades = await this.prisma.trade.findMany({
          where: { symbol: symbol.toUpperCase(), status: 'closed' },
          orderBy: { openedAt: 'asc' },
          take: 200,
        });
        if (trades && trades.length > 0) {
          strategyTrades = trades.length;
          const wins = trades.filter((t: any) => (t.pnl || 0) > 0).length;
          strategyWinRate = Math.round((wins / trades.length) * 10000) / 100;
          strategyReturn = trades.reduce((sum: number, t: any) => sum + (t.pnl || 0), 0);
        }
      } catch { /* no trades yet */ }

      const alpha = strategyReturn - bhReturnPct;
      const outperformed = strategyReturn > bhReturnPct;

      return {
        symbol: symbol.toUpperCase(),
        period: `${bars.length} trading days (${firstBar.timestamp} → ${lastBar.timestamp})`,
        benchmark: {
          name: 'Buy & Hold',
          startPrice: Math.round(firstPrice * 100) / 100,
          endPrice: Math.round(lastPrice * 100) / 100,
          returnPct: Math.round(bhReturn * 100) / 100,
          maxDrawdownPct: Math.round(maxDrawdownPct * 100) / 100,
        },
        strategy: {
          trades: strategyTrades,
          winRate: strategyWinRate,
          totalPnl: Math.round(strategyReturn * 100) / 100,
        },
        comparison: {
          alpha: Math.round(alpha * 100) / 100,
          outperformed,
          verdict: outperformed
            ? `Strategy beat buy-and-hold by ${Math.abs(alpha).toFixed(2)}%`
            : `Buy-and-hold beat strategy by ${Math.abs(alpha).toFixed(2)}%`,
        },
        timestamp: new Date().toISOString(),
      };
    } catch (err) {
      return { error: `Benchmark comparison failed: ${(err as Error).message}` };
    }
  }
}

