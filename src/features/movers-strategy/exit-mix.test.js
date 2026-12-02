import test from 'node:test';
import assert from 'node:assert/strict';
import { sumExitMix, exitSummary, readState } from './exit-mix.js';

// Real shapes from the 2026-12-01 measurement.
const nxt15 = [{ exitMix: { tp: 5, sl: 22, trail: 0, time: 0, eod: 2, session: 0 } }];
const el19 = [{ exitMix: { tp: 0, sl: 0, trail: 0, time: 0, eod: 22, session: 0 } }];
const re12 = [{ exitMix: { tp: 0, sl: 1, trail: 0, time: 0, eod: 19, session: 0 } }];

test('the mix sums and total matches the trade count a reader sees', () => {
  const m = sumExitMix(nxt15);
  assert.equal(m.total, 29);
  assert.equal(m.sl, 22);
  assert.equal(m.open, 2, 'eod is renamed to open — the meaning, not the server field name');
});

test('an all-open day is a mark: 0% closed, and that is a MEASURED zero', () => {
  const m = sumExitMix(el19);
  assert.equal(m.closedShare, 0);
  assert.equal(readState(m).id, 'all-open');
});

test('NO trades is null, not 0% — "nothing to judge" is not "nothing closed"', () => {
  const m = sumExitMix([]);
  assert.equal(m.total, 0);
  assert.equal(m.closedShare, null);
  assert.equal(readState(m).id, 'none');
});

test('▶ CANARY — 19 of 20 still open is "mostly open", even though 1 trade closed', () => {
  // The verdict engine calls this `decision-exits` because its rule is `eod < trades`. Exposing the
  // share is what stops that reading as a clean result.
  const m = sumExitMix(re12);
  assert.equal(m.closedShare, 0.05);
  assert.equal(readState(m).id, 'mostly-open');
});

test('a day that mostly closed is a result', () => {
  const m = sumExitMix([{ exitMix: { tp: 3, sl: 20, trail: 0, time: 0, eod: 2, session: 0 } }]);
  assert.equal(readState(m).id, 'closed');
  assert.equal(readState(m).tone, 'ok');
});

test('the summary LEADS with open, because it is the kind that changes how the row reads', () => {
  assert.equal(exitSummary(sumExitMix(el19)), '22 open');
  assert.equal(exitSummary(sumExitMix(nxt15)), '2 open · 22 stopped · 5 target');
  assert.equal(exitSummary(sumExitMix(re12)), '19 open · 1 stopped');
});

test('kinds that did not happen are omitted, so a cell stays one line', () => {
  const s = exitSummary(sumExitMix([{ exitMix: { tp: 1, sl: 0, trail: 0, time: 0, eod: 0, session: 0 } }]));
  assert.equal(s, '1 target');
});

test('a symbol with no exitMix contributes nothing rather than NaN', () => {
  const m = sumExitMix([{ symbol: 'X' }, null, { exitMix: { tp: 1 } }]);
  assert.equal(m.total, 1);
  assert.ok(Number.isFinite(m.closedShare));
});

test('garbage in, a zero mix out — never a throw', () => {
  assert.equal(sumExitMix(null).total, 0);
  assert.equal(sumExitMix(undefined).total, 0);
  assert.equal(exitSummary(null), null);
  assert.deepEqual(readState(null).id, 'none');
});
