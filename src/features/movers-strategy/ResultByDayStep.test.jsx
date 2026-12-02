/**
 * ResultByDayStep.test.jsx — the day table's two claims that a reader acts on.
 *
 * ⚠️ WHY THIS SPEC EXISTS (2026-11-27). The "Excluded" column showed a bare number — 34 — with nothing
 * saying what it was. Measured, the 34 was `25 not picked + 9 pre-cutoff`, and those two halves mean
 * OPPOSITE things: one is the strategy's selectivity, the other is the test's own cutoff rule. A reader
 * who saw only `34` would conclude the strategy declined 34 opportunities on the day it was measured.
 *
 * These assert the SPLIT IS VISIBLE and that "nothing excluded" and "this day did not run" still render
 * differently — the two states that must never collapse into one another.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import ResultByDayStep from './ResultByDayStep.jsx';
import { summariseExclusions } from './selection-exclusions.js';
import { useSort } from '../../core/use-sort';

afterEach(cleanup);

/**
 * ⚠️ A REAL `useSort`, not a stub. `SortableTh` calls `api.ariaSort()`, and a stub that omits it makes
 * the table throw before any row renders — the first version of this spec hand-built `{ sorted }` and
 * four tests failed with `api.ariaSort is not a function`. Using the hook keeps the test honest about
 * what the page actually passes.
 */
function Harness({ rows }) {
  const sort = useSort(rows, 'answerDate', 'desc');
  return <ResultByDayStep sort={sort} />;
}

const baseRow = {
  id: 'movers-winners-2026-11-11',
  answerDate: '2026-11-11',
  ranked: [],
  selected: ['NXXT'],
  candidates: 10,
  trades: 29,
  winRate: 17.24,
  netPnl: 229.49,
  notice: null,
};

const renderRows = (rows) => render(<Harness rows={rows} />);

describe('ResultByDayStep', () => {
  it('shows the split of what the run did not count, not just the total', () => {
    const exclusions = summariseExclusions([
      { symbol: 'NXXT', trades: 29, excludedNotSelected: 25, excludedBeforeCutoff: 9 },
    ]);
    renderRows([{ ...baseRow, exclusions, excluded: exclusions.total }]);

    expect(screen.getByText('34')).toBeTruthy();
    expect(screen.getByText('25 not picked · 9 pre-cutoff')).toBeTruthy();
    // The two halves are on screen as text, so a screen reader gets them too — not only in a tooltip.
    expect(screen.getByText('Not counted')).toBeTruthy();
  });

  it('renders a zero total as 0 with NO split — "nothing was excluded" is a result', () => {
    const exclusions = summariseExclusions([{ trades: 6, excludedNotSelected: 0, excludedBeforeCutoff: 0 }]);
    renderRows([{ ...baseRow, trades: 6, exclusions, excluded: 0 }]);

    expect(screen.getByText('0')).toBeTruthy();
    expect(screen.queryByText(/not picked/)).toBeNull();
  });

  it('renders an em dash when there is nothing to split — a day that did not run has excluded nothing', () => {
    renderRows([{ ...baseRow, exclusions: null, excluded: null }]);
    const cells = screen.getAllByRole('cell');
    const last = cells[cells.length - 1];
    expect(last.textContent).toBe('—');
  });

  it('marks a FAILED day as failed, and still shows an em dash rather than zero', () => {
    renderRows([{ ...baseRow, notice: { title: 'Run refused' }, exclusions: null, excluded: null }]);
    expect(screen.getByText('Run refused')).toBeTruthy();
    const cells = screen.getAllByRole('cell');
    expect(cells[cells.length - 1].textContent).toBe('—');
    expect(screen.getAllByText('—').length).toBeGreaterThan(1);
  });

  it('renders an em dash for a count the run did not return — a blank cell reads as zero', () => {
    renderRows([{ ...baseRow, candidates: null, trades: null, winRate: null }]);
    const cells = screen.getAllByRole('cell');
    // Day, ranked, traded, candidates, trades, win %, P/L bar cell, not-counted
    const numeric = cells.slice(3, 6).map((c) => c.textContent);
    expect(numeric).toEqual(['—', '—', '—']);
  });

  it('shows the strategy’s own ranking on screen, not only in a hover title', () => {
    renderRows([
      {
        ...baseRow,
        ranked: [
          { symbol: 'NXXT', movePct: 6.8, rank: 1, selected: true },
          { symbol: 'KPTI', movePct: null, rank: null, reason: 'no bars before the cutoff', selected: false },
        ],
      },
    ]);

    // The rank is VISIBLE — one character, in the chip, reachable by keyboard and screen reader.
    expect(screen.getByText('1')).toBeTruthy();
    // The chip also carries the facts as an attribute. ⚠️ This asserts the attribute, NOT that a screen
    // reader announces it — `aria-label` on a generic span may be ignored, which is why the rank and the
    // symbol are rendered as text as well.
    expect(screen.getByLabelText('NXXT, rank 1, picked')).toBeTruthy();
    // A candidate that could not be measured says so, rather than rendering a rank of 0.
    expect(screen.getByLabelText('KPTI, not measurable')).toBeTruthy();
    expect(screen.getByTitle('no bars before the cutoff')).toBeTruthy();
  });

  it('says there is nothing to show when no day finished, instead of rendering an empty table', () => {
    renderRows([]);
    expect(screen.getByText(/No session finished/)).toBeTruthy();
    expect(screen.queryByRole('table')).toBeNull();
  });
});

