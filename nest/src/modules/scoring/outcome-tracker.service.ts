import { Injectable, Logger, Optional } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../../database/prisma.service';
import { SystemLogService } from '../system/log.service';
// ⚠️ SINGLE SOURCE for cadence→duration. See validate-timeframe-sources.cjs.
//
// A private `timeframeToMilliseconds()` used to live at the bottom of this file. It was a
// DERIVED parser (`/^(\d+)(m|h|d)$/i`) and disagreed with the requirement in two measured ways:
//   - `1w`  -> 3600000 (ONE HOUR) where the requirement says 604800000 — 168x too small
//   - `'1M'` -> 60000 (ONE MINUTE) because of the `/i` flag, where the project's case-sensitive
//              map says 86400000 — a 1440x disagreement on the SAME string
// It also returned 1 hour for anything unparseable, an arbitrary fallback with no basis.
import { barLengthMs } from '../../common/utils/timeframe';

// ── Configuration ────────────────────────────────────────────
// ⚠️ CONCEPT — this file is a SAGA, not a transaction. Read before changing it.
//
// A decision is made NOW; its outcome is only knowable LATER (in 15m, in 4h, sometimes in the next
// session). That is the definition of a saga — a multi-step operation that cannot be rolled back by a
// single transaction, so each step gets a defined COMPENSATING action instead. Here the compensation is
// an unfilled horizon being recorded as NULL rather than as a zero: "not yet knowable" and "did not
// happen" are different facts, and collapsing them silently biases every statistic computed later.
//
// Two consequences worth keeping in mind while reading the sweep below:
//   - the row is written when the outcome BECOMES knowable, so the sweep must be able to resolve a
//     horizon across a market close (#830 — it now does, via a 72h next-session window). A horizon that
//     can never resolve is a compensating action that never completes: the statistics quietly stop
//     filling instead of erroring.
//   - the sweep is a DRAIN, not a big-bang. It runs on a cron boundary against the shared Prisma pool,
//     and an oversized batch starves the API the whole app is serving (#828 — 1000 → 250, with visited /
//     filled / finalised counted separately so a fill-nothing sweep cannot report success).
//
// Set OUTCOME_TRACKING_ENABLED=false to disable all outcome recording.
// ⚠️ There is no time-window dedup any more (#825). Duplication is determined by IDENTITY —
// `strategyId::directiveId::symbol::predictedAt` — not by elapsed time. See the decision comment
// in recordOutcomes() and DEDUP_IDENTITY_RETENTION_MS below.

const OUTCOME_TRACKING_ENABLED =
  process.env.OUTCOME_TRACKING_ENABLED !== 'false'; // default true

/**
 * How long a recorded IDENTITY is remembered for in-process dedup (#825).
 *
 * The identity includes `predictedAt`, which is stamped ONCE per scoring pass ("predictedAt IS
 * THE DECISION TIME", #827). So this memory only ever collapses replays of the SAME pass — a
 * retry, an overlapping run — which are seconds apart. One hour is ~30x the pass cadence: far
 * beyond any legitimate replay, and small enough that the map stays trivial (a short string and
 * a number per entry).
 */
const DEDUP_IDENTITY_RETENTION_MS = 60 * 60 * 1000;

/**
 * Rows matured per sweep. The sweep is oldest-first, so a saturated batch means
 * the queue head contains rows that cannot fill (symbol delisted, no bars) and
 * every row behind them is waiting. 500 left a 37k backlog draining for ~18h
 * (2026-09-10); this is deliberately larger and reports saturation.
 *
 * ── MST-012 (2026-09-15) — REDUCED 1000 → 250: the sweep was starving the pool ──
 *
 * ⚠️ THE DEFECT THIS FIXES
 * Each row costs ~2 queries and they were issued **serially with no yield**, so a
 * 1000-row batch held the API on a run of ~2,000 sequential queries for **57
 * seconds** (measured: 14:45:00 → 14:45:57). Prisma's pool is 13 connections with a
 * 10s checkout timeout, and the pool queue is FIFO — so during those 57 seconds
 * every OTHER endpoint's query queued behind the sweep and timed out:
 *
 *   ERROR [ProtocolsController] Failed to load protocols:
 *     Timed out fetching a new connection from the connection pool.
 *     (Current connection pool timeout: 10, connection limit: 13)
 *
 * The whole API became unresponsive once per 15-minute sweep, and the sweep itself
 * was slowed by its own contention — a self-inflicted denial of service that looked
 * like a stalled pipeline from the outside.
 *
 * A smaller batch keeps the API responsive; the symbol cache below removes half the
 * queries, so 250 rows now cost ~250-500 queries instead of 2,000.
 */
const MATURATION_BATCH = 250;

/**
 * #1099 (2026-10-09) — per-tick drain ceiling and politeness.
 *
 * ⚠️ THE DEFECT THESE REPLACE: one 250-row pass per 15 min = a 24k/day ceiling against a
 * ~31k/day inflow — capacity BELOW the input rate, so the frontier could never advance
 * (measured: ~90k rows stuck behind a clean cut at 2026-10-06 17:54 while the sweep ran).
 *
 * The batch SIZE stays 250 — it was chosen FOR POOL HEALTH after a measured self-inflicted
 * DoS (see the note above), and raising it would re-create that. Capacity instead comes from
 * CADENCE (5 min) + a bounded number of small passes per tick, with a YIELD between passes so
 * the sweep never occupies the pool in one unbroken run.
 * Ceiling: 250 × 6 × 288 ticks ≈ 432k/day — ~14× the inflow.
 */
const MATURATION_MAX_ROWS_PER_TICK = 1500;
const MATURATION_TICK_BUDGET_MS = 150_000;
const MATURATION_INTER_PASS_YIELD_MS = 5_000;

