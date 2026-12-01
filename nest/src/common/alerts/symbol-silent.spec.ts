/**
 * symbol-silent.spec.ts — the stage a silent symbol stopped at, and the claim the message may make.
 *
 * ⚠️ THE CASE THAT MATTERS IS `queued: 0`. The live alert told EURUSD its path was "usually broken"
 * without ever measuring whether anything was queued; measured 2026-12-01, EURUSD had **1,410 scores,
 * 125 `OBSERVED … STRONG_BUY` rows and 0 queue entries** — so the message must name the stage and must
 * NOT explain it. Both failure directions are asserted: a broken-path claim on no evidence, and the
 * opposite error of inventing a benign "the bar was just too high".
 */
import {
  silentStage,
  silentSymbolLine,
  summariseSilentSymbols,
  type SilentSymbolRow,
} from './symbol-silent';

const row = (over: Partial<SilentSymbolRow> = {}): SilentSymbolRow => ({
  sym: 'EURUSD',
  scores: 1410,
  executed: 0,
  blocked: 0,
  reason: null,
  queued: 0,
  ...over,
});

describe('silentStage', () => {
  it('zero queue entries is "never-signalled" — the score did not clear the bar', () => {
    expect(silentStage({ queued: 0 })).toBe('never-signalled');
  });

  it('any queue entry is "enqueued-never-executed" — the path was reached and stopped', () => {
    expect(silentStage({ queued: 1 })).toBe('enqueued-never-executed');
    expect(silentStage({ queued: 7 })).toBe('enqueued-never-executed');
  });

  it('an UNMEASURED queue count is not zero — it falls to the actionable side, never the reassuring one', () => {
    expect(silentStage({ queued: null as unknown as number })).toBe('enqueued-never-executed');
  });
});

describe('silentSymbolLine', () => {
  it('names "no queue entry" rather than "0 queued", because zero is the finding', () => {
    const line = silentSymbolLine(row());
    expect(line).toContain('no queue entry');
    expect(line).not.toContain('0 queued');
  });

  it('prints the queue count when there was one', () => {
    expect(silentSymbolLine(row({ queued: 3 }))).toContain('3 queued');
  });

  it('keeps the block reason — it is the next step when one exists', () => {
    const line = silentSymbolLine(row({ blocked: 120, reason: 'quote cannot price this order' }));
    expect(line).toContain('blocked 120×');
    expect(line).toContain('quote cannot price this order');
  });
});

describe('summariseSilentSymbols', () => {
  it('splits the two stages instead of calling both a broken path', () => {
    const s = summariseSilentSymbols([row({ sym: 'A', queued: 0 }), row({ sym: 'B', queued: 2 })]);
    expect(s.neverSignalled.map((r) => r.sym)).toEqual(['A']);
    expect(s.stalled.map((r) => r.sym)).toEqual(['B']);
    expect(s.severity).toBe('warning');
  });

  it('⚠️ makes NO cause claim when nothing was ever queued — the measured EURUSD case', () => {
    const s = summariseSilentSymbols([row()]);
    // Names the stage...
    expect(s.conclusion).toContain('upstream of the queue');
    expect(s.conclusion).toContain('Signals ARE observed');
    // ...and does not invent either explanation.
    expect(s.conclusion).not.toContain('entry bar');
    expect(s.conclusion).not.toContain('quiet market,');
  });

  it('keeps warning severity for BOTH stages — an unexplained break is not softened to info', () => {
    expect(summariseSilentSymbols([row()]).severity).toBe('warning');
    expect(summariseSilentSymbols([row({ queued: 2 })]).severity).toBe('warning');
  });

  it('points at consumption, not at enqueueing, for the enqueued group', () => {
    const s = summariseSilentSymbols([row({ queued: 4 })]);
    expect(s.conclusion).toContain('nothing consumed it');
    expect(s.conclusion).not.toContain('upstream of the queue');
  });

  it('states BOTH stages when both exist, so neither group is mis-explained', () => {
    const s = summariseSilentSymbols([row({ sym: 'A' }), row({ sym: 'B', queued: 1 })]);
    expect(s.conclusion).toContain('nothing consumed it');
    expect(s.conclusion).toContain('upstream of the queue');
  });

  it('an empty set has no conclusion to make', () => {
    const s = summariseSilentSymbols([]);
    expect(s.conclusion).toBe('');
  });
});