/**
 * ── HOW THE TRADES ENDED (2026-12-01) ─────────────────────────────────────────────────────────────
 * The owner compared a 17.2%-win day with a 95.5%-win day and could not reconcile them. Every column
 * described ENTRY; the explanation is in the EXIT mix, and a day whose trades never closed must not
 * read as a result.
 */
describe('ResultByDayStep — exit mix', () => {
  const withExit = (over) => ({
    ...baseRow,
    exit: { tp: 5, sl: 22, trail: 0, time: 0, open: 2, session: 0, total: 29, closed: 27, closedShare: 27 / 29 },
    exitText: '2 open · 22 stopped · 5 target',
    exitState: { id: 'closed', label: 'result', tone: 'ok' },
    ...over,
  });

  it('shows HOW the trades ended, not only how many there were', () => {
    renderRows([withExit({})]);
    expect(screen.getByText(/2 open · 22 stopped · 5 target/)).toBeTruthy();
  });

  it('a day that never closed a single trade is labelled a MARK, not a result', () => {
    renderRows([
      withExit({
        exit: { tp: 0, sl: 0, trail: 0, time: 0, open: 22, session: 0, total: 22, closed: 0, closedShare: 0 },
        exitText: '22 open',
        exitState: { id: 'all-open', label: 'mark only', tone: 'warn' },
      }),
    ]);
    expect(screen.getByText('mark only')).toBeTruthy();
    expect(screen.queryByText('result')).toBeNull();
  });

  it('▶ CANARY — 19 of 20 still open is "mostly open", never "result"', () => {
    // The verdict engine calls this a result because ONE trade closed. The badge is what stops that
    // reading as clean, and this asserts it does not silently become 'result'.
    renderRows([
      withExit({
        exit: { tp: 0, sl: 1, trail: 0, time: 0, open: 19, session: 0, total: 20, closed: 1, closedShare: 0.05 },
        exitText: '19 open · 1 stopped',
        exitState: { id: 'mostly-open', label: 'mostly open', tone: 'warn' },
      }),
    ]);
    expect(screen.getByText('mostly open')).toBeTruthy();
  });

  it('a row with no exit mix renders neither sub-line nor badge — not a zero', () => {
    renderRows([{ ...baseRow, exit: null, exitText: null, exitState: { id: 'none', label: 'no trades', tone: 'muted' } }]);
    expect(screen.queryByText(/open/)).toBeNull();
    expect(screen.queryByText('no trades')).toBeNull();
  });
});
