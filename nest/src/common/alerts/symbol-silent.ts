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
 *   strategy_signal_queue rows created:     0 in 24h (newest 2026-11-05)
 *   decision_log EXECUTED:                  0
 *   decision_log BLOCKED:                   0   → the alert printed "never blocked"
 *
 * `strategy_signal_queue` is written on a SIGNAL, so zero queue rows means **the score never cleared
 * the bot's bar**. No gate was ever reached because there was nothing to gate. The path is not broken;
 * the threshold was not met — which is a strategy/market observation, not a fault.
 *
 * ⇒ **Absence of a block does not mean the path broke.** It can mean nothing was ever put on the path.
 * Those are different diagnoses and they lead to different actions, so the message must not merge
 * them, and a symbol with no queue entry must never be told it has a broken path.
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
  /** `warning` only when something actually reached the path and stopped. */
  severity: 'warning' | 'info';
  /** The closing sentence(s). Written so it cannot assert a broken path nothing measured. */
  conclusion: string;
}

/**
 * Split the silent set by stage and write a conclusion that matches what was actually observed.
 *
 * ⚠️ The conclusion is the whole point. A message that lists two different stages and then explains
 * both as "a broken path" is worse than one that lists none, because the reader stops looking.
 */
export function summariseSilentSymbols(rows: SilentSymbolRow[]): SilentSummary {
  const stalled = rows.filter((r) => silentStage(r) === 'enqueued-never-executed');
  const neverSignalled = rows.filter((r) => silentStage(r) === 'never-signalled');

  const parts: string[] = [];
  if (stalled.length > 0) {
    parts.push(
      'Enqueued but never executed is usually a broken PATH, not a quiet market — a queue entry existed and nothing consumed it.',
    );
  }
  if (neverSignalled.length > 0) {
    parts.push(
      'No queue entry means the score never cleared its bot\'s entry bar, so no gate was reached: that is a threshold or market-state matter, and editing the path will not change it.',
    );
  }

  return {
    stalled,
    neverSignalled,
    severity: stalled.length > 0 ? 'warning' : 'info',
    conclusion: parts.join(' '),
  };
}
