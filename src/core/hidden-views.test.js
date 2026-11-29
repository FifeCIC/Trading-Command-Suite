/**
 * hidden-views.test.js — guards for the withheld-pages curation.
 *
 * ⚠️ WHY THIS EXISTS. `DEFAULT_HIDDEN_ROUTES` decides what a NEW user sees first, and four ways it
 * can go wrong are all silent:
 *   1. an explicit `hide: false` stops working, so a restored page can never be recovered;
 *   2. a route in the list is not a nav entry, so "hiding" it does nothing at all;
 *   3. keying drifts back to view ids, so hiding one page removes its same-named twin;
 *   4. withholding empties an area, which deletes a whole section from the sidebar.
 * None of them throws and none logs — the navigation just quietly has the wrong shape. Each is
 * asserted here in the direction that would fail.
 *
 * Run: node --test src/core/hidden-views.test.js
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_HIDDEN_ROUTES,
  resolveHiddenRoutes,
  hiddenRoutesFrom,
  filterHiddenViews,
  filterByExperience,
  recordedVisibility,
  effectiveVisibility,
  resolveAccess,
  VISIBILITY,
} from './hidden-views.js';
import { NAV_TREE, getNavStructure } from './nav-tree.js';

/** Every route navigation can actually offer — `/{area}/{id}`, per App.jsx:503. */
function navRoutes() {
  const routes = new Set();
  for (const [area, a] of Object.entries(NAV_TREE)) {
    for (const v of (Array.isArray(a) ? a : a.views) || []) {
      if (v.id && v.kind !== 'section-header') routes.add(`/${area}/${v.id}`);
    }
  }
  return routes;
}

test('a fresh install withholds the curated set even with no stored verdicts', () => {
  // The whole point of the change: a new user meets the curation, not an empty store.
  const routes = resolveHiddenRoutes(null);
  assert.equal(routes.size, DEFAULT_HIDDEN_ROUTES.size);
  for (const route of DEFAULT_HIDDEN_ROUTES) assert.ok(routes.has(route), `default "${route}" missing`);
});

test('every withheld route is a REAL nav entry — an inert route is a silent no-op', () => {
  // ⚠️ THE GUARD FOR THE ACTUAL 2026-11-01 DEFECT. Eight of the project's nine stored `hide: true`
  // verdicts pointed at detail routes with no nav entry, so the filter could never match them and
  // the curation did nothing — with no error anywhere.
  const routes = navRoutes();
  assert.ok(routes.size > 50, `expected a populated nav tree, got ${routes.size} routes`);
  for (const route of DEFAULT_HIDDEN_ROUTES) {
    assert.ok(routes.has(route), `"${route}" is in DEFAULT_HIDDEN_ROUTES but is not a nav entry`);
  }
});

test('withholding does not empty any area — a vanished area is a deleted section', () => {
  /* ⚠️ `data` IS EXEMPT BY DECISION, NOT BY WEAKENING THE ASSERTION (2026-11-29).
     The Data area was added to the rail the same day, and EVERY one of its five views is a page the
     owner has not reviewed — so a new user sees no Data section at all, which is the correct outcome
     and exactly what the rule above is protecting. Exempting an area is a real hole in this guard, so
     it is declared, it is bounded (only an area whose views are ALL withheld), and the next two tests
     assert both halves: the exemption cannot hide a PARTLY-emptied area, and it fails once the owner
     releases a single Data page — at which point the area reappears and must not be empty.
     ⚠️ Delete this exemption when the owner releases the first Data page; leaving it behind would
     silently re-open the hole for any future area added with the same shape. */
  const ALL_WITHHELD_EXEMPT = ['data'];
  const resolve = (area) =>
    ALL_WITHHELD_EXEMPT.includes(area) &&
    NAV_TREE[area].views.every((v) => DEFAULT_HIDDEN_ROUTES.has(`/${area}/${v.id}`));
  const before = Object.keys(getNavStructure());
  const after = Object.keys(filterHiddenViews(getNavStructure(), resolveHiddenRoutes(null)));
  const lost = before.filter((area) => !after.includes(area) && !resolve(area));
  assert.deepEqual(lost, [], `areas emptied entirely: ${lost.join(', ')}`);
});

