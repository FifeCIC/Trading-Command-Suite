/**
 * run-summary.ts — the same run, with the two heavy arrays dropped.
 *
 * ── WHY THIS EXISTS ─────────────────────────────────────────────────────────────────────────────
 * Measured 2026-12-03 on `backtestrun 52e77b84` (63 trades):
 *
 *     scoreSeries   43.6 KB   (one entry per bar)
 *     trades        21.6 KB   (one entry per trade, 16 fields)
 *     tradeTotals    0.9 KB   ← already contains wins, avg P/L, excursions and per-exit breakdown
 *     ──────────────────────
 *     full payload  70.0 KB      summary payload  3.4 KB   (−95%)
 *
 * Almost every investigation begins by asking "how did the exits look?" and receives 70 KB to answer
 * a question that `tradeTotals` already holds in 0.9 KB. That is not just a token cost: a reader that
 * receives `trades` will compute its own totals, and now two totals exist that can disagree.
 *
 * ── THE RULE THIS ENFORCES ──────────────────────────────────────────────────────────────────────
 * ⚠️ THE SUMMARY IS DERIVED FROM THE FULL RESULT, NEVER COMPUTED SEPARATELY. This module deletes keys;
 * it does not add them. That is the whole design: two aggregations over the same trades will drift,
 * and the one nobody is looking at drifts silently (`tradeTotals` is already the single shared
 * implementation — `score-maths.tradeTotals` — used by both the live run and the stored read).
 *
 * ⚠️ `omitted` IS PART OF THE CONTRACT, NOT DECORATION. It carries the row counts that were dropped,
 * so a reader can tell three different situations apart that otherwise look identical:
 *   · a 0-trade run (nothing was there),
 *   · a stripped summary (the data exists — fetch the full route),
 *   · a run whose trades failed to persist (0 of 0, which is a defect, not an empty run).
 * A summary with no such field makes "no trades" and "I removed the trades" the same JSON.
 */

/** The keys this summary removes. Named so a test can assert the list rather than a magic string. */
export const OMITTED_KEYS = ['trades', 'scoreSeries'] as const;

/** How many rows were dropped, per key. Counts, not booleans — see the note above. */
export interface OmittedCounts {
  trades: number;
  scoreSeries: number;
}

export interface RunSummary {
  /** Row counts removed from the full payload, so an empty array is distinguishable from absent. */
  omitted: OmittedCounts;
  [key: string]: unknown;
}

function countOf(value: unknown): number {
  if (Array.isArray(value)) return value.length;
  if (value && typeof value === 'object') return Object.keys(value as object).length;
  return 0;
}

/**
 * Strip the two heavy arrays from a full backtest result.
 *
 * Pure: no Prisma, no clock, no Nest. Returns a NEW object — the input is never mutated, because the
 * caller may still be serving it to another reader.
 *
 * @param result a full `getResult(runId)` payload
 * @returns the same payload without `trades` / `scoreSeries`, plus `omitted` counts
 */
export function summariseRun(result: Record<string, unknown> | null | undefined): RunSummary | null {
  // A missing run is null here and 404 at the controller — never an empty summary, which would
  // render as "this run has no trades" for a run that does not exist.
  if (!result || typeof result !== 'object') return null;

  const out: RunSummary = { ...result, omitted: { trades: 0, scoreSeries: 0 } };
  for (const key of OMITTED_KEYS) {
    out.omitted[key] = countOf((result as Record<string, unknown>)[key]);
    delete out[key];
  }
  return out;
}
