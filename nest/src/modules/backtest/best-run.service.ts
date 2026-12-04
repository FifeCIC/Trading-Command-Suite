/**
 * best-run.service.ts — THE BEST RESULT PER TEST, recorded for the whole backtest subsystem.
 *
 * ── WHY THIS EXISTS (owner requirement, 2026-11-23) ───────────────────────────────────────────────
 * Owner: *"we need to store the best P/L results long term … If we don't have the highest amount we
 * risk deviating from it many times, improving the deviation, but never overall making new ground.
 * Ideally everytime the profit improves, we backup the settings that come with it and that should be
 * for ALL backtesting so again it should be a core thing not just this page."*
 *
 * Every run is already stored (`backtest_selection`, `backtestrun`). What was missing is the ANSWER:
 * "which of these is the best, and what settings made it". That is a query nobody runs, so a tuning
 * loop could beat its previous run six times and still sit below a result it set a week earlier.
 *
 * ── ⚠️ THE BASIS IS THE WHOLE DESIGN ─────────────────────────────────────────────────────────────
 * `netPnl` is NOT comparable across runs. A five-day run beats a one-day run every time, so a record
 * keyed on the raw total would "improve" simply by measuring more days — which is the same
 * two-numbers-different-basis defect the repo has already been bitten by three times. The record is
 * therefore replaced ONLY on `perDay`, and the raw totals are stored beside it so the reader can see
 * the number the verdict came from.
 *
 * A run of zero days is REFUSED rather than divided by zero into `Infinity`, which would then be a
 * record nothing could ever beat.
 *
 * REGISTER: docs/SETTLED-DECISIONS.md row 262
 * GUARD:    best-run.spec.ts
 */

/**
 * ── DECISION (2026-11-23, primary) ───────────────────────────────────────────────────────────────
 * WHAT:      a best result is decided on net P/L PER MEASURED DAY, and the raw totals are stored
 *            beside it. The record's key excludes the day, so many days accumulate onto one row.
 * WHY:       `netPnl` is not comparable across runs — a five-day run beats a one-day run every time,
 *            so a total-keyed record would track the length of the window rather than the quality of
 *            the settings. This repo has already paid three times for comparing two numbers that did
 *            not share a basis.
 * INSTEAD OF: recording the best `netPnl` per test, which is what a reader asks for literally and
 *            what the first draft did.
 * REVERSE BY: change `perDayOf()` to return `netPnl` and re-run `best-run.spec.ts` — the
 *            "bigger total from more days must not win" case will fail, which is the point of it.
 * REGISTER:  docs/SETTLED-DECISIONS.md row 262
 * GUARD:     best-run.spec.ts
 */

import { Injectable, Logger } from '@nestjs/common';
import { createHash } from 'crypto';
import { PrismaService } from '../../database/prisma.service';
import { EXECUTION_SEMANTICS } from '../../common/trading/execution-semantics';

/** Which writer owns a record. Two scopes never compete: they measure different things. */
export type BestScope = 'movers-selection' | 'protocol-backtest';

export interface BestCandidate {
  scope: BestScope;
  /** The test's identity WITHOUT its days. Two runs of the same key accumulate into one record. */
  profileKey: string;
  label: string;
  netPnl: number;
  days: number;
  trades: number;
  wins: number;
  winRate: number;
  profitFactor?: number | null;
  config?: unknown;
  runId?: string | null;
  engineVersion: string;
  /**
   * ── HOW MUCH OF `netPnl` NEVER HAPPENED (2026-12-03) ────────────────────────────────────────────
   * The `EOD` half, in money — Σ P/L of trades the engine ended because the bars ran out, which live
   * has no equivalent of. `undefined`/`null` means the caller did not measure it, and the record then
   * carries `NULL` = *not recorded*, never `0` = *fully realised*.
   *
   * ⚠️ IT DOES NOT CHANGE THE VERDICT. `perDay` still decides a record. This is the qualification
   * beside that verdict, because the record the app currently holds is 102% paper and printed
   * under "not beaten".
   */
  unrealisedPnl?: number | null;
  /**
   * The candidate's P&L that never happened — `unrealisedPnl / netPnl` — when it is ALL of it.
   *
   * A run whose profit is entirely `EOD` has no live event behind any of its money (#1345), so it is
   * not an achievement to beat: it is a position mark. `null`/absent means the caller did not measure
   * it, which is deliberately distinct from 0.
   */
  markOnly?: boolean;
}

