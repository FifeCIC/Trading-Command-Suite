/**
 * exit-mix.js — HOW the counted trades ended, which is the fact the page was missing.
 *
 * ── WHY THIS EXISTS (measured 2026-12-01) ──────────────────────────────────────────────────────────
 * A reader compared two days and could not reconcile them:
 *
 *   Wed 11 Nov · NXXT +430.3% · 29 trades · 17.2% win · +229.49
 *   Thu 19 Nov · ELOG +23.2%  · 22 trades · 95.5% win · +2,631.96
 *
 * The biggest mover made the least money and won the fewest trades. Nothing on screen explained it,
 * because every column described ENTRY — price, rank, count, win rate — and none described EXIT. The
 * server now ships `perSymbol[].exitMix`, and the answer is in it:
 *
 *   NXXT 11 Nov: 22 of 29 stopped out. The stock's average 5-minute bar spans 14.3% of its price, so a
 *                20% stop is ~1.4 bars of noise — it is hit by movement, not by being wrong.
 *   ELOG 19 Nov: 0 stopped, and ALL 22 ended with the data — every one still OPEN. Its +2,631.96 is a
 *                mark-to-market of unrealised positions, and 95.5% is "how many were up at the last bar",
 *                not "how many closed profitably".
 *
 * ⚠️ `open` (EOD) IS NOT A LOSS AND NOT A WIN. It is a position the run never closed, so its P/L is a
 * mark. Folding it into a win rate is what made the 95.5% look like a property of the strategy.
 */

const KINDS = ['tp', 'sl', 'trail', 'time', 'session', 'open'];

/** Zero mix — so a missing field renders as zeros rather than as blanks in six places. */
function emptyMix() {
  return { tp: 0, sl: 0, trail: 0, time: 0, session: 0, open: 0 };
}

/**
 * @param {Array<{exitMix?: {tp?:number,sl?:number,trail?:number,time?:number,eod?:number,session?:number}}>} perSymbol
 * @returns {{tp:number,sl:number,trail:number,time:number,session:number,open:number,total:number,closed:number,closedShare:number|null}}
 *   `closedShare` is the share of trades that ended on a DECISION the account also makes (target, stop,
 *   trail, time stop, session boundary) — everything except `open`. `null` when there were no trades,
 *   because "0% closed" and "no trades" are different facts.
 */
export function sumExitMix(perSymbol) {
  const mix = emptyMix();
  for (const s of Array.isArray(perSymbol) ? perSymbol : []) {
    const m = s?.exitMix;
    if (!m) continue;
    mix.tp += Number(m.tp ?? 0);
    mix.sl += Number(m.sl ?? 0);
    mix.trail += Number(m.trail ?? 0);
    mix.time += Number(m.time ?? 0);
    mix.session += Number(m.session ?? 0);
    // `eod` is the server's name; `open` is what it MEANS. Renamed once, here, rather than in six
    // call sites that would each have to remember the mapping.
    mix.open += Number(m.eod ?? 0);
  }
  const total = KINDS.reduce((a, k) => a + mix[k], 0);
  return { ...mix, total, closed: total - mix.open, closedShare: total ? (total - mix.open) / total : null };
}

/**
 * The one-line form for a table cell — only the kinds that OCCURRED, largest first.
 *
 * ⚠️ `open` LEADS when it is present, and is never hidden. It is the kind that changes how the row may
 * be read, and a mix that printed "5 TP" while omitting "19 open" would be technically true and
 * actively misleading.
 */
export function exitSummary(mix) {
  if (!mix || !mix.total) return null;
  const parts = [];
  if (mix.open) parts.push(`${mix.open} open`);
  if (mix.sl) parts.push(`${mix.sl} stopped`);
  if (mix.tp) parts.push(`${mix.tp} target`);
  if (mix.trail) parts.push(`${mix.trail} trail`);
  if (mix.time) parts.push(`${mix.time} time`);
  if (mix.session) parts.push(`${mix.session} session`);
  return parts.join(' · ');
}

/**
 * How a day may be read, as a state rather than a sentence.
 *
 * ⚠️ THREE STATES, NOT TWO. `all-open` and `mostly-open` are different: the first is a pure mark (no
 * live event at all), the second is a result with a large unrealised share — and the existing
 * `decision-exits` verdict calls BOTH "a result", because its rule is `eod < trades` (one closed trade
 * is enough). That threshold is why 12 Nov reads as a result with 19 of 20 positions still open. This
 * exposes the share so the reader is not asked to trust the verdict alone.
 */
export function readState(mix) {
  if (!mix || !mix.total) return { id: 'none', label: 'no trades', tone: 'muted' };
  if (mix.open === mix.total) return { id: 'all-open', label: 'mark only', tone: 'warn' };
  if (mix.closedShare !== null && mix.closedShare < 0.5) return { id: 'mostly-open', label: 'mostly open', tone: 'warn' };
  return { id: 'closed', label: 'result', tone: 'ok' };
}