/**
 * How long a ticker → symbol.id resolution stays cached (MST-012).
 *
 * ⚠️ WHY THIS EXISTS
 * `getPriceAt` called `symbol.findFirst({ ticker })` for EVERY horizon of EVERY row.
 * For a 1000-row batch at four horizons that is up to 4,000 identical lookups of a
 * table whose contents change perhaps once a week — roughly half of all the queries
 * the sweep made, and the half that produced the same answer every time.
 *
 * `symbol.ticker` is stable configuration, not market data, so a long TTL is safe.
 * The cache is per-process and best-effort: a miss simply re-queries, and an unknown
 * ticker is cached as `null` so a delisted symbol stops being retried thousands of
 * times per hour (HOOD, MARA, ASTS and TSLA between them accounted for thousands of
 * futile lookups — see #826).
 */
const SYMBOL_ID_CACHE_TTL_MS = 10 * 60 * 1000;

/**
 * How far FORWARD of a horizon we will look for the next available bar (#830).
 *
 * ⚠️ WHY THIS EXISTS — the 15-minute window could not reach beyond a market close
 *
 * `getPriceAt` used to search only `max(15min, 2 x bar interval)` ahead of the
 * horizon. For anything that does not trade 24/7, a horizon landing outside market
 * hours has no bar in that window — so the price stayed null, the row could not
 * complete, and it sat in the queue until the 25h grace expired.
 *
 * Measured 2026-09-15 against 60 real unfilled horizons:
 *
 *   nearest bar within 15 min : 17
 *   nearest bar beyond 15 min : 43   <- permanently unfillable as written
 *   no bars at all            : 0    <- NOT ONE row was missing data
 *   median gap to nearest bar : 310 min      max gap: 585 min
 *
 * The targets were `Sep 14 20:02-23:00 UTC` = `21:02-24:00 BST`, when SPY, QQQ,
 * US500, USTEC, GER40, UK100 and CHINA50 are all shut. The price existed — at the
 * next session — and was simply never consulted.
 *
 * This conflated two very different situations behind one `null`:
 *   - "the market is closed; the price exists at the next session"  -> recoverable
 *   - "the symbol has stopped trading; no price exists at all"      -> genuinely null
 *
 * 72 hours is chosen deliberately: long enough to cross a weekend (FX closes Friday
 * evening and reopens Sunday, ~48h) so predictions made into a Friday close still
 * resolve, and short enough that a delisted symbol (last bar weeks ago) still finds
 * nothing and correctly returns null. It is NOT a licence to match across arbitrary
 * gaps — see `marketGapResolutions`, which counts how many resolutions were delayed.
 *
 * Resolving to the next available price is the correct semantic here, not a fudge:
 * the meaningful question when the market is shut is "was the direction right at the
 * next tradeable moment?" — the same next-available-price rule backtests use.
 */
const HORIZON_MAX_FORWARD_MS = 72 * 60 * 60 * 1000;


/** `${strategyId}::${directiveId}::${symbol}::${predictedAt.getTime()}` (#825 — identity, not a time window). */
type DedupKey = string;

/**
 * Canonicalise a timeframe label to the form stored on `MarketBar`.
 *
 * 2026-09-10 (MST-007 / #733): outcome rows were recorded with MT5-style labels
 * (`M15`, `H1`, `D1`) while `MarketBar.timeframe` holds `15m`, `1h`, `1d`. The
 * lookup filters on equality, so **every such row matured to NULL forever** —
 * 35,472 of 40,120 rows in the live table carried `M15` and not one had a single
 * horizon price. Normalising here makes historical rows resolvable as well as
 * protecting against a producer that speaks MT5 casing.
 */
export function canonicalTimeframe(timeframe: string): string {
  const t = String(timeframe ?? '').trim();
  const mt5 = /^([MHD])(\d+)$/i.exec(t);      // M5 / M15 / H1 / H4 / D1
  if (mt5) {
    const unit = mt5[1].toUpperCase();
    const n = Number(mt5[2]);
    return unit === 'M' ? `${n}m` : unit === 'H' ? `${n}h` : `${n}d`;
  }
  return t.toLowerCase();                      // already canonical ('15m', '1d')
}

@Injectable()
export class OutcomeTrackerService {
  private readonly logger = new Logger(OutcomeTrackerService.name);

  /**
   * Identities recorded in this process (#825) — `DedupKey` → ms epoch of first recording.
   * Bounded by DEDUP_IDENTITY_RETENTION_MS; pruned at the top of recordOutcomes().
   */
  private readonly recordedIdentity = new Map<DedupKey, number>();

  /**
   * Ticker → symbol.id cache (MST-012). `null` means "resolved, does not exist",
   * which is cached deliberately so a delisted symbol is not re-queried forever.
   * See SYMBOL_ID_CACHE_TTL_MS for why this matters to pool health.
   */
  private readonly symbolIdCache = new Map<string, { id: string | null; at: number }>();

  /**
   * How many price lookups in the CURRENT sweep had to cross a market gap — i.e.
   * the horizon landed outside trading hours and the price came from the next
   * session (#830). Exposed so the distortion is visible rather than assumed
   * absent: these are real observations, but they are longer-dated than the
   * horizon label suggests, and any accuracy figure should know how many there are.
   */
  private marketGapResolutions = 0;

  /**
   * Cumulative drop counters for the observation filter (#825), split by REASON because the two
   * mean different things:
   *   - `zeroDropped`     — the directive scored 0/null. Nothing to track. Benign.
   *   - `identityDropped` — an observation whose IDENTITY was already recorded in this process
   *                         (a replay of the same pass). Under the identity rule this should
   *                         trend to ~0; before #825 this counter was a time window and 3 of
   *                         every 4 passes were dropped here, which is why accuracy figures
   *                         taken before 2026-09-15 are a sample, not a record.
   *
   * The per-pass `Recorded ...` log line carries the same numbers; the WARN below is the
   * running ratio, for the shape of the problem rather than the tick rate.
   */
  private zeroDropped = 0;
  private identityDropped = 0;
  private readonly recordedTotal = { n: 0 };