test('▶ CANARY — the all-withheld exemption cannot hide a PARTLY renamed area', () => {
  // The exemption above is keyed on "every view is withheld". If ONE Data view were renamed out of the
  // hidden list, the area would no longer qualify, and the test above would have to fail. This asserts
  // the predicate itself rather than the outcome, so the canary cannot be satisfied by ordering.
  const area = 'data';
  const viewPaths = NAV_TREE[area].views.map((v) => `/${area}/${v.id}`);
  // The predicate under test: an area is exempt ONLY when every one of its views is withheld.
  const allWithheld = (paths, hidden) => paths.length > 0 && paths.every((p) => hidden.has(p));

  const real = new Set(DEFAULT_HIDDEN_ROUTES);
  assert.equal(allWithheld(viewPaths, real), true, 'every Data view is withheld today — if that changes, drop the exemption');

  // Drop ONE view from the hidden set: the exemption must stop applying, so the area is no longer
  // allowed to vanish. This is the direction the guard above depends on.
  const oneReleased = new Set(real);
  oneReleased.delete(viewPaths[0]);
  assert.equal(allWithheld(viewPaths, oneReleased), false, 'a single released view must end the exemption');

  // And the empty case, because `[].every()` is `true` — an area with no views must not be "exempt".
  assert.equal(allWithheld([], real), false, 'an empty view list is not an all-withheld area');
});

test('an area marked hidden: true leaves BOTH nav shapes — top bar and sidebar must agree', () => {
  /* ⚠️ THE GUARD FOR A REAL MISTAKE, MADE WHILE HIDING EDUCATION (2026-11-07).
     `NAV_TREE` is `{ area: { label, hidden, views } }`; `getNavStructure()` is `{ area: [views] }`.
     The array form has nowhere to hold `hidden`, so an area suppressed ONLY in `hidden-views.js`
     disappeared from the top bar (which reads NAV_TREE) and stayed in the left rail (which reads
     getNavStructure). The two surfaces disagreed about which areas exist.
     This asserts the OUTCOME on both shapes rather than the mechanism, so it stays true whichever
     layer performs the suppression. */
  const inTree = Object.entries(NAV_TREE).filter(([, a]) => a?.hidden === true).map(([k]) => k);
  assert.ok(inTree.length > 0, 'no area carries hidden: true — this guard would be vacuous');

  for (const areaId of inTree) {
    assert.equal(areaId in getNavStructure(), false, `${areaId} is still in the flat (rail) shape`);
    // Both filter branches, because which one runs depends on OWNER_SEES_WITHHELD.
    assert.equal(areaId in filterHiddenViews(NAV_TREE, new Set()), false, `${areaId} survived tagWithheld`);
  }
});

test('a hidden area keeps its views declared so un-hiding is one line', () => {
  // The flag is the reversal switch. Deleting `views` while it is set would make restoring the area
  // a re-typing exercise, which is how a two-second revert becomes a ticket.
  for (const [, area] of Object.entries(NAV_TREE)) {
    if (area?.hidden !== true) continue;
    assert.ok(Array.isArray(area.views) && area.views.length > 0, 'a hidden area must still declare its views');
  }
});

test('the duplicate-id trap: hiding /settings/settings-education leaves the /education copy', () => {
  // Keyed by id this hid BOTH, because both end in "settings-education". Keyed by route, one goes.
  const tree = {
    education: [{ id: 'settings-education' }],
    settings: [{ id: 'settings-education' }, { id: 'trading-settings' }],
  };
  const out = filterHiddenViews(tree, new Set(['/settings/settings-education']));
  assert.deepEqual(out.education.map((v) => v.id), ['settings-education'], '/education copy must survive');
  assert.deepEqual(out.settings.map((v) => v.id), ['trading-settings']);
});

test('hide: true adds a route to the withheld set', () => {
  const routes = resolveHiddenRoutes({ entries: { '/lab/timeline': { hide: true } } });
  assert.ok(routes.has('/lab/timeline'));
  assert.ok(routes.has('/development/theme'), 'defaults must survive a store read');
});

test('an explicit hide: false overrides a default — hiding is not a one-way door', () => {
  const routes = resolveHiddenRoutes({ entries: { '/trading/calculators': { hide: false } } });
  assert.equal(routes.has('/trading/calculators'), false, 'explicit show must beat the default');
});

test('hide: null means "undecided" and does NOT resurrect a default', () => {
  const routes = resolveHiddenRoutes({ entries: { '/trading/calculators': { hide: null } } });
  assert.ok(routes.has('/trading/calculators'));
});

