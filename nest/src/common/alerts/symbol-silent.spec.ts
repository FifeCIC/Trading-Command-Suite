/**
 * symbol-silent.spec.ts — the stage a silent symbol stopped at, and the claim the message may make.
 *
 * ⚠️ THE CASE THAT MATTERS IS `queued: 0`. The live alert told EURUSD its path was "usually broken"
 * while it had produced **1,410 scores and 0 queue entries in the same window** — nothing was ever
 * put on the path, so nothing could break. Asserting the ABSENCE of that sentence is the guard.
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

  it('⚠️ NEVER claims a broken path when nothing was ever queued — the measured EURUSD case', () => {
    const s = summariseSilentSymbols([row()]);
    expect(s.severity).toBe('info');
    expect(s.conclusion).not.toContain('broken PATH');
    expect(s.conclusion).toContain('never cleared its bot');
  });

  it('says "broken PATH" only for the enqueued-and-stopped group', () => {
    const s = summariseSilentSymbols([row({ queued: 4 })]);
    expect(s.severity).toBe('warning');
    expect(s.conclusion).toContain('broken PATH');
    expect(s.conclusion).not.toContain('never cleared its bot');
  });

  it('states BOTH causes when both exist, so neither group is mis-explained', () => {
    const s = summariseSilentSymbols([row({ sym: 'A' }), row({ sym: 'B', queued: 1 })]);
    expect(s.conclusion).toContain('broken PATH');
    expect(s.conclusion).toContain('never cleared its bot');
  });

  it('an empty set has no conclusion to make', () => {
    const s = summariseSilentSymbols([]);
    expect(s.conclusion).toBe('');
    expect(s.severity).toBe('info');
  });
});
