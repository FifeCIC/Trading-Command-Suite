/**
 * exit-mix.ts — how a population of trades ended, counted ONCE.
 *
 * ── WHY THIS IS A MODULE AND NOT TWO LOOPS (2026-12-03) ─────────────────────────────────────────
 * The count was inline in `selection-run.service.ts`, and a SECOND population was added beside it by
 * the admission filter (#1325) without a matching second count. Measured on
 * `movers-winners-2026-11-11` in `admission: 'portfolio'` mode:
 *
 *     trades: 12      exitMix: { tp: 5, sl: 22, eod: 2 }   → sums to 29
 *
 * Twenty-two stop-outs on twelve trades is impossible, and nothing errored — the reader simply gets a
 * mix describing a population the row does not claim to describe. The file's own comment above the
 * original loop said *"COUNTED FROM `kept`, the SAME population as `trades`, so the mix always sums to
 * the trade count a reader sees"* — the invariant was stated, then broken by a later edit one screen
 * down. One implementation, called at both sites, is what makes that shape impossible.
 *
 * ── THE RULE ────────────────────────────────────────────────────────────────────────────────────
 * ⚠️ `sum(countExitMix(x)) === x.length`, always. A test asserts it over every reason the engine
 * emits, plus an unknown reason, so the invariant cannot be lost by adding a new exit type.
 */

export interface ExitMix {
  /** Position reached its target. */
  tp: number;
  /** Position was stopped out. */
  sl: number;
  /** A tightened stop ended it. */
  trail: number;
  /** The bot's own max-hold clock ended it. */
  time: number;
  /** The dataset ran out while the position was open — UNREALISED. */
  eod: number;
  /** A declared session boundary closed it. */
  session: number;
}

/** A zeroed mix, so a row always renders `0` rather than a blank moved from. */
export function emptyExitMix(): ExitMix {
  return { tp: 0, sl: 0, trail: 0, time: 0, eod: 0, session: 0 };
}

/**
 * Count how a set of trades ended.
 *
 * ⚠️ AN UNRECOGNISED REASON IS NOT COUNTED — and that is why the caller must compare the sum to the
 * population size. A new exit reason added to the engine without adding it here would make the mix
 * quietly smaller than `trades`, which is the same defect in the other direction; `exit-mix.spec.ts`
 * pins the sum so that shows up as a failing test rather than a plausible number.
 */
export function countExitMix(trades: ReadonlyArray<{ exitReason?: unknown }>): ExitMix {
  const mix = emptyExitMix();
  for (const t of trades) {
    const r = String(t.exitReason ?? '').toUpperCase();
    if (r === 'TP' || r === 'TARGET') mix.tp += 1;
    else if (r === 'SL') mix.sl += 1;
    else if (r === 'TRAIL') mix.trail += 1;
    else if (r === 'TIME') mix.time += 1;
    else if (r === 'EOD') mix.eod += 1;
    else if (r === 'SESSION') mix.session += 1;
  }
  return mix;
}
