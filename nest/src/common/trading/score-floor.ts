/**
 * score-floor.ts — "is this bot's entry bar at or below the score its protocol emits when it has
 * nothing to say?" (#1275).
 *
 * ── WHY THIS EXISTS ───────────────────────────────────────────────────────────────────────────
 * A protocol does not emit 0 when no directive has anything to say — it emits whatever the
 * neutral directive readings add up to. Measured 2026-11-14 on `forex-session-v1-long`: **84.6%** of
 * 11,945 live readings were the single value **8.391608%**, i.e. raw **60 of 715** capacity. A bot
 * whose `minComposite` sits at or below that number trades the no-signal state on every bar.
 *
 * The gate that already exists (`assertCeilingAllowsActivation`) asks the opposite question — "can
 * this bar EVER be reached?" — and there was no floor check, so six active bots were below their
 * protocol's floor (measured: bars 0–10 against floors 9.89–57.14) while every surface said fine.
 *
 * ── THE COMPARISON IS `<=`, AND THAT IS THE WHOLE POINT ───────────────────────────────────────
 * A bar EQUAL to the floor trades noise exactly as reliably as one below it — the measured cliff
 * was 8.0 → −£1,002 against 8.4 → +£66 with the floor at 8.39. Treating `==` as safe would report
 * the most dangerous configuration as the boundary case.
 *
 * ── THIS IS A VERDICT, NOT AN ACTION ──────────────────────────────────────────────────────────
 * Callers decide whether to warn or refuse. Whether a below-floor bot should be REFUSED is a
 * trading-behaviour decision (register: decisions require a copied configuration / owner sign-off),
 * so this module deliberately cannot make it.
 */

export type FloorVerdict =
  /** The bar cannot be distinguished from the protocol's no-signal state. */
  | 'at-or-below-floor'
  /** The bar sits above the floor — the margin is reported, but it exists. */
  | 'above-floor'
  /** The floor or the bar could not be read. NOT "fine" — nothing was measured. */
  | 'unknown';

/**
 * @param floorPct the protocol's modal score as a percentage of configured capacity, or null when
 *   it has never been measured.
 * @param bar the bot's `minComposite`, as the gate compares it — a percentage.
 */
export function floorVerdict(floorPct: number | null | undefined, bar: number | null | undefined): FloorVerdict {
  const floor = Number(floorPct);
  const b = Number(bar);
  // ⚠️ `null <= 0` is TRUE in JS (`null` coerces to 0). A missing measurement must not read as a
  // floor of zero, which would report every bot as "above floor" — the silent-GREEN this repo keeps
  // re-finding. Guard both inputs explicitly before comparing.
  if (floorPct == null || bar == null) return 'unknown';
  if (!Number.isFinite(floor) || !Number.isFinite(b)) return 'unknown';
  return b <= floor ? 'at-or-below-floor' : 'above-floor';
}

/** The margin in percentage points, for a message that shows the reader how thin it is. */
export function floorMarginPct(floorPct: number | null | undefined, bar: number | null | undefined): number | null {
  if (floorVerdict(floorPct, bar) === 'unknown') return null;
  return Number(bar) - Number(floorPct);
}
