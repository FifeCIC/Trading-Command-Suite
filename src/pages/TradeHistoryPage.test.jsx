/**
 * TradeHistoryPage.test.jsx — the summary strip's honesty rules.
 *
 * ⚠️ WHY THESE CASES AND NOT MORE. The page's design is not interesting; its ARITHMETIC is, and it
 * was wrong three ways before this change — each measured against the live payload:
 *
 *   1. `pnlInvalid` rows were counted. `trade.pnlInvalid` marks a P&L the broker did not earn (#805:
 *      82 fabricated rows made a P&L report wrong), and the old page fed every closed row into win
 *      rate and best/worst, so a fabricated figure could decide the summary.
 *   2. No countable trades rendered a win rate of **0%** and best/worst of **$0.00** — three
 *      confident figures computed from nothing.
 *   3. A scratch (exactly 0.00) was silently dropped, which inflates the win rate.
 *
 * A test that restated the implementation would pass with all three defects present. These are
 * written against the DEFECTS, so each fails if its rule is reverted.
 */
import { describe, it, expect } from 'vitest';
import { summarise } from './TradeHistoryPage.jsx';

const closed = (pnl, extra = {}) => ({ status: 'closed', pnl, ...extra });

describe('summarise', () => {
  it('▶ CANARY: excludes a pnlInvalid row from every figure, and COUNTS it', () => {
    const s = summarise(
      [closed(10), closed(-4), closed(9999, { pnlInvalid: 1, pnlInvalidReason: 'no exit price' })],
      null,
    );
    expect(s.countable).toBe(2);
    expect(s.netPnl).toBe(6);
    expect(s.best).toBe(10);          // not 9999
    expect(s.winRate).toBe(50);
    expect(s.excludedInvalid).toBe(1); // exclusion without a count is a silent drop
  });

  it('▶ CANARY: no countable trade is null, not zero — "—" and "0%" are different claims', () => {
    const s = summarise([{ status: 'open', pnl: 0 }], { open: 1, rejected: 0, totalPnl: 0 });
    expect(s.countable).toBe(0);
    expect(s.winRate).toBeNull();
    expect(s.netPnl).toBeNull();
    expect(s.best).toBeNull();
    expect(s.worst).toBeNull();
  });

  it('▶ CANARY: a scratch is counted in the denominator but is neither a win nor a loss', () => {
    const s = summarise([closed(10), closed(0)], null);
    expect(s.countable).toBe(2);
    expect(s.wins).toBe(1);
    expect(s.losses).toBe(0);
    expect(s.scratches).toBe(1);
    // Dropping the scratch would report 100%; the honest figure is 50%.
    expect(s.winRate).toBe(50);
  });

  it('does not floor best/worst at zero — an all-losing set has a real worst and a real best', () => {
    const s = summarise([closed(-5), closed(-20)], null);
    expect(s.best).toBe(-5);
    expect(s.worst).toBe(-20);
  });

  it('keeps the API total beside the derived one so a disagreement is visible', () => {
    const s = summarise([closed(10), closed(9999, { pnlInvalid: 1 })], { totalPnl: 10009 });
    expect(s.netPnl).toBe(10);
    expect(s.apiTotalPnl).toBe(10009);
  });

  it('falls back to the loaded rows when the API omitted its counts', () => {
    const s = summarise([{ status: 'open', pnl: 0 }, { status: 'rejected', pnl: 0 }], undefined);
    expect(s.open).toBe(1);
    expect(s.rejected).toBe(1);
  });
});
