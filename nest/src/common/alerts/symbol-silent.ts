/**
 * symbol-silent.ts — WHICH STAGE stopped a symbol that scores but never trades (#1318).
 *
 * ── THE DEFECT THIS REPLACES ──────────────────────────────────────────────────────────────────
 * `checkSymbolSilent()` ended its message with *"A symbol that is scored continuously and never
 * trades is usually a broken PATH, not a quiet market."* That is an INFERENCE, and the measurement
 * behind it does not support it.
 *
 * Measured 2026-12-01 for EURUSD (the symbol the live `TCS-ALERT-SYMBOL-SILENT` fault names first):
 *
 *   score rows in ~8.5h:                    1,410
 *   decision_log OBSERVED:                  125  — `dxy-sensitivity-v1-long: composite=126 signal=STRONG_BUY`
 *   decision_log BLOCKED / EXECUTED:        0 / 0
 *   strategy_signal_queue rows, 24h:        0 (newest 2026-11-05)
 *
 * ⇒ **A strong signal was OBSERVED and nothing was enqueued — BUT THAT OBSERVED ROW IS NOT EVIDENCE
 * ABOUT THE BOT PATH.** `decision_log` `OBSERVED` means *nothing consumes this row* (#971): it is a
 * ladder envelope built by `buildBestLadder`, which scores protocols **with no bot attached** for the
 * public signal feed. Measured 2026-12-01: **3,857 of 3,857** OBSERVED rows in 24h carried an empty
 * `strategyId`.
 *
 * ⚠️ **AND THAT CORRECTS MY SECOND READING.** The first draft of this file said "the score never
 * cleared the bar" (inferred from the queue count alone). The second said "a strong signal WAS
 * observed, so this is not simply a quiet market" — inferred from OBSERVED rows that turn out to be
 * the ladder. **Both were guesses wearing a measurement's clothes.** What the data actually says is in
 * `protocol_score_status`, which records the reason per protocol: EURUSD's `dxy-sensitivity-v1-long`
 * was **`no-data`** (7 symbols resolved, **0** scored) and `eurusd-macro-v1-long` was
 * **`no-symbols`**, while `forex-session-v1-long` was **`scoring`** (8 of 15 directional) — which is
 * exactly the protocol whose symbols DO get queue rows.
 *
 * ⇒ The alert can state the stage (nothing was enqueued, so no gate was reached) and must point the
 * reader at `protocol_score_status` for the reason. It must NOT explain the absence itself.
 */

export type SilentStage =
  /** Never produced a queue entry in the window — the score did not clear the bar. */
  | 'never-signalled'
  /** A queue entry existed and no execution followed — THIS is the broken-path shape. */
  | 'enqueued-never-executed';

export interface SilentSymbolRow {
  sym: string;
  scores: number;
  executed: number;
  blocked: number;
  reason: string | null;
  /** Queue rows for this symbol TOUCHED in the window (created, refreshed on re-signal, or closed). */
  queued: number;
}

export function silentStage(row: Pick<SilentSymbolRow, 'queued'>): SilentStage {
  // ⚠️ `queued` of null/undefined is "not measured", which must not be read as zero — a caller that
  // has not run the query gets `enqueued-never-executed` (the conservative, actionable branch) rather
  // than being told the symbol never signalled on no evidence at all.
  if (row.queued == null) return 'enqueued-never-executed';
  return Number(row.queued) > 0 ? 'enqueued-never-executed' : 'never-signalled';
}

/** One symbol, as the alert prints it. The stage changes the wording, never the numbers. */
export function silentSymbolLine(row: SilentSymbolRow): string {
  const stage = silentStage(row);
  const trades = `${row.executed} trades`;
  const queue = stage === 'never-signalled' ? 'no queue entry' : `${row.queued} queued`;
  const block = row.blocked
    ? `, blocked ${row.blocked}× — ${row.reason ?? 'no reason recorded'}`
    : ', never blocked';
  return `${row.sym} (${row.scores} scores, ${trades}, ${queue}${block})`;
}

export interface SilentSummary {
  stalled: SilentSymbolRow[];
  neverSignalled: SilentSymbolRow[];
  /** Severity for the alert row. */
  severity: 'warning' | 'info';
  /** The closing sentence(s). Written so it cannot assert a cause nothing measured. */
  conclusion: string;
}

/**
 * Split the silent set by stage and write a conclusion that matches what was actually observed.
 *
 * ⚠️ The conclusion is the whole point. A message that lists two different stages and then explains
 * both as "a broken path" is worse than one that lists none, because the reader stops looking.
 * ⚠️ And the group with NO queue entry gets no cause at all: measured 2026-12-01, EURUSD was
 * `OBSERVED … signal=STRONG_BUY` 125 times and enqueued zero times, so "the bar was too high" and
 * "enqueueing is broken" are both consistent with the evidence. Naming either would be a guess.
 */
export function summariseSilentSymbols(rows: SilentSymbolRow[]): SilentSummary {
  const stalled = rows.filter((r) => silentStage(r) === 'enqueued-never-executed');
  const neverSignalled = rows.filter((r) => silentStage(r) === 'never-signalled');

  const parts: string[] = [];
  if (stalled.length > 0) {
    parts.push(
      'Enqueued but never executed: a queue entry existed and nothing consumed it — that is the stage to look at first.',
    );
  }
  if (neverSignalled.length > 0) {
    parts.push(
      'No queue entry was written in the window, so nothing reached a pre-trade gate. ⚠️ `OBSERVED` rows in decision_log are NOT evidence against that — they are ladder envelopes with no bot attached (#971). Read `protocol_score_status` for the protocol\'s own reason; `no-data` and `no-symbols` are the usual ones.',
    );
  }

  return {
    stalled,
    neverSignalled,
    // ⚠️ NOT downgraded for the never-enqueued group. The first draft called that group `info` on the
    // assumption it was "just the threshold"; the OBSERVED rows above disprove the assumption, and an
    // unexplained break between signal and queue is not something to soften.
    severity: 'warning',
    conclusion: parts.join(' '),
  };
}
