/**
 * use-pl-reality.js — HOW MUCH OF A RUN'S P/L ACTUALLY HAPPENED, as one hook.
 *
 * ── WHY THIS IS A MODULE AND NOT FOUR `useMemo`s IN THE PAGE (2026-12-03) ─────────────────────────
 * The page crossed the 2,000-line band (`audit-code-health.cjs`) and the honest response to that is a
 * split, not a ratified exemption. These four memos are the cohesive block: every one of them answers
 * a form of the same question — *what part of this number is real?* — and they shared a page scope
 * only because that is where they were first needed.
 *
 * ⚠️ IT IS A HOOK, NOT A COMPONENT, because the four answers are rendered in THREE different places
 * on the page (a chip strip above the tiles, a tile inside the grid, and step 3's collapsed header).
 * A component would have to be mounted three times or own a layout it does not control.
 *
 * ⚠️ IT IS ALSO NOT IN `src/core`: it reads `okRuns` — the movers page's own run shape, with its own
 * field names. A core utility that knows about `exitDivergence.eodPnl` is not a core utility.
 */
import { useMemo } from 'react';
import { aggregateMix, plMix } from './pl-mix.js';

/**
 * @param {Array<object>} okRuns the runs that produced a result, in execution order.
 */
export function usePlReality(okRuns) {
  /**
   * ── WHAT THESE DAYS COULD NOT REPRODUCE LIVE (2026-11-23, corrected 2026-12-02) ─────────────────
   * Each day's response carries `exitDivergence` over the population its tiles describe. A movers run
   * is where the trail matters most — the strategy is tuned toward letting a move run — so the reader
   * needs to know how much of the result would not have happened in the account, where the live
   * guardian only RECORDS the trail decision (#936).
   *
   * 🛑 IT USED TO REPORT HALF THE GAP AND SILENTLY DROP THE LARGER HALF (measured 2026-12-02). The
   * block returned `null` unless `trailExits > 0`, so on 2026-11-11 — a day with ZERO trail exits and
   * **154 of 186 trades ending at EOD for +18,684.35**, i.e. 102% of the headline P/L — it rendered
   * nothing at all. The server reported it; the page discarded it because the gate asked one
   * question. That is the "computed and thrown away" shape this page exists to avoid, and it hid the
   * answer to the owner's own question about why the biggest mover made the least money.
   *
   * ⚠️ REPORT ONLY. Nothing here re-decides an exit or hides a trade: the trail exits are real fills
   * in the simulation and stay in every figure above. `null` only when a day reported NO divergence
   * and no marks — an absent note means "fully reproducible", and a zero-row block would imply a
   * mechanism was checked and found fine.
   */
  const liveGapView = useMemo(() => {
    const rows = okRuns.map((r) => r.exitDivergence).filter(Boolean);
    if (!rows.length) return null;
    const trailExits = rows.reduce((a, d) => a + (d.trailExits ?? 0), 0);
    const eodExits = rows.reduce((a, d) => a + (d.eodExits ?? 0), 0);
    const trades = rows.reduce((a, d) => a + (d.trades ?? 0), 0);
    const trailPnl = rows.reduce((a, d) => a + (d.trailPnl ?? 0), 0);
    const eodPnl = rows.reduce((a, d) => a + (d.eodPnl ?? 0), 0);
    if (!trailExits && !eodExits) return null;
    return {
      trailExits,
      eodExits,
      trades,
      trailPnl,
      eodPnl,
      withGap: rows.filter((d) => (d.trailExits ?? 0) + (d.eodExits ?? 0) > 0).length,
      days: rows.length,
    };
  }, [okRuns]);

  /**
   * How much of the P/L above actually happened. `exitDivergence.eodPnl` is the marked half, and it
   * is summed over the same days the tiles describe — so the split always adds back to the tile.
   *
   * ⚠️ SUMMED FROM MONEY, NEVER AVERAGED FROM PER-DAY SHARES. A five-day average of percentages
   * across days with different totals is the same defect as adding medians.
   */
  const plMixView = useMemo(() => {
    const totals = okRuns.map((r) => ({
      total: Number(r?.totals?.netPnl) || 0,
      unrealised: Number(r?.exitDivergence?.eodPnl) || 0,
    }));
    return aggregateMix(totals);
  }, [okRuns]);

  /**
   * ── HOW MUCH OF THE **RECORD** ACTUALLY HAPPENED (2026-12-03) ──────────────────────────────────
   *
   * ⚠️ THIS IS A DIFFERENT RUN FROM `plMixView`. That one describes the days just measured; this one
   * describes the best result ever stored, which may be from any day. Measured: the stored best was
   * **18,253.22 per day** with **154 of 186 trades at EOD for +18,684.35** against a REALISED
   * **−431.13** — so the app answered "has this ever been better?" with a number that never closed,
   * and no real result could beat it.
   *
   * The LAST run's `best` is the freshest read of the record, exactly as `buildBestView` uses it.
   */
  const recordMix = useMemo(() => {
    const best = okRuns[okRuns.length - 1]?.best?.best;
    if (!best) return null;
    return plMix({ total: best.netPnl, unrealised: best.unrealisedPnl });
  }, [okRuns]);

  /**
   * One chip per quantity the server reports on `exitDivergence`, so a gap cannot be computed and
   * then dropped for want of a branch.
   *
   * ⚠️ THE MARKED-TRADE COUNT IS NOT REPEATED HERE (2026-12-02). `plMixChips()` already states it —
   * "154 of 186 marked" — with a tone derived from the share. Rendering it a second time three inches
   * lower produced two centred chips carrying the same number, which is the duplication this page has
   * been de-duplicated for twice before. What belongs here is only what the P/L split cannot express:
   * that some of those closes exist in a run and not in the account (#936).
   */
  const liveGapChips = useMemo(() => {
    if (!liveGapView) return [];
    const chips = [];
    if (liveGapView.trailExits > 0) {
      chips.push({
        code: 'trail',
        tone: 'warn',
        label: 'Trail exits',
        value: `${liveGapView.trailExits} of ${liveGapView.trades}`,
        detail: 'Those trades exited on a tightened stop. The live guardian only RECORDS the trail decision and moves nothing (#936), so these exits would not have happened in the account.',
        meaning: 'A result leaning on the trail is an upper bound until #936 is resolved.',
      });
    }
    return chips;
  }, [liveGapView]);

  return { liveGapView, plMixView, recordMix, liveGapChips };
}
