import test from 'node:test';
import assert from 'node:assert/strict';
import { plMix, aggregateMix, mixLabel, mixShare, plMixChips } from './pl-mix.js';

test('the measured 2026-11-11 split: a paper gain covering a realised loss', () => {
  const mix = plMix({ total: 18253.22, unrealised: 18684.35 });
  assert.equal(mix.unrealised, 18684.35);
  assert.equal(mix.realised, -431.13);
  // 102.4% is arithmetically right and useless as a badge — the share is withheld, the state is not.
  assert.equal(mix.state, 'all');
  assert.equal(mixShare(mix), null);
  assert.equal(mixLabel(mix.state), 'all marked, none realised');
});

test('a trail-armed run splits normally and the share is meaningful', () => {
  const mix = plMix({ total: 5446.62, unrealised: 1286.64 });
  assert.equal(mix.realised, 4159.98);
  assert.equal(mix.state, 'some');
  assert.ok(Math.abs(mixShare(mix) - 23.6262) < 0.01);
});

test('a total with no marks at all is "some", never "all"', () => {
  const mix = plMix({ total: 500, unrealised: 0 });
  assert.equal(mix.state, 'some');
  assert.equal(mix.paperShare, 0);
  assert.equal(mixShare(mix), 0);
});

test('nothing on either side is "none", not a 0% share', () => {
  const mix = plMix({ total: 0, unrealised: 0 });
  assert.equal(mix.state, 'none');
  assert.equal(mix.paperShare, null);
  assert.equal(mixShare(mix), null);
});

test('a missing total is "unknown" — cannot judge, never zero', () => {
  for (const input of [null, undefined, {}, { total: null, unrealised: 3 }]) {
    const mix = plMix(input);
    assert.equal(mix.state, 'unknown');
    assert.equal(mix.paperShare, null);
    assert.equal(mixLabel(mix.state), 'split unknown');
  }
});

test('half or more of the gain being paper is "most"', () => {
  assert.equal(plMix({ total: 1000, unrealised: 500 }).state, 'most');
  assert.equal(plMix({ total: 1000, unrealised: 501 }).state, 'most');
  assert.equal(plMix({ total: 1000, unrealised: 499 }).state, 'some');
});

test('an all-loss run with no marks is "some", not "all"', () => {
  // Realised −800, nothing unrealised. `all` would claim the marks are the whole story; there are none.
  const mix = plMix({ total: -800, unrealised: 0 });
  assert.equal(mix.state, 'some');
  assert.equal(mix.realised, -800);
});

test('aggregate sums money, not shares — one heavy day decides', () => {
  // Day A: 100 total, 100 paper (100%). Day B: 10,000 total, 0 paper. Summed: 10,100 / 100 = 0.99%.
  const mix = aggregateMix([
    { total: 100, unrealised: 100 },
    { total: 10000, unrealised: 0 },
  ]);
  assert.equal(mix.total, 10100);
  assert.equal(mix.unrealised, 100);
  assert.ok(mix.paperShare < 1);
  assert.equal(mix.state, 'some');
});

test('aggregate of nothing is the unknown state, not a zero row', () => {
  assert.equal(aggregateMix([]).state, 'unknown');
  assert.equal(aggregateMix(null).state, 'unknown');
});

test('every label is five words or fewer', () => {
  for (const state of ['all', 'most', 'some', 'none', 'unknown', 'nonsense']) {
    assert.ok(mixLabel(state).trim().split(/\s+/).length <= 5, `label too long: ${state}`);
  }
});

test('chips: an all-marked gain is toned risk, and its detail names both halves', () => {
  const mix = plMix({ total: 18253.22, unrealised: 18684.35 });
  const [chip] = plMixChips(mix, { trades: 186, markedCount: 154, days: 1 });
  assert.equal(chip.tone, 'risk');
  assert.equal(chip.value, '154 of 186 marked');
  assert.match(chip.detail, /−431\.13/);
  assert.match(chip.detail, /18,684\.35/);
});

test('chips: a mostly realised run is toned ok and says so', () => {
  const [chip] = plMixChips(plMix({ total: 5446.62, unrealised: 1286.64 }), { trades: 186, markedCount: 44 });
  assert.equal(chip.tone, 'ok');
  assert.equal(chip.label, 'P/L realised');
});

test('chips: half or more marked is a warning, not a pass', () => {
  assert.equal(plMixChips(plMix({ total: 1000, unrealised: 600 }))[0].tone, 'warn');
});

test('chips: a split that was never reported is muted "cannot judge", never ok', () => {
  const [chip] = plMixChips(plMix({}), {});
  assert.equal(chip.tone, 'muted');
  assert.equal(chip.value, 'not reported');
  assert.match(chip.meaning, /Cannot judge/);
});

test('chips: no P/L at all produces no chip, because there is nothing to qualify', () => {
  assert.deepEqual(plMixChips(plMix({ total: 0, unrealised: 0 })), []);
});

test('▶ CANARY — an exactly-cancelled total is +0, never −0.00', () => {
  // Measured on the 20 Nov run: 18 trades, every one a mark, so realised was exactly nothing. The
  // float residue of `total - unrealised` rounded to `-0` and rendered as "−0.00" — a tiny loss that
  // was not there. `Object.is` is the only way to tell 0 from -0.
  //
  // ⚠️ THE INPUT MATTERS, AND MY FIRST VERSION OF THIS TEST DID NOT TEST ANYTHING. `606.0000001 - 606`
  // is a POSITIVE residue and rounds to `+0`, so the case passed with the fix reverted — a green
  // result pointing at no problem. A residue must be NEGATIVE to produce `-0`; verified directly:
  // `Math.round(-1.0004e-10 * 100) / 100` is `-0`.
  const mix = plMix({ total: 605.9999999999, unrealised: 606 });
  assert.equal(Object.is(mix.realised, -0), false, 'realised must not be negative zero');
  assert.equal(mix.realised, 0);
  assert.equal(mix.state, 'all');
});