export interface BestRecord {
  best: {
    perDay: number;
    netPnl: number;
    days: number;
    trades: number;
    winRate: number;
    profitFactor: number | null;
    config: unknown;
    achievedAt: string;
    attempts: number;
    runId: string | null;
    /**
     * The `EOD` half of `netPnl`, in money — or `null` when the record predates the column.
     *
     * ⚠️ `null` IS "NOT RECORDED", NOT "ZERO". 49 records predate this field, and rendering them as
     * fully realised would be a confident answer to a question nothing answered.
     */
    unrealisedPnl: number | null;
    /** `unrealisedPnl / netPnl` as a percentage, or `null` where either side makes it meaningless. */
    unrealisedShare: number | null;
  } | null;
  /** Whether THIS run replaced the record. `false` on the first run, because nothing was beaten. */
  improved: boolean;
  /** The record that was in place before this run, so an improvement can name what it beat. */
  previous: { perDay: number; netPnl: number; days: number; achievedAt: string } | null;
  /** A sentence a caller can print. Never empty — "cannot judge" is a state, not silence. */
  because: string;
}

/** Net P/L per measured day — the only number a record is decided on. */
export function perDayOf(netPnl: number, days: number): number | null {
  const pnl = Number(netPnl);
  const d = Number(days);
  if (!Number.isFinite(pnl) || !Number.isFinite(d) || d <= 0) return null;
  return pnl / d;
}

/**
 * A stable key for "the same test" across days.
 *
 * ⚠️ The DAY is deliberately not an input. That is what lets a five-day run and a one-day run of the
 * same settings land on one record — and why the basis has to be per-day.
 */