  /**
   * In-flight guard (#1099): a @Cron tick must never stack drain passes on the shared pool.
   */
  private maturationDraining = false;

  /**
   * Inter-pass yield (#1099). A field, not the constant directly, so a spec can zero it —
   * real 5s sleeps made the saturated-batch spec take half a minute and left the timer
   * handle open after the run finished.
   */
  private maturationYieldMs = MATURATION_INTER_PASS_YIELD_MS;

  constructor(
    private readonly prisma: PrismaService,
    // ⚠️ #1099 acceptance 3 — the sweep's own summary must reach the CANONICAL log
    // (`tcs-<date>.log`). The Nest logger writes to stdout only, which is why
    // `Outcome maturation:` never appeared there despite thousands of finalisations.
    // @Optional so unit tests can keep constructing with one argument.
    @Optional() private readonly syslog?: SystemLogService,
  ) {}

  /**
   * Report the running record:drop ratio (#825).
   *
   * Identity drops should be ~0 (the identity IS the observation; a drop means a replay of the
   * same pass). Speak when they are numerous enough to matter, but keep the line proportional
   * to the problem rather than to the tick rate.
   */
  private logDropRate(): void {
    const dropped = this.identityDropped;
    if (dropped === 0 || dropped % 200 !== 0) return;
    const kept = this.recordedTotal.n;
    const considered = kept + dropped;
    const pct = considered > 0 ? Math.round((dropped / considered) * 100) : 0;
    this.logger.warn(
      `Outcome filter: ${dropped} duplicate-identity observation(s) skipped, ${kept} recorded ` +
      `(${pct}% of candidates). Zero-score drops (benign): ${this.zeroDropped}. ` +
      `Identity drops should trend to ~0 after #825 — a high ratio means replays are outnumbering ` +
      `real observations.`,
    );
  }

  /**
   * #825 acceptance — expose the recording record so every figure computed from this table can
   * state the health of the recorder that produced its sample. Consumed by
   * GET /api/scoring/accuracy (`recording` block) and by scripts/audit-outcome-recording.cjs,
   * which FAILS when the identity-drop rate is high.
   */
  getRecordingStats() {
    const recorded = this.recordedTotal.n;
    const identity = this.identityDropped;
    const zero = this.zeroDropped;
    const considered = recorded + identity;
    return {
      recorded,
      duplicateIdentitySkipped: identity,
      zeroScoreSkipped: zero,
      identityDropRatePct: considered > 0 ? Math.round((identity / considered) * 1000) / 10 : 0,
      identityMemorySize: this.recordedIdentity.size,
      note:
        'Observations are recorded by IDENTITY (strategyId::directiveId::symbol::predictedAt), ' +
        'never by a time window (#825). duplicateIdentitySkipped counts replays of the same pass ' +
        'and should trend to ~0; a high rate means replays outnumber observations.',
    };
  }

  /**
   * Resolve a ticker to `symbol.id`, memoised for SYMBOL_ID_CACHE_TTL_MS.
   * Returns null when the ticker has no `symbol` row (a delisted or never-imported
   * symbol) — the caller then has no bar data to find and must not retry.
   */
  private async resolveSymbolId(ticker: string): Promise<string | null> {
    const key = String(ticker ?? '').toUpperCase();
    if (!key) return null;

    const hit = this.symbolIdCache.get(key);
    if (hit && Date.now() - hit.at < SYMBOL_ID_CACHE_TTL_MS) return hit.id;

    const row = await this.prisma.symbol.findFirst({
      where: { ticker: key },
      select: { id: true },
    });
    const id = row?.id ?? null;
    this.symbolIdCache.set(key, { id, at: Date.now() });
    return id;
  }

