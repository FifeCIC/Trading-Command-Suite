/**
 * pl-mix.js — how much of a run's P/L actually happened.
 *
 * ── WHY THIS EXISTS (2026-12-02) ─────────────────────────────────────────────────────────────────
 * The owner asked why the day with the biggest mover (+430% on NXXT) made the LEAST money, and
 * whether the strategy had a flaw. Measured on 2026-11-11, it does not: that symbol is the only one
 * whose trades actually CLOSED. Everything else ended because the data ran out.
 *
 *   154 of 186 kept trades ended at EOD — a mark, not a close — and they carried +18,684.35.
 *   The 32 trades that really closed carried −431.13.
 *
 * So the day's headline "+18,253" was **102.4% unrealised**: the realised population lost money and
 * a paper gain covered it. The server already reports both halves in `exitDivergence`; the page
 * discarded the EOD half, because its note was gated on `trailExits`. A quantity that is computed
 * and thrown away is the silent-failure shape this project designs against.
 *
 * ⚠️ THIS MODULE DOES NOT RE-DECIDE ANYTHING. No exit is re-mapped and no trade is removed from a
 * total — the simulation really ended those trades and their P/L is real to the simulation. It
 * SPLITS one number into the two things a reader must not confuse: money that happened, and money
 * that is currently a position.
 */

/**
 * @typedef {{ total?: number, unrealised?: number }} MixInput
 *   `total` is the run's Σ P/L over the same population `unrealised` is measured on. The caller is
 *   responsible for that — see the warning on `plMix`.
 */

/**
 * ⚠️ `-0` IS NORMALISED TO `0`. `total - unrealised` on two equal floats leaves a residue like
 * `-1.4e-13`, which rounds to `-0` and renders as **`−0.00`** — a "tiny loss" that is really exactly
 * nothing. Measured on the 20 Nov run, where every trade was a mark: realised was `-0.00` beside
 * `all marked, none realised`. Same class as a worst-excursion of `0` printing as `-0.0%`.
 */
const money = (n) => {
  const r = Math.round(n * 100) / 100;
  return Object.is(r, -0) ? 0 : r;
};

/**
 * Split Σ P/L into realised and unrealised.
 *
 * @param {MixInput} input
 * @returns {{
 *   total: number, realised: number, unrealised: number,
 *   paperShare: number|null,
 *   state: 'none'|'all'|'most'|'some'|'unknown',
 * }}
 *
 * ⚠️ `state` IS THE FIELD THE UI READS, NOT `paperShare`. A share above 100% is arithmetically
 * correct (realised is negative) and completely useless as a badge — "102.4%" reads as a glitch.
 * `all` says what happened: nothing that closed made money. `unknown` is a REPORTED state for a run
 * that reported no total at all; it must never render as `none`.
 */
export function plMix(input) {
  /**
   * ⚠️ `Number(null)` IS `0`, so a plain coercion turns a MISSING total into a reported zero and the
   * split then answers confidently about a figure nothing supplied. Absent stays absent.
   */
  const num = (v) => (v === null || v === undefined ? NaN : Number(v));
  const total = num(input?.total);
  const unrealisedRaw = num(input?.unrealised);

  // A run that reported no total cannot be split. Saying "0% unrealised" here would be a confident
  // answer to a question nothing answered.
  if (!Number.isFinite(total) || !Number.isFinite(unrealisedRaw)) {
    return { total: 0, realised: 0, unrealised: 0, paperShare: null, state: 'unknown' };
  }

  const unrealised = money(unrealisedRaw);
  const realised = money(total - unrealised);
  /**
   * A zero total has no share: `0/0` is NaN, and NaN rendered as a percentage is a blank that reads
   * as "fine". With nothing at all on either side the honest state is `none`.
   */
  if (total === 0 && unrealised === 0) {
    return { total: 0, realised: 0, unrealised: 0, paperShare: null, state: 'none' };
  }

  const paperShare = (unrealised / total) * 100;
  const gain = Math.max(realised, 0) + Math.max(unrealised, 0);
  const paperFraction = gain > 0 ? Math.max(unrealised, 0) / gain : 0;

  let state;
  if (Math.max(unrealised, 0) === 0) state = 'some';
  else if (Math.max(realised, 0) === 0) state = 'all';
  else if (paperFraction >= 0.5) state = 'most';
  else state = 'some';

  return { total: money(total), realised, unrealised, paperShare, state };
}