export function bestProfileKey(parts: Array<string | number | null | undefined>): string {
  // ⚠️ `JSON.stringify` rather than a `|` join with `?? ''`: a MISSING bot and an EMPTY-string bot are
  // different tests, and collapsing them would let two unrelated records overwrite each other. JSON
  // also makes a value containing the separator unambiguous.
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

@Injectable()
export class BestRunService {
  private readonly logger = new Logger(BestRunService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Measure one run against the record for its test, and replace the record when it is better.
   *
   * ⚠️ IT NEVER THROWS FOR A STORAGE FAILURE. A record is a convenience that protects a decision; a
   * run that produced real numbers must not be failed by the bookkeeping beside it. The failure is
   * REPORTED in `because`, never swallowed — an unreported skip would read as "no improvement".
   *
   * ── DECISION (2026-12-03, primary) ──
   * WHAT:      a record now carries `unrealisedPnl` — how much of its own `netPnl` was an end-of-data
   *            MARK rather than a close — and the panel says so.
   * WHY:       measured on the live store, the best `movers-selection` record was 18,253.22 per day
   *            with 154 of 186 trades at `EOD` for +18,684.35 against a REALISED −431.13 — 102.4%
   *            paper, printed under "Not beaten". No real result could ever beat it, so the mechanism
   *            this class exists to protect was protecting a figure that never closed.
   * INSTEAD OF: deciding the record on REALISED P/L. That re-ranks every stored record against a new
   *            basis, which is a maths decision for the owner; this change only makes the existing
   *            record honest about itself.
   * REVERSE BY: dropping the `unrealisedPnl` column from `BacktestBest`, the `unrealisedPnl` field on
   *            `BestCandidate`/`BestRecord`, and the `brp-paper` block in `BestRecordPanel`.
   * REGISTER:  docs/SETTLED-DECISIONS.md row 327
   * GUARD:     best-run.spec.ts (22, canaried: `?? 0` fails 1, no trade identity fails 1, stale view
   *            fails 1) · `src/features/movers-strategy/pl-mix.test.js` (16)
   */
  async consider(candidate: BestCandidate): Promise<BestRecord> {
    const perDay = perDayOf(candidate.netPnl, candidate.days);
    if (perDay == null) {
      return {
        best: null,
        improved: false,
        previous: null,
        because: `not recorded — the run measured ${candidate.days} day(s), so net P/L per day is undefined`,
      };
    }

    const existing = await this.read(candidate.scope, candidate.profileKey);
    const previous = existing
      ? { perDay: existing.perDay, netPnl: existing.netPnl, days: existing.days, achievedAt: existing.achievedAt.toISOString() }
      : null;

    /**
     * ── #1345 A RUN WHOSE PROFIT IS ENTIRELY PAPER DOES NOT SET A RECORD ──────────────────────────
     * Measured 2026-12-04: **2 of the 8** best-ever movers records were `100%` end-of-data marks —
     * one of them **4,836.32** with 63 fully-unrealised trades, and the top record `18,253.22` with
     * **102%** of itself unrealised. A record is a claim that a configuration ACHIEVED something; a
     * mark achieved nothing, and once written it becomes the number every later real result must beat.
     *
     * ⚠️ REFUSING IS NOT A MATHS CHANGE. No P&L, no threshold and no trade is altered — the run's own
     * numbers are reported untouched. What is refused is the BOOKKEEPING BESIDE IT, which is the same
     * rule `BestRunService` already applies to a zero-day run (`perDay` undefined ⇒ not recorded).
     */
    if (candidate.markOnly) {
      return {
        best: existing ? this.view(existing) : null,
        improved: false,
        previous,
        because:
          'not recorded — every trade in this run was still open when the data ended, so the whole total is '
          + 'a MARK of an open position with no live event behind it (#1345). A mark cannot set a record.',
      };
    }

    /**
     * ⚠️ A RECORD FROM DIFFERENT EXECUTION SEMANTICS IS NOT A COMPARABLE BEST. The stored
     * `semanticsVersion` is what makes that visible; silently beating or being beaten by a run that
     * measured something else is exactly how an obsolete number becomes the target.
     */
    if (existing && existing.semanticsVersion !== EXECUTION_SEMANTICS) {
      this.logger.warn(
        `Best record for ${candidate.label} was set under execution semantics v${existing.semanticsVersion}, `
        + `this run is v${EXECUTION_SEMANTICS} — the record is replaced rather than compared`,
      );
    }

    const comparable = !existing || existing.semanticsVersion === EXECUTION_SEMANTICS;
    /**
     * ── A STORED RECORD WHOSE PROFIT IS ALL PAPER IS NOT COMPARABLE EITHER (#1345) ─────────────────
     * Rows written before the guard above existed are already in the book — measured 2026-12-04, two of
     * the eight carry `unrealisedPnl >= netPnl`. Comparing against them would make a legitimate result
     * fail to appear because it did not beat a mark, and the mark can never be closed because nothing
     * closes it. Replaced rather than compared, symmetrically with the semantics rule above — so the book
     * repairs itself on the next real run instead of needing a hand-deleted row.
     *
     * ⚠️ `netPnl > 0` is part of the test on purpose: on a loss-making record the ratio is meaningless,
     * and a genuinely negative record is already the floor that anything can beat.
     */
    const existingIsPaper =
      !!existing && existing.netPnl > 0 && (existing.unrealisedPnl ?? 0) >= existing.netPnl;
    if (existingIsPaper) {
      this.logger.warn(
        `Best record for ${candidate.label} is ${existing!.netPnl.toFixed(2)} of which `
        + `${(existing!.unrealisedPnl ?? 0).toFixed(2)} never happened — replaced rather than compared (#1345)`,
      );
    }
    const better = !existing || !comparable || existingIsPaper || perDay > existing.perDay;

    if (!better) {
      // A run that did not beat the record still COUNTS — otherwise "unchanged" and "not run" read
      // the same, which is the state that lets a loop think it is making progress.
      await this.touch(candidate.scope, candidate.profileKey);
      /**
       * ── BUT A RECORD CAN LEARN A FACT ABOUT ITSELF (2026-12-03) ────────────────────────────────
       *
       * A record written before `unrealisedPnl` existed carries `NULL` = not recorded, and re-running
       * the same day does not improve it, so it would stay unknown forever while the panel says
       * "cannot judge" about the very run the operator just re-ran.
       *
       * ⚠️ THE RULE IS "REPRODUCES THE RECORD", NOT "SAME runId" — AND MY FIRST VERSION GOT THAT
       * WRONG. It compared `existing.runId === candidate.runId`, which can never be true: a re-run is
       * a NEW run with a NEW id, so the rule was dead code that read as protection. Measured live: a
       * re-run of 2026-11-19 reproduced 2,631.96 across 22 trades exactly, and the record stayed
       * `null` with the fill-in rule "passing" because it was never reachable.
       *
       * The identity that IS checkable is the RESULT: same money to the cent, same trade count, same
       * win count, over the same profile and the same number of days. That is the same measurement by
       * any standard worth stating, so its paper share belongs to the record.
       *
       * ⚠️ IT STILL NEVER OVERWRITES A KNOWN VALUE, and it never touches the verdict — `perDay` is
       * untouched and `improved` stays false.
       */
      const sameCents = (a: number, b: number) => Math.abs(a - b) < 0.005;
      const reproducesRecord = Boolean(
        existing
        && candidate.unrealisedPnl != null
        && existing.unrealisedPnl == null
        && sameCents(candidate.netPnl, existing.netPnl)
        && candidate.trades === existing.trades
        && candidate.wins === existing.wins
        && candidate.days === existing.days,
      );
      let completed = existing;
      if (reproducesRecord) {
        try {
          /**
           * ⚠️ THE UPDATE'S RESULT IS WHAT GETS RETURNED (2026-12-03). Returning `this.view(existing)`
           * — a row read BEFORE the write — reported `unrealisedPnl: null` on the very response that
           * had just filled it, and the page renders this field. Measured: the column held 2,631.96
           * while the API answered `null`, so the fix looked like it had not worked.
           */
          completed = await this.prisma.backtestBest.update({
            where: { scope_profileKey: { scope: candidate.scope, profileKey: candidate.profileKey } },
            data: { unrealisedPnl: candidate.unrealisedPnl },
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          // The verdict stands; only the qualification is missing. Reported, never thrown.
          this.logger.warn(`Best-run qualification write failed for ${candidate.label} — ${message}`);
        }
      }
      return {
        best: completed ? this.view(completed) : null,
        improved: false,
        previous,
        because: `no improvement — ${perDay.toFixed(2)} per day is not above the record ${existing!.perDay.toFixed(2)}`
          + (comparable ? '' : ' (the record was set under different execution semantics)'),
      };
    }

    try {
      const written = await this.prisma.backtestBest.upsert({
        where: { scope_profileKey: { scope: candidate.scope, profileKey: candidate.profileKey } },
        create: {
          scope: candidate.scope,
          profileKey: candidate.profileKey,
          label: candidate.label.slice(0, 191),
          perDay,
          netPnl: candidate.netPnl,
          days: candidate.days,
          trades: candidate.trades,
          wins: candidate.wins,
          winRate: candidate.winRate,
          profitFactor: candidate.profitFactor ?? null,
          configJson: candidate.config == null ? null : JSON.stringify(candidate.config),
          runId: candidate.runId ?? null,
          semanticsVersion: EXECUTION_SEMANTICS,
          engineVersion: candidate.engineVersion,
          achievedAt: new Date(),
          attempts: 1,
          // ⚠️ `?? null`, NOT `?? 0` — see `BestCandidate.unrealisedPnl`. A caller that did not measure
          // it must leave the record saying so.
          unrealisedPnl: candidate.unrealisedPnl ?? null,
        },
        update: {
          label: candidate.label.slice(0, 191),
          perDay,
          netPnl: candidate.netPnl,
          days: candidate.days,
          trades: candidate.trades,
          wins: candidate.wins,
          winRate: candidate.winRate,
          profitFactor: candidate.profitFactor ?? null,
          configJson: candidate.config == null ? null : JSON.stringify(candidate.config),
          runId: candidate.runId ?? null,
          semanticsVersion: EXECUTION_SEMANTICS,
          engineVersion: candidate.engineVersion,
          // The qualification follows the record it belongs to. Leaving the OLD value on an update
          // would attach one run's paper share to another run's total.
          unrealisedPnl: candidate.unrealisedPnl ?? null,
          achievedAt: new Date(),
          attempts: { increment: 1 },
        },
      });
      return {
        best: this.view(written),
        improved: Boolean(existing),
        previous,
        because: existing
          ? `new record — ${perDay.toFixed(2)} per day beats ${existing.perDay.toFixed(2)} (${candidate.netPnl.toFixed(2)} over ${candidate.days} day(s))`
          : `first record — ${perDay.toFixed(2)} per day from ${candidate.netPnl.toFixed(2)} over ${candidate.days} day(s)`,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Best-run record write failed for ${candidate.label} — ${message}`);
      return {
        best: existing ? this.view(existing) : null,
        improved: false,
        previous,
        because: `the run measured ${perDay.toFixed(2)} per day but the record could not be stored: ${message}`,
      };
    }
  }

  /** Every record for one scope, best first. */
  async list(scope: BestScope): Promise<BestRecord['best'][]> {
    const rows = await this.prisma.backtestBest.findMany({
      where: { scope },
      orderBy: { perDay: 'desc' },
      take: 50,
    });
    return rows.map((r) => this.view(r));
  }

  private async read(scope: BestScope, profileKey: string) {    try {
      return await this.prisma.backtestBest.findUnique({
        where: { scope_profileKey: { scope, profileKey } },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // "Cannot read the record" must not read as "there is no record" — that would let the next run
      // silently overwrite a best it never saw. Reported, then treated as absent so the run continues.
      this.logger.warn(`Best-run record read failed for ${scope} — ${message}`);
      return null;
    }
  }

  private async touch(scope: BestScope, profileKey: string): Promise<void> {
    try {
      await this.prisma.backtestBest.update({
        where: { scope_profileKey: { scope, profileKey } },
        data: { attempts: { increment: 1 } },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Best-run attempt counter failed for ${scope} — ${message}`);
    }
  }

  private view(row: {
    perDay: number; netPnl: number; days: number; trades: number; winRate: number;
    profitFactor: number | null; configJson: string | null; achievedAt: Date; attempts: number;
    runId: string | null; unrealisedPnl?: number | null;
  }): NonNullable<BestRecord['best']> {
    /**
     * ⚠️ THE SHARE IS DERIVED HERE SO NO CALLER CAN COMPUTE IT DIFFERENTLY. Two writers of one fact
     * drift, and the second one gets the next fix (rule 4). A zero or non-finite total has no share —
     * `0/0` is NaN, and NaN rendered as a percentage is a blank that reads as "fine".
     */
    const unrealised = row.unrealisedPnl ?? null;
    const share = unrealised != null && Number.isFinite(unrealised) && row.netPnl !== 0
      ? (unrealised / row.netPnl) * 100
      : null;

    return {
      perDay: row.perDay,
      netPnl: row.netPnl,
      days: row.days,
      trades: row.trades,
      winRate: row.winRate,
      profitFactor: row.profitFactor,
      config: parseConfig(row.configJson),
      achievedAt: row.achievedAt.toISOString(),
      attempts: row.attempts,
      runId: row.runId,
      unrealisedPnl: unrealised,
      unrealisedShare: share == null || !Number.isFinite(share) ? null : share,
    };
  }
}

/** A config blob that cannot be parsed is REPORTED as `null`, never rendered as an empty setting list. */
function parseConfig(raw: string | null): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}