  /**
   * Store DirectiveOutcome records after a scoring run.
   * Called from the scoring pipeline after directives produce scores.
   *
   * Deduplication: by IDENTITY — `strategyId::directiveId::symbol::predictedAt` — not by a time
   * window (#825 decision; see the comment at the filter). Zero/null scores are skipped since
   * they carry no signal to track, and are counted separately from identity skips.
   */
  async recordOutcomes(
    outcomes: {
      directiveId: string;
      symbol: string;
      /**
       * ⚠️ REQUIRED, and deliberately not optional (#821).
       *
       * This was `strategyId?: string` and the caller omitted it, so the field wrote
       * `null` on all 16,673 rows. An optional attribution field on a measurement table
       * is a silent-failure generator: TypeScript cannot complain, the insert succeeds,
       * and every downstream per-protocol query returns empty rather than erroring.
       *
       * Making it required converts that class of bug into a COMPILE ERROR, which is
       * the guard this needs — a runtime check would only fire on the one code path
       * somebody remembered to instrument.
       *
       * Must be the protocol SLUG, to match `score.strategyId`.
       */
      strategyId: string;
      timeframe: string;
      score: number;
      signalClass: string;
      confidence: number;
      predictedAt: Date;
      priceAtPredict: number;
    }[],
  ): Promise<number> {
    if (!OUTCOME_TRACKING_ENABLED) {
      this.logger.debug('Outcome tracking disabled — skipping');
      return 0;
    }

    if (!this.prisma.isAvailable || outcomes.length === 0) return 0;

    const now = Date.now();

    // ── #825 — dedup by IDENTITY, not by elapsed time ──────────────────────────────────────
    //
    // THE DECISION (recorded because the issue asked for the reasoning, not just the code):
    //   A time window is a PROXY for identity, and a proxy that discards data is the wrong
    //   shape for a measurement table. The window produced two measured defects:
    //     1. the key omitted `strategyId`, so a directive firing under protocol A suppressed
    //        the SAME directive under protocol B for five minutes — one protocol's observation
    //        cancelled another's (partially fixed 2026-09-15);
    //     2. 5-minute window vs ~2-minute cadence meant ~3 of every 4 passes were dropped even
    //        with the key fixed — `directiveoutcome` was a SAMPLE, not a record.
    //   RULE NOW: record what was observed; the IDENTITY determines duplication.
    //     identity = strategyId :: directiveId :: symbol :: predictedAt
    //   `predictedAt` is stamped ONCE per scoring pass (it is the decision time, #827), so this
    //   collapses only replays of the SAME observation (retries, overlapping runs). A new pass
    //   is a new observation and IS recorded — that is the whole point of the change.
    //
    // ⚠️ Enforced in-process (map + retention below). There is NO database unique constraint:
    // the table holds 3 duplicate identities from before this rule, so adding one requires a
    // decision on those rows first (see #825 close note — not done here).
    //
    // Zero-score and identity drops are counted SEPARATELY: they mean different things
    // ("no signal to record" vs "this exact observation was already recorded") and collapsing
    // them is how the original defect stayed invisible.
    let zeroScoreDropped = 0;
    let identityDropped = 0;

    // Prune identities older than the retention horizon — they cannot be replayed any more.
    const pruneBefore = now - DEDUP_IDENTITY_RETENTION_MS;
    if (this.recordedIdentity.size > 0) {
      for (const [k, at] of this.recordedIdentity) {
        if (at < pruneBefore) this.recordedIdentity.delete(k);
      }
    }

    const deduped = outcomes.filter((o) => {
      // Skip zero/null scores — no signal to track
      if (o.score == null || o.score === 0) {
        zeroScoreDropped++;
        return false;
      }

      // #825 — the identity IS the observation: strategy + directive + symbol + decision time.
      const identity: DedupKey = `${o.strategyId}::${o.directiveId}::${o.symbol}::${o.predictedAt.getTime()}`;
      if (this.recordedIdentity.has(identity)) {
        identityDropped++;
        return false;
      }
      this.recordedIdentity.set(identity, now);
      return true;
    });

    if (deduped.length === 0) {
      this.zeroDropped += zeroScoreDropped;
      this.identityDropped += identityDropped;
      // ⚠️ A pass where EVERYTHING was filtered must still SAY SO (#825). The old code returned 0
      // in silence — indistinguishable from "nothing to record" — and that silence is exactly how
      // a ~75% drop stayed invisible for weeks. One LOG line per pass, naming the breakdown.
      this.logger.log(
        `Recorded 0 directive outcomes (${identityDropped} duplicate identity skipped, ${zeroScoreDropped} zero-score skipped)`,
      );
      this.logDropRate();
      return 0;
    }

    this.zeroDropped += zeroScoreDropped;
    this.identityDropped += identityDropped;
    this.logDropRate();

    try {
      const created = await this.prisma.directiveOutcome.createMany({
        data: deduped.map((o) => ({
          directiveId: o.directiveId,
          symbol: o.symbol,
          // #821 — required at the type level, so this cannot silently become null again.
          strategyId: o.strategyId,
          // Store the canonical label so the maturity lookup always matches.
          timeframe: canonicalTimeframe(o.timeframe),
          score: o.score,
          signalClass: o.signalClass,
          confidence: o.confidence,
          predictedAt: o.predictedAt,
          priceAtPredict: o.priceAtPredict,
        })),
        skipDuplicates: true,
      });
      // ⚠️ `skipDuplicates` is a NO-OP today: the model has no unique constraint for it to
      // apply to (measured 2026-09-22, #825 close note — the table holds 3 duplicate identities
      // from before the identity rule, so adding a constraint needs a dedup decision on those
      // rows first). Kept so the day one is added the fast path is already correct.
      this.logger.log(
        `Recorded ${created.count} directive outcomes` +
        (identityDropped > 0 ? ` (${identityDropped} duplicate identity skipped)` : '') +
        (zeroScoreDropped > 0 ? ` (${zeroScoreDropped} zero-score skipped)` : ''),
      );
      this.recordedTotal.n += created.count;
      return created.count;
    } catch (err) {
      this.logger.error(`Failed to record outcomes: ${(err as Error).message}`);
      return 0;
    }
  }