/**
 * The same split across several days.
 *
 * ⚠️ THE MIX IS SUMMED IN MONEY, NEVER AVERAGED FROM SHARES. Five days at 40% paper is not "40%
 * paper" if one of them carries ten times the P/L of the others; averaging percentages across days
 * with different totals is the same defect as adding medians.
 */
export function aggregateMix(days) {
  const list = Array.isArray(days) ? days.filter(Boolean) : [];
  if (!list.length) return plMix(null);
  return plMix({
    total: list.reduce((a, d) => a + (Number(d.total) || 0), 0),
    unrealised: list.reduce((a, d) => a + (Number(d.unrealised) || 0), 0),
  });
}

/**
 * The five-word-maximum cell text.
 *
 * ⚠️ EVERY ONE OF THESE IS A CLAIM ABOUT MONEY, so each names the SIDE it leans to rather than a
 * percentage a reader must interpret. `all` is the one that changes how a total may be read.
 */
export function mixLabel(state) {
  switch (state) {
    case 'all': return 'all marked, none realised';
    case 'most': return 'mostly marked';
    case 'some': return 'mostly realised';
    case 'none': return 'no P/L to split';
    default: return 'split unknown';
  }
}

/** The percentage form, or `null` where a share does not exist or is not meaningful. */
export function mixShare(mix) {
  if (!mix || mix.paperShare == null) return null;
  const share = mix.paperShare;
  // Above 100 the realised half is negative, so the figure is `all` — the share adds nothing and
  // reads as a bug. The state already carries that fact.
  if (share > 100) return null;
  return Math.max(0, Math.min(100, share));
}

const fmtMoney = (n) => (n < 0 ? '−' : '+')
  + Math.abs(n).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/**
 * The chips that qualify a Σ P/L, built here so the tone is DERIVED rather than chosen per surface.
 *
 * ⚠️ TONE IS A CLAIM (`QualifierStrip`'s own rule). `all` gets `risk` because it says the realised
 * population lost money and a paper gain covered it — that is the state in which a total must not be
 * read as a result. `muted` is kept for "not reported" and never borrows `ok`.
 *
 * @param {ReturnType<typeof plMix>} mix
 * @param {{ trades?: number, markedCount?: number, days?: number }} [ctx]
 */
export function plMixChips(mix, ctx = {}) {
  const trades = Number(ctx.trades) || 0;
  const marked = Number(ctx.markedCount) || 0;
  const days = Number(ctx.days) || 0;

  if (!mix || mix.state === 'unknown') {
    return [{
      code: 'pl-mix',
      tone: 'muted',
      label: 'P/L split',
      value: 'not reported',
      detail: 'These runs reported no unrealised figure, so the totals cannot be separated into money that closed and money still held.',
      meaning: 'Cannot judge — this is not the same as "fully realised".',
    }];
  }
  if (mix.state === 'none') return [];

  const scope = days > 1 ? ` across ${days} days` : '';
  const tone = mix.state === 'all' ? 'risk' : mix.state === 'most' ? 'warn' : 'ok';
  const label = mix.state === 'all' ? 'P/L is a mark' : mix.state === 'most' ? 'P/L mostly a mark' : 'P/L realised';

  return [{
    code: 'pl-mix',
    tone,
    label,
    value: trades ? `${marked} of ${trades} marked` : mixLabel(mix.state),
    detail: `Realised ${fmtMoney(mix.realised)} from the trades that actually closed; ${fmtMoney(mix.unrealised)} is a mark on positions still open when the data ended${scope}.`,
    meaning: mix.state === 'all'
      ? 'Nothing that closed made money. The total is a position value, not a result — it would change in the account.'
      : mix.state === 'most'
        ? 'More than half the total depends on positions that never closed, so the figure moves with wherever the price ended up.'
        : 'Most of the total came from trades that closed, so it is largely a result rather than a mark.',
  }];
}