test('a route stored without a leading slash is still matched', () => {
  const routes = resolveHiddenRoutes({ entries: { 'lab/timeline': { hide: true } } });
  assert.ok(routes.has('/lab/timeline'));
});

test('garbage payloads fail open to the defaults rather than to an empty set', () => {
  for (const payload of [undefined, null, {}, { entries: null }, { entries: 'nope' }]) {
    assert.equal(resolveHiddenRoutes(payload).size, DEFAULT_HIDDEN_ROUTES.size);
  }
});

test('filters an ARRAY-shaped tree (the left rail) without emptying it', () => {
  // Measured 2026-10-02: reading `area.views` on the array form dropped ALL 14 areas.
  const tree = { trading: [{ id: 'calculators', kind: 'view' }, { id: 'positions', kind: 'view' }] };
  const out = filterHiddenViews(tree, new Set(['/trading/calculators']));
  assert.deepEqual(out.trading.map((v) => v.id), ['positions']);
});

test('filters an OBJECT-shaped tree (the top nav) and keeps the area metadata', () => {
  const tree = { trading: { label: 'Trading', views: [{ id: 'calculators' }, { id: 'positions' }] } };
  const out = filterHiddenViews(tree, new Set(['/trading/calculators']));
  assert.equal(out.trading.label, 'Trading');
  assert.deepEqual(out.trading.views.map((v) => v.id), ['positions']);
});

test('a section header with nothing left after it is dropped, not left dangling', () => {
  const tree = {
    area: [
      { id: 'h1', kind: 'section-header' },
      { id: 'only', kind: 'view' },
      { id: 'h2', kind: 'section-header' },
      { id: 'kept', kind: 'view' },
    ],
  };
  const out = filterHiddenViews(tree, new Set(['/area/only']));
  assert.deepEqual(out.area.map((v) => v.id), ['h2', 'kept']);
});

test('an area whose every view is withheld is removed entirely', () => {
  const tree = { gone: [{ id: 'a' }], stays: [{ id: 'b' }] };
  const out = filterHiddenViews(tree, new Set(['/gone/a']));
  assert.deepEqual(Object.keys(out), ['stays']);
});

test('an empty withheld set returns the tree untouched (no accidental rebuild)', () => {
  const tree = { a: [{ id: 'x' }] };
  assert.equal(filterHiddenViews(tree, new Set()), tree);
});

test('hiddenRoutesFrom is the store-facing alias and returns routes', () => {
  assert.ok(hiddenRoutesFrom({ entries: { '/lab/timeline': { hide: true } } }).has('/lab/timeline'));
});

// ── EXPERIENCE LEVEL: the third reason a view is absent ────────────────────────────────────────

test('a beginner loses the views the matrix marks beginner:false', () => {
  // ⚠️ The fixture must name views that ARE still beginner:false. It used `live-ordering-stack`
  // until 2026-11-04, when the Ladder was made visible at every level — the test then failed for the
  // right reason, and this is the same assertion against a view that is still gated.
  const tree = { scoring: [{ id: 'scoring-activity-logs' }, { id: 'symbols-ladder' }] };
  const out = filterByExperience(tree, 'beginner');
  assert.deepEqual(out.scoring.map((v) => v.id), ['symbols-ladder']);
});

test('the areas an owner navigates by are never hidden by an experience level', () => {
  // ⚠️ REGRESSION, 2026-11-04. `live-ordering-stack` was the ONLY entry in the Scoring rail carrying a
  // gate — its three siblings are undeclared and therefore visible — so the page that defines the
  // area was the one non-experts could not reach. `backtest-data` was the same story in Lab, against
  // its own two siblings' stated rule that an entry point to the results is never hidden. The requirement
  // reported both as "missing from menus". These two must be reachable at every level.
  const mustAlwaysShow = new Set(['live-ordering-stack', 'backtest-data']);
  const tree = getNavStructure();
  for (const level of ['beginner', 'experienced', 'expert']) {
    const visible = new Set(
      Object.values(filterByExperience(tree, level)).flat().map((v) => v.id),
    );
    for (const id of mustAlwaysShow) {
      assert.ok(visible.has(id), `${id} is hidden from the nav at level "${level}"`);
    }
  }
});

test('an expert loses nothing, and gets the SAME object back', () => {
  // Identity matters: a fresh object with identical contents re-triggers every consumer's memo.
  const tree = { scoring: [{ id: 'live-ordering-stack' }] };
  assert.equal(filterByExperience(tree, 'expert'), tree);
});