  /**
   * Compute outcomes for matured predictions.
   * Finds records where outcomeComputedAt is null and predictedAt is old enough,
   * then fills T+15m, T+1h, T+4h, T+24h prices from MarketBar.
   *
   * Runs every 15 minutes — the shortest horizon (T+15m) is the finest
   * granularity, so a daily batch would delay the short horizons by up to 24h.
   * Each pass is idempotent (fills only due-and-null horizons), so frequent runs
   * stay cheap. (MST-007) Without this sweep no directive outcome is ever
   * matured, so directive "performance"/accuracy stays permanently empty.
   */
  @Cron('*/5 * * * *', { name: 'directive-outcome-maturation' })
  async computeOutcomes(): Promise<number> {
    if (!this.prisma.isAvailable) return 0;

    // ── #1099 (2026-10-09) — TICK-LEVEL DRAIN ──────────────────────────────────────────────
    // ⚠️ THE DEFECT THIS REPLACES: ONE 250-row pass per 15 min = a 24k/day ceiling against a
    // ~31k/day inflow — capacity BELOW the input rate, so the frontier could never advance
    // (measured: ~90k rows stuck behind a clean cut at 2026-10-06 17:54).
    //
    // The batch SIZE stays 250: it was chosen FOR POOL HEALTH after a measured self-inflicted
    // DoS (1000-row batches ≈ 2,000 serial queries over 57s starved the 13-connection pool;
    // see the note on MATURATION_BATCH) and raising it would re-create that. Capacity instead
    // comes from CADENCE (5 min) + a bounded number of small passes per tick, with a 5s YIELD
    // between passes so the sweep never occupies the pool in one unbroken run.
    if (this.maturationDraining) {
      // A previous tick is still draining. Stacking passes on the shared pool is exactly the
      // contention the batch-size note warns about, so the later tick stands down and says so.
      this.logger.warn('Outcome maturation skipped — the previous tick is still draining');
      return 0;
    }
    this.maturationDraining = true;
    const tickStart = Date.now();
    const backlogBefore = await this.countMaturableBacklog();
    const actionableBefore = await this.countActionableBacklog(tickStart);
    let visited = 0;
    let filled = 0;
    let finalised = 0;
    let passes = 0;
    let saturated = false;
    // ⚠️ The tick CURSOR (#1312). Each pass walks strictly forward from where the previous one
    // stopped, so six passes cover 1,500 DISTINCT rows instead of reading the same 250 six times.
    let cursor: { predictedAt: Date; id: string } | undefined;
    try {
      do {
        const pass = await this.runMaturationPass(cursor);
        passes++;
        visited += pass.visited;
        filled += pass.filled;
        finalised += pass.finalised;
        saturated = pass.batchFull;
        if (pass.last) cursor = pass.last;
        if (pass.visited === 0) break; // queue empty to the frontier — nothing more to drain
        if (
          saturated &&
          visited < MATURATION_MAX_ROWS_PER_TICK &&
          Date.now() - tickStart < MATURATION_TICK_BUDGET_MS
        ) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, this.maturationYieldMs);
            // unref: a pending yield must never hold the process open (specs hit this as
            // "Jest did not exit one second after the test run has completed").
            if (typeof (timer as { unref?: () => void }).unref === 'function') {
              (timer as { unref: () => void }).unref();
            }
          });
        }
      } while (
        saturated &&
        visited < MATURATION_MAX_ROWS_PER_TICK &&
        Date.now() - tickStart < MATURATION_TICK_BUDGET_MS
      );

      if (visited === 0) return 0; // quiet when there is nothing to do

      const backlogAfter = await this.countMaturableBacklog();
      // #1312 option C — BOTH populations, because `backlog` alone reads as "the batch could have
      // drained this". They are not the same set: one includes rows parked on a horizon not yet due.
      const actionableAfter = await this.countActionableBacklog(Date.now());
      // ONE summary per tick, in BOTH logs: stdout via the Nest logger, and the canonical
      // `tcs-<date>.log` via SystemLogService — the absence of this line from the canonical
      // log is why the starvation went unnoticed (#1099 acceptance 3).
      const summary =
        `Outcome maturation tick: visited ${visited}, filled ${filled}, finalised ${finalised} ` +
        `in ${passes} pass(es) — backlog ${backlogBefore ?? '?'} -> ${backlogAfter ?? '?'} ` +
        `(actionable ${actionableBefore ?? '?'} -> ${actionableAfter ?? '?'})`;
      this.logger.log(summary);
      this.syslog?.info('OutcomeTrackerService', summary, 'scoring');
      if (saturated && visited >= MATURATION_MAX_ROWS_PER_TICK) {
        // ⚠️ `visited` IS NOT `drained` (measured 2026-11-19). This line used to read
        // "drained ${visited} this tick", and with the MT5 bridges down the tick logged
        // `visited 1500, filled 0, finalised 0 — backlog 42784 -> 42784` AND "drained 1500"
        // at the same time: 1,500 rows read, nothing filled, nothing finalised, the backlog
        // unchanged. The claim was false in the one situation it mattered most — when the
        // queue is stuck — which is the #1236 class: a surface reporting a state it never
        // observed. A reader who trusts "drained 1500" stops looking at `finalised 0`.
        this.logger.warn(
          `Outcome maturation batch saturated — ${backlogAfter ?? '?'} rows pending, ` +
          `visited ${visited} this tick (finalised ${finalised}, filled ${filled}) ` +
          `against a ceiling of ${MATURATION_MAX_ROWS_PER_TICK}; continues next tick`,
        );
      }
      return filled;
    } finally {
      this.maturationDraining = false;
    }
  }

  /**
   * runMaturationPass() — ONE 250-row batch of the drain (#1099).
   *
   * Extracted from the previous single-pass `computeOutcomes()`: the body below is the
   * original sweep, unchanged except that the saturation branch now RETURNS `batchFull`
   * instead of logging (the tick wrapper owns the backlog count and the once-per-tick warn).
   *
   * ⚠️ `after` IS THE TICK CURSOR, AND WITHOUT IT EVERY PASS RE-READ THE SAME ROWS (#1312,
   * measured 2026-11-19). The query is `take: 250, orderBy predictedAt ASC` and a pass writes
   * nothing when it cannot fill — so pass 2 asked the SAME question and got the SAME 250 rows.
   * The tick's ceiling of six passes therefore visited **250 distinct rows, six times**, and
   * reported "visited 1500".
   *
   * Measured on the live system, bridges UP, four consecutive passes 6 s apart:
   *   visited 250, filled 0 · visited 250, filled 0 · visited 250, filled 0 · visited 250, filled 0
   * with `MAX(outcomeComputedAt)` frozen for 10 hours and 44,000 rows never reached. The head
   * of the queue was XAUUSD `1d` rows whose next daily bar did not exist, so every pass
   * re-burned itself on rows that could not progress while everything fillable sat behind them.
   *
   * The cursor advances on `(predictedAt, id)` — `id` is needed because one prediction fans out
   * to a row per directive, so `predictedAt` alone is not unique. Rows sharing the final
   * timestamp beyond the batch boundary are simply picked up by the next tick: they are deferred,
   * never dropped, and deferral is strictly better than never being read.
   */
  private async runMaturationPass(
    after?: { predictedAt: Date; id: string },
  ): Promise<{ visited: number; filled: number; finalised: number; batchFull: boolean; last: { predictedAt: Date; id: string } | null }> {
    const now = Date.now();
    // ⚠️ THREE separate counters, deliberately (MST-012). `count` is rows visited,
    // `filled` is rows where at least one horizon gained a price, `finalised` is rows
    // that left the queue. Collapsing these into one number is what produced the
    // false-success `Matured 1000` line — see the comment at the write site.
    const computed = { count: 0, filled: 0, finalised: 0 };
    // Reset the market-gap tally so the reported figure describes THIS sweep (#830).
    this.marketGapResolutions = 0;

    // MST-007 — independent per-horizon maturity. Each horizon (T+15m/1h/4h/24h)
    // is filled as soon as its own due time has passed, instead of waiting for
    // the 24h mark and filling all four in a single update. This stops a missing
    // T+24h bar from holding the shorter horizons hostage.
    // ── MST-011 (2026-09-15) — only queue rows with a NEWLY-DUE missing horizon ────────
    //
    // ⚠️ THE DEFECT THIS FIXES
    // The previous predicate was just `outcomeComputedAt IS NULL`, which keeps a row in the
    // queue for its ENTIRE lifetime — 24 hours — because `outcomeComputedAt` is only set once
    // everything has filled. With `take: MATURATION_BATCH` and `orderBy: predictedAt ASC`,
    // rows awaiting their T+24h horizon therefore occupy the batch for a day each.
    //
    // Measured 2026-09-15: the oldest 1000 rows held **ZERO** of the 628 attributed rows, so
    // per-protocol accuracy could never resolve — every new row sat behind ~2,300 older rows
    // parked on their 24h horizon. Same class as #733 and #821: a plausible-looking absence.
    //
    // The fix adds `OR (horizon is DUE and still NULL)`. A row drops OUT of the queue as soon
    // as everything currently due is filled, and returns exactly once — when its next horizon
    // falls due. Turns a 24h residency into 4 brief visits, so the batch always contains
    // actionable rows rather than parked ones.
    //
    // `gracePassed` (25h) still finalises rows that can never fill, so nothing is stranded.
    //
    // ⚠️ #1312 — THE PREDICATE IS NOW ONE METHOD, because "backlog" and "actionable" are DIFFERENT
    // POPULATIONS. `countMaturableBacklog()` uses `outcomeComputedAt IS NULL AND predictedAt <= now-15m`,
    // which includes a row parked on its T+24h horizon; this predicate excludes it. Reporting only the
    // larger number invites the reader to assume the batch could have drained it — measured 2026-11-19,
    // they differed by 62 rows on a 43,630-row queue. One definition, used by the pass AND the count.
    const baseWhere = this.maturationWhere(now);
    // The cursor is ADDITIVE: same predicate, plus "strictly after the row I last looked at".
    // `id` breaks the tie because one prediction fans out to a row per directive (#1312).
    const where = after
      ? {
          AND: [
            baseWhere,
            {
              OR: [
                { predictedAt: { gt: after.predictedAt } },
                { predictedAt: after.predictedAt, id: { gt: after.id } },
              ],
            },
          ],
        }
      : baseWhere;
    const pending = await this.prisma.directiveOutcome.findMany({
      where,
      take: MATURATION_BATCH,
      orderBy: [{ predictedAt: 'asc' }, { id: 'asc' }],
    });

    // A saturated batch is not a quiet one — the tick wrapper reports the backlog and
    // continues with the next-oldest rows (#1099); this pass just tells it the queue is deep.
    const batchFull = pending.length === MATURATION_BATCH;

    for (const rec of pending) {
      try {
        const predicted = rec.predictedAt.getTime();

        let t15m = rec.priceT15m;
        let t1h = rec.priceT1h;
        let t4h = rec.priceT4h;
        let t24h = rec.priceT24h;

        // Fill each horizon only once its own due time has passed and it is
        // still null (idempotent across runs).
        if (t15m == null && now >= predicted + 15 * 60 * 1000) {
          t15m = await this.getPriceAt(rec.symbol, rec.timeframe, new Date(predicted + 15 * 60 * 1000));
        }
        if (t1h == null && now >= predicted + 60 * 60 * 1000) {
          t1h = await this.getPriceAt(rec.symbol, rec.timeframe, new Date(predicted + 60 * 60 * 1000));
        }
        if (t4h == null && now >= predicted + 4 * 60 * 60 * 1000) {
          t4h = await this.getPriceAt(rec.symbol, rec.timeframe, new Date(predicted + 4 * 60 * 60 * 1000));
        }
        if (t24h == null && now >= predicted + 24 * 60 * 60 * 1000) {
          t24h = await this.getPriceAt(rec.symbol, rec.timeframe, new Date(predicted + 24 * 60 * 60 * 1000));
        }

        // directionCorrect becomes available as soon as T+1h is known.
        let directionCorrect = rec.directionCorrect;
        if (directionCorrect == null && t1h != null && rec.signalClass !== 'neutral') {
          directionCorrect = rec.signalClass === 'bullish'
            ? t1h > rec.priceAtPredict
            : t1h < rec.priceAtPredict;
        }

        const allFilled = t15m != null && t1h != null && t4h != null && t24h != null;
        // Permanently-missing data (e.g. symbol stopped trading) must not rescan
        // forever — finalise 1h past the last horizon regardless.
        const gracePassed = now >= predicted + 25 * 60 * 60 * 1000;

        // ── MST-012 (2026-09-15) — count what was FILLED, not what was touched ──────
        //
        // ⚠️ THE DEFECT THIS FIXES
        // `computed.count++` sat outside any test of whether a price was actually
        // obtained, so `Matured 1000 directive outcomes` meant only "1000 rows were
        // visited and re-written" — frequently writing back the SAME nulls it read.
        //
        // Measured 2026-09-15: the log reported `Matured 1000` on every one of ~8
        // consecutive sweeps while `MAX(outcomeComputedAt)` did not advance for over
        // two hours and NO attributed row ever resolved. The line read as success and
        // was the reason the starvation below went unnoticed for a full day.
        //
        // Same class as #733 / #821 / #825: a plausible-looking success that is
        // indistinguishable from a no-op. A count is only meaningful if it counts the
        // thing the reader assumes it counts.
        const filledSomething =
          t15m !== rec.priceT15m || t1h !== rec.priceT1h ||
          t4h !== rec.priceT4h || t24h !== rec.priceT24h ||
          directionCorrect !== rec.directionCorrect;
        const finalised = allFilled || gracePassed;

        await this.prisma.directiveOutcome.update({
          where: { id: rec.id },
          data: {
            priceT15m: t15m,
            priceT1h: t1h,
            priceT4h: t4h,
            priceT24h: t24h,
            directionCorrect,
            outcomeComputedAt: finalised ? new Date() : null,
          },
        });
        computed.count++;
        if (filledSomething) computed.filled++;
        if (finalised) computed.finalised++;
      } catch (err) {
        this.logger.warn(`Failed to compute outcome ${rec.id}: ${(err as Error).message}`);
      }
    }

    // Report visited / filled / finalised separately. `visited` alone is not progress:
    // a sweep that visits 1000 rows and fills 0 is a stalled queue, and must not log
    // the same way as one that filled 1000.
    if (computed.count > 0) {
      // A low fill rate has TWO possible causes and they must be distinguishable in
      // the log (#830): either the queue is stalled, or the horizons land outside
      // market hours and the prices genuinely are not there yet. `gap` is how many
      // resolutions came from a bar later than the nominal tolerance — i.e. crossed a
      // close. A high gap count with high fills means the widened window is working;
      // high fills with gap 0 means everything resolved on time.
      const level = computed.filled === 0 ? 'warn' : 'log';
      this.logger[level](
        `Outcome maturation: visited ${computed.count}, filled ${computed.filled}, ` +
        `finalised ${computed.finalised} (of ${pending.length} in batch)` +
        (computed.filled > 0 ? `, ${this.marketGapResolutions} via next-session bar` : ''),
      );
    }
    // The cursor handed back to the tick: the LAST row this pass actually read. The tick feeds
    // it to the next pass so the batch walks FORWARD instead of re-reading the same head (#1312).
    const last = pending.length ? { predictedAt: pending[pending.length - 1].predictedAt, id: pending[pending.length - 1].id } : null;
    return { visited: computed.count, filled: computed.filled, finalised: computed.finalised, batchFull, last };
  }

  /** Maturable backlog — the count the tick summary reports before and after (#1099). */
  private async countMaturableBacklog(): Promise<number | null> {
    return this.prisma.directiveOutcome
      .count({ where: { outcomeComputedAt: null, predictedAt: { lte: new Date(Date.now() - 15 * 60 * 1000) } } })
      .catch(() => null);
  }

  /**
   * #1312 option C — the count the PASS would actually draw from, which is NOT `countMaturableBacklog()`.
   *
   * ⚠️ TWO NAMES FOR TWO POPULATIONS. `countMaturableBacklog()` includes every unfinalised row past the
   * 15-minute gate, including rows parked on a horizon that is not due yet. The pass draws only rows with
   * a DUE, still-null horizon (`maturationWhere()`). Reporting only the larger number reads as "the batch
   * could have drained this", which is the mistake the word `drained` already made (#1312 §2).
   */
  private async countActionableBacklog(nowMs: number): Promise<number | null> {
    return this.prisma.directiveOutcome
      .count({ where: this.maturationWhere(nowMs) })
      .catch(() => null);
  }

  /**
   * The ONE definition of "this row can progress right now" — used by the pass AND by the count.
   *
   * ⚠️ A second copy of this predicate would drift, and only one copy would get the next fix; that is
   * how `backlog` and `actionable` became two numbers the summary presented as one.
   */
  private maturationWhere(nowMs: number) {
    const at = (minutesAgo: number) => new Date(nowMs - minutesAgo * 60 * 1000);
    return {
      outcomeComputedAt: null,
      predictedAt: { lte: at(15) },
      OR: [
        { predictedAt: { lte: at(15) }, priceT15m: null },
        { predictedAt: { lte: at(60) }, priceT1h: null },
        { predictedAt: { lte: at(4 * 60) }, priceT4h: null },
        { predictedAt: { lte: at(24 * 60) }, priceT24h: null },
      ],
    };
  }

  /**
   * Get the first close at/after the horizon, searching forward far enough to cross
   * a market close (#830).
   *
   * `symbol` is a ticker; MarketBar.symbolId is a UUID foreign key.
   *
   * BEFORE: window was `max(15min, 2 x bar interval)`, so a horizon inside closed
   *         market hours never resolved — 72% of unfilled outcomes (#830).
   * AFTER:  window extends to HORIZON_MAX_FORWARD_MS (72h, covers a weekend).
   *         Nil is now returned only when genuinely no bar exists.
   */
  private async getPriceAt(symbol: string, timeframe: string, targetTime: Date): Promise<number | null> {
    try {
      // MST-012 — memoised. This was a per-horizon `symbol.findFirst`, i.e. up to
      // 4,000 identical queries per 1000-row batch, which is what put the sweep in
      // contention with the rest of the API for the 13-connection pool.
      const symbolId = await this.resolveSymbolId(symbol);
      if (!symbolId) return null;
      // Always query with the canonical label — outcome rows may carry MT5-style
      // labels (`M15`) that `MarketBar` never uses (`15m`).
      const barTimeframe = canonicalTimeframe(timeframe);
      // The NOMINAL window, kept only to classify a resolution as "on time" or
      // "delayed across a close". It is no longer the search bound.
      const nominalToleranceMs = Math.max(15 * 60_000, barLengthMs(barTimeframe) * 2);
      const bar = await this.prisma.marketBar.findFirst({
        where: {
          symbolId,
          timeframe: barTimeframe,
          timestamp: {
            gte: targetTime,
            lte: new Date(targetTime.getTime() + HORIZON_MAX_FORWARD_MS),
          },
        },
        orderBy: { timestamp: 'asc' },
        select: { close: true, timestamp: true },
      });
      if (!bar) return null;
      // ⚠️ Defensive: `timestamp` is selected explicitly for the market-gap classification
      // below, but a caller/test double that returns only `{ close }` would make this throw
      // and silently degrade EVERY horizon to null — the exact silent-failure shape this
      // service has already produced three times (#733, #825, #830). Missing metadata must
      // not cost the price.
      if (bar.timestamp instanceof Date) {
        // Count rather than discard: a delayed resolution is still a valid observation,
        // but the sweep should be able to report how many of its fills crossed a close
        // so the sample's true character is knowable (#830).
        if (bar.timestamp.getTime() - targetTime.getTime() > nominalToleranceMs) {
          this.marketGapResolutions++;
        }
      }
      return bar.close;
    } catch (err) {
      // Never swallow silently: a query bug here is invisible otherwise, which is
      // exactly how the timeframe mismatch survived unnoticed (MST-007, #733).
      this.logger.debug(
        `Outcome price lookup failed for ${symbol} ${canonicalTimeframe(timeframe)}: ${(err as Error).message}`,
      );
      return null;
    }
  }

  /**
   * Get accuracy aggregation for a directive.
   */
  async getAccuracy(params: {
    directiveId?: string;
    symbol?: string;
    timeframe?: string;
    days?: number;
  }) {
    if (!this.prisma.isAvailable) return { accuracy: 0, totalPredictions: 0 };

    const days = params.days ?? 30;
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

    const where: any = {
      predictedAt: { gte: since },
      directionCorrect: { not: null },
    };
    if (params.directiveId) where.directiveId = params.directiveId;
    if (params.symbol) where.symbol = params.symbol;
    if (params.timeframe) where.timeframe = params.timeframe;

    const records = await this.prisma.directiveOutcome.findMany({
      where,
      select: {
        directiveId: true,
        symbol: true,
        timeframe: true,
        directionCorrect: true,
        signalClass: true,
      },
    });

    const total = records.length;
    const correct = records.filter((r) => r.directionCorrect).length;

    // Group by timeframe
    const byTimeframe: Record<string, { accuracy: number; count: number }> = {};
    const bySymbol: Record<string, { accuracy: number; count: number }> = {};
    for (const r of records) {
      if (!byTimeframe[r.timeframe]) byTimeframe[r.timeframe] = { accuracy: 0, count: 0 };
      byTimeframe[r.timeframe].count++;
      if (r.directionCorrect) byTimeframe[r.timeframe].accuracy++;

      if (!bySymbol[r.symbol]) bySymbol[r.symbol] = { accuracy: 0, count: 0 };
      bySymbol[r.symbol].count++;
      if (r.directionCorrect) bySymbol[r.symbol].accuracy++;
    }

    // Normalize
    for (const k of Object.keys(byTimeframe)) {
      byTimeframe[k].accuracy = byTimeframe[k].count > 0
        ? Math.round((byTimeframe[k].accuracy / byTimeframe[k].count) * 1000) / 1000
        : 0;
    }
    for (const k of Object.keys(bySymbol)) {
      bySymbol[k].accuracy = bySymbol[k].count > 0
        ? Math.round((bySymbol[k].accuracy / bySymbol[k].count) * 1000) / 1000
        : 0;
    }

    return {
      directiveId: params.directiveId ?? 'all',
      period: `${days}d`,
      totalPredictions: total,
      correctPredictions: correct,
      accuracy: total > 0 ? Math.round((correct / total) * 1000) / 1000 : 0,
      byTimeframe,
      bySymbol,
      // #825 acceptance — every accuracy figure must carry the health of the recorder that
      // produced its sample. Without this, a silently-thinned table read as a quiet market.
      recording: this.getRecordingStats(),
    };
  }

  // ── DEAD PRUNER REMOVED (2026-11-07, #1241) ───────────────────────────────────────────────────
  //
  // `trimOldOutcomes(retentionDays = 90)` used to live here. It was a second prune path for
  // `directiveoutcome`, and it had TWO defects that only matter because nobody could see them:
  //
  //   1. NOTHING CALLED IT. `grep -rn "trimOldOutcomes" nest/src` returned exactly one hit — this
  //      definition. A pruner that is never invoked reads, in a code review, exactly like retention.
  //   2. IT DELETED ON A DIFFERENT COLUMN. It bounded `predictedAt`, while `retention.config.ts`
  //      declares `directiveoutcome.dateCol = 'createdAt'`. Two windows on two columns is how a
  //      table ends up bounded by neither.
  //
  // ⚠️ DELETED RATHER THAN WIRED. `DataRetentionService` already bounds this table from the declared
  // config, on the declared column. Wiring a second implementation would have created the exact
  // technical debt `development-status` warns about: two copies that drift, only one of which gets
  // the next fix. The measured evidence that the canonical path works is in #1241 — every table sits
  // at or inside its declared window.
}
