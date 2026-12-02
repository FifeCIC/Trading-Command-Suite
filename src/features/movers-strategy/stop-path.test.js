import test from 'node:test';
import assert from 'node:assert/strict';
import { stopPath, formatGap } from './stop-path.js';

const at = (h, m) => Date.UTC(2026, 10, 11, h, m);

const trade = (over = {}) => ({
  entryPrice: 100,
  exitPrice: 120,
  maxFavourablePct: 40,
  stopMoves: [],
  ...over,
});

test('NO moves is the word "none", not a blank — the stop never moving is a finding', () => {
  const p = stopPath(trade());
  assert.equal(p.count, 0);
  assert.equal(p.summary, 'none');
  assert.deepEqual(p.moves, []);
});

test('moves are summarised with their rule, so a cell can say how the position was managed', () => {
  const p = stopPath(trade({
    stopMoves: [
      { timeMs: at(16, 25), from: 99, to: 101.92, reason: 'trail', gainPct: 4 },
      { timeMs: at(17, 5), from: 101.92, to: 110, reason: 'trail', gainPct: 12 },
    ],
  }));
  assert.equal(p.count, 2);
  assert.equal(p.summary, '2 moves · trail');
  assert.equal(p.moves[0].clock, '16:25');
  assert.equal(p.moves[0].reasonLabel, 'trail');
});

test('a single move is singular, because "1 moves" reads as a bug', () => {
  const p = stopPath(trade({ stopMoves: [{ timeMs: at(16, 25), from: 99, to: 100, reason: 'lock', gainPct: 2 }] }));
  assert.equal(p.summary, '1 move · lock to breakeven');
});

test('mixed rules are all named — a lock followed by a trail is not "a trail"', () => {
  const p = stopPath(trade({
    stopMoves: [
      { timeMs: at(15, 50), from: 99, to: 100, reason: 'lock', gainPct: 2 },
      { timeMs: at(16, 25), from: 100, to: 101.92, reason: 'trail', gainPct: 4 },
    ],
  }));
  assert.deepEqual(p.reasons, ['lock', 'trail']);
  assert.match(p.summary, /lock to breakeven/);
  assert.match(p.summary, /trail/);
});

test('the protection gap is peak minus what was kept — the number that measures a bad exit', () => {
  // Peak 40%, kept 20% → 20pp given back.
  const p = stopPath(trade({ maxFavourablePct: 40, entryPrice: 100, exitPrice: 120 }));
  assert.equal(p.protectionGap, 20);
  assert.equal(formatGap(p.protectionGap), '20pp');
});

test('a position that exited at its peak has a gap of zero — measured, not missing', () => {
  const p = stopPath(trade({ maxFavourablePct: 20, entryPrice: 100, exitPrice: 120 }));
  assert.equal(p.protectionGap, 0);
  assert.equal(formatGap(0), '0pp');
});

test('an UNRECORDED peak is null and prints as —, never as a zero gap', () => {
  const p = stopPath(trade({ maxFavourablePct: null }));
  assert.equal(p.protectionGap, null);
  assert.equal(formatGap(null), '—');
  assert.equal(formatGap(undefined), '—');
  assert.equal(formatGap('nope'), '—');
});

test('a move is converted to the UTC clock once, and a bad timestamp prints — rather than 1970', () => {
  const p = stopPath(trade({ stopMoves: [{ timeMs: Number.NaN, from: 99, to: 100, reason: 'trail', gainPct: 1 }] }));
  assert.equal(p.moves[0].clock, '—');
});

test('a malformed move is dropped, and the rest still summarise', () => {
  const p = stopPath(trade({
    stopMoves: [
      null,
      { timeMs: at(16, 25), reason: 'trail' }, // no from/to
      { timeMs: at(17, 5), from: 100, to: 102, reason: 'trail', gainPct: 3 },
    ],
  }));
  assert.equal(p.count, 1);
  assert.equal(p.moves[0].clock, '17:05');
});

test('garbage in, an empty path out — never a throw', () => {
  assert.equal(stopPath(null).count, 0);
  assert.equal(stopPath({}).summary, 'none');
  assert.equal(stopPath({ stopMoves: 'nope' }).count, 0);
});