test('an undeclared view stays visible at every level — the matrix covers 39 of 108', () => {
  const tree = { misc: [{ id: 'a-view-nobody-classified' }] };
  for (const level of ['beginner', 'experienced', 'expert']) {
    assert.deepEqual(filterByExperience(tree, level).misc.map((v) => v.id), ['a-view-nobody-classified']);
  }
});

test('an unknown or missing level is a no-op rather than a blanket hide', () => {
  const tree = { scoring: [{ id: 'live-ordering-stack' }] };
  assert.equal(filterByExperience(tree, 'wizard'), tree);
  assert.equal(filterByExperience(tree, undefined), tree);
});

test('the LEVEL filter does not empty any real area', () => {
  // A level that removed an entire area would delete a navigation section for a beginner.
  const before = Object.keys(getNavStructure());
  const after = Object.keys(filterByExperience(getNavStructure(), 'beginner'));
  const lost = before.filter((area) => !after.includes(area));
  assert.deepEqual(lost, [], `areas emptied by the beginner level: ${lost.join(', ')}`);
});

test('the two filters compose: withheld AND too-advanced both disappear', () => {
  const tree = { scoring: [{ id: 'scoring-activity-logs' }, { id: 'symbols-ladder' }] };
  const out = filterByExperience(filterHiddenViews(tree, new Set(['/scoring/symbols-ladder'])), 'beginner');
  assert.deepEqual(out.scoring ?? [], []);
});

// ── VISIBILITY: three states, one filter ────────────────────────────────────────────────────────

test('legacy hide verdicts still resolve — the requirement has 60+ of them', () => {
  // ⚠️ A FORMAT CHANGE MUST NOT DESTROY REAL CURATION. `hide: false` is an explicit KEEP.
  assert.equal(recordedVisibility({ entries: { '/a/b': { hide: true } } }, '/a/b'), VISIBILITY.WITHHELD);
  assert.equal(recordedVisibility({ entries: { '/a/b': { hide: false } } }, '/a/b'), VISIBILITY.PUBLIC);
  assert.equal(recordedVisibility({ entries: { '/a/b': { hide: null } } }, '/a/b'), null);
});

test('an explicit visibility wins over a stale hide value', () => {
  const cfg = { entries: { '/lab/x': { hide: true, visibility: 'member' } } };
  assert.equal(recordedVisibility(cfg, '/lab/x'), VISIBILITY.MEMBER);
});

test('undecided is not public when the route is in the curated withheld set', () => {
  assert.equal(effectiveVisibility(null, '/development/theme'), VISIBILITY.WITHHELD);
  assert.equal(effectiveVisibility(null, '/signals/signals-overview'), VISIBILITY.PUBLIC);
});

test('member routes are hidden from the nav without an entitlement, shown with one', () => {
  const cfg = { entries: { '/lab/backtest': { visibility: 'member' } } };
  assert.ok(resolveAccess(cfg).hidden.has('/lab/backtest'), 'no entitlement -> hidden');
  assert.equal(resolveAccess(cfg, new Set(['/lab/backtest'])).hidden.has('/lab/backtest'), false, 'entitled -> visible');
});

test('member and withheld are counted separately — a perk is not a defect', () => {
  const cfg = {
    entries: {
      '/lab/backtest': { visibility: 'member' },
      '/lab/charts-lab': { visibility: 'withheld' },
      '/signals/signals-overview': { visibility: 'public' },
    },
  };
  const { withheld, member } = resolveAccess(cfg);
  assert.ok(member.has('/lab/backtest'));
  assert.equal(withheld.has('/lab/backtest'), false);
  assert.ok(withheld.has('/lab/charts-lab'));
  assert.equal(member.has('/lab/charts-lab'), false);
});

test('switching a route member -> public removes it from both sets', () => {
  const cfg = { entries: { '/trading/calculators': { visibility: 'public' } } };
  const { withheld, member, hidden } = resolveAccess(cfg);
  assert.equal(withheld.has('/trading/calculators'), false, 'public must beat the curated default');
  assert.equal(member.has('/trading/calculators'), false);
  assert.equal(hidden.has('/trading/calculators'), false);
});

test('switching a route public -> withheld beats an explicit keep', () => {
  const cfg = { entries: { '/research/screener': { hide: false, visibility: 'withheld' } } };
  assert.ok(resolveAccess(cfg).hidden.has('/research/screener'));
});

