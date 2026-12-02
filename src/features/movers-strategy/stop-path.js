/**
 * stop-path.js — the stop's history for one trade, as a summary a table cell can hold and a panel can open.
 *
 * ── WHY THIS EXISTS (2026-12-02) ───────────────────────────────────────────────────────────────────
 * A trade recorded only the level it ENDED at. So "the trail protected this position" and "the stop never
 * moved and the trade gave everything back" produced **identical output** — the single most expensive
 * ambiguity on a movers page, where a 20% stop sits inside a 14%-per-bar range.
 *
 * The engine now carries every tightening (`stopMoves`), and this module turns that list into:
 *   `adjustSummary`  — a cell: "3 moves · trail" or `none`
 *   `adjustDetail`   — a row per move: when, from → to, and which rule
 *   `protectionGap`  — how much of the peak was unprotected when the trade closed
 *
 * ⚠️ `moves: []` IS A RESULT, NOT AN ABSENCE. It means the stop never moved. The page must say "none"
 * rather than render nothing, because a blank cell reads as "no data" and hides the finding.
 */

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

const REASON_LABEL = {
  lock: 'lock to breakeven',
  trail: 'trail',
  step: 'step tightening',
};

/**
 * @param {{stopMoves?: Array<{timeMs:number, from:number, to:number, reason:string, gainPct:number}>,
 *          maxFavourablePct?:number|null, entryPrice?:number, exitPrice?:number}} trade
 * @returns {{
 *   moves: Array<{clock:string, from:number, to:number, reason:string, reasonLabel:string, gainPct:number, tightenedPct:number}>,
 *   count: number,
 *   reasons: string[],
 *   summary: string,
 *   protectionGap: number|null,
 * }}
 *   `protectionGap` is peak-during-life minus what the trade actually kept, in percentage points — how
 *   much of the best moment the exit gave back. `null` when the peak was never recorded.
 */
export function stopPath(trade) {
  const raw = Array.isArray(trade?.stopMoves) ? trade.stopMoves : [];

  const moves = raw
    .filter((m) => m && Number.isFinite(m.from) && Number.isFinite(m.to))
    .map((m) => {
      const tightenedPct = m.from > 0 ? ((m.to - m.from) / m.from) * 100 : 0;
      return {
        /**
         * ⚠️ `timeMs` IS EPOCH MILLISECONDS from the engine, and the page runs on the UTC clock. Slicing
         * an ISO string is not available here, so it is converted once, here, rather than in three places.
         */
        clock: Number.isFinite(m.timeMs) ? new Date(m.timeMs).toISOString().slice(11, 16) : '—',
        from: m.from,
        to: m.to,
        reason: String(m.reason ?? 'unknown'),
        reasonLabel: REASON_LABEL[m.reason] ?? String(m.reason ?? 'unknown'),
        gainPct: num(m.gainPct) ?? 0,
        tightenedPct,
      };
    });

  const reasons = [...new Set(moves.map((m) => m.reason))];

  const summary = moves.length === 0
    ? 'none'
    : `${moves.length} move${moves.length === 1 ? '' : 's'} · ${reasons.map((r) => REASON_LABEL[r] ?? r).join(' · ')}`;

  /**
   * ⚠️ THE PEAK MUST BE RECORDED FOR THIS TO MEAN ANYTHING. `maxFavourablePct` is null on runs from
   * before 2026-10-29, and a null peak against a real exit would compute a gap out of nothing.
   */
  const peak = num(trade?.maxFavourablePct);
  const entry = num(trade?.entryPrice);
  const exit = num(trade?.exitPrice);
  /**
   * ⚠️ ROUNDED AT THE BOUNDARY. `(120/100 - 1) * 100` is `20.000000000000004` in binary floating point,
   * so an unrounded gap never equals the number a reader sees and any equality test on it fails for a
   * reason that has nothing to do with the trade. Two decimals is more precision than a percentage-point
   * statistic needs and enough to keep the value stable.
   */
  const kept = entry && exit && entry > 0 ? ((exit / entry) - 1) * 100 : null;
  const protectionGap = peak !== null && kept !== null
    ? Number((peak - kept).toFixed(2))
    : null;

  return { moves, count: moves.length, reasons, summary, protectionGap };
}

/**
 * `NULL` MEANS "NOTHING TO JUDGE" — a null peak is printed as `—` by the caller, never as `0`, because
 * "the exit gave back nothing" and "the peak was never recorded" are different claims.
 */
export function formatGap(gap) {
  if (typeof gap !== 'number' || !Number.isFinite(gap)) return '—';
  return `${gap.toFixed(0)}pp`;
}
