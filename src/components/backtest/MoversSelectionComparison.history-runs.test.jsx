/**
 * MoversSelectionComparison.history-runs.test.jsx — the SYMBOLS column on a stored movers test.
 *
 * ── WHY THIS EXISTS ─────────────────────────────────────────────────────────────────────────────
 * A movers test is not one run. It is one per-symbol engine run, and the test's `trades` count is
 * taken AFTER the selection filter. Measured 2026-12-03 on `movers-winners-2026-11-11`: the stored
 * test reports **29** trades while its single engine run took **63** — both true, different
 * populations. A history table that shows only the first lets a reader conclude the engine agreed
 * with the selection, which it never does.
 *
 * ⚠️ THE LOAD-BEARING ASSERTIONS are (a) the engine count is rendered beside the symbol, and (b) the
 * body has exactly as many cells as the header has columns — a `<td>` added without a `<th>` shifts
 * every value one column left, which reads as a wrong number rather than a broken table.
 * ⚠️ And an EMPTY `runs` array must say "not stored", not "—": the first means the per-trade detail
 * cannot be opened, the second means nothing ran.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

vi.mock('../../core/api/client', () => ({
  apiGet: vi.fn(),
}));

import { apiGet } from '../../core/api/client';
import { SelectionHistory } from './MoversSelectionComparison.jsx';

const baseRow = {
  id: 'sel-1',
  profileKey: 'pk-1',
  datasetName: 'movers-winners-2026-11-11',
  answerDate: '2026-11-11',
  side: 'winners',
  directionMode: 'long',
  protocolId: 'movers-v1-long',
  topN: 1,
  cutoffUtc: '15:30',
  totals: { trades: 29, wins: 5, winRate: 17.24, netPnl: 229.49 },
  semanticsVersion: 3,
  engineVersion: '0.184.0',
  createdAt: '2026-12-03T15:50:16.329Z',
  runs: [{ runId: 'run-1', symbol: 'NXXT', engineTrades: 63 }],
};

function renderHistory(payload) {
  apiGet.mockResolvedValue(payload);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <SelectionHistory profileKey="pk-1" profileLabel="Movers · long" semanticsVersion={3} />
    </QueryClientProvider>,
  );
}

afterEach(cleanup);
beforeEach(() => apiGet.mockReset());

describe('SelectionHistory — the Symbols column', () => {
  it('shows the symbol with its ENGINE trade count beside the kept count', async () => {
    renderHistory({ profiles: 1, selections: [baseRow] });

    const symbolCell = await screen.findByTitle(/NXXT — the engine took 63 trade/);
    expect(symbolCell).toBeTruthy();
    // the symbol and the engine count are both visible text, not a hover-only title
    expect(symbolCell.textContent).toContain('NXXT');
    expect(symbolCell.textContent).toContain('63');
    // and the kept count sits in its own cell, so the 63/29 split is readable without arithmetic
    expect(screen.getByText('29')).toBeTruthy();
  });

  it('renders one cell per column — a missing <th> would shift every value', async () => {
    const { container } = renderHistory({ profiles: 1, selections: [baseRow] });
    await screen.findByTitle(/NXXT — the engine took 63 trade/);

    const headerCells = container.querySelectorAll('thead th').length;
    const firstRowCells = container.querySelectorAll('tbody tr td').length;
    expect(headerCells).toBe(7); // When · Direction · Top · Symbols · Trades · Win rate · P/L
    expect(firstRowCells).toBe(headerCells);
  });

  it('lists EVERY candidate symbol — a five-symbol test is five runs, not one', async () => {
    renderHistory({
      profiles: 1,
      selections: [
        {
          ...baseRow,
          id: 'sel-2',
          runs: [
            { runId: 'r-a', symbol: 'SAN', engineTrades: 4 },
            { runId: 'r-b', symbol: 'EOSE', engineTrades: 2 },
          ],
        },
      ],
    });
    await screen.findByTitle(/SAN — the engine took 4 trade/);
    expect(screen.getByTitle(/EOSE — the engine took 2 trade/)).toBeTruthy();
  });

  it('says "not stored" — never a dash — when the engine run did not persist', async () => {
    renderHistory({ profiles: 1, selections: [{ ...baseRow, runs: [] }] });
    const cell = await screen.findByText('not stored');
    expect(cell).toBeTruthy();
    expect(cell.getAttribute('title')).toMatch(/cannot be opened/i);
    // the summary still renders: an absent run is not an absence of totals
    expect(screen.getByText('29')).toBeTruthy();
  });

  it('still renders a row from an older API reply that predates the runs field', async () => {
    // A deployed frontend can talk to an older API during a partial rollout. `runs` absent must
    // behave like empty, not throw — the component's own five-state rule.
    const withoutRuns = { ...baseRow };
    delete withoutRuns.runs;
    renderHistory({ profiles: 1, selections: [withoutRuns] });
    await waitFor(() => expect(screen.getByText('not stored')).toBeTruthy());
  });
});

describe('SelectionHistory — #1365 stored-vs-reported', () => {
  const withStored = (stored) => ({ ...baseRow, stored });

  it('is SILENT when the stored trades agree with the row', async () => {
    renderHistory({
      profiles: 1,
      selections: [withStored({ engineTrades: 125, keptTrades: 29, admittedTrades: 0, keptRealisedPnl: 0, keptMarkedPnl: 0, admittedRealisedPnl: 0, admittedMarkedPnl: 0, unstamped: 0 })],
    });
    await screen.findByTitle(/NXXT — the engine took 63 trade/);
    // the page's standing complaint is volume: agreement must add no words at all
    expect(screen.queryByText('unstamped')).toBeNull();
    expect(screen.queryByText('stored ≠ reported')).toBeNull();
  });

  it('says "unstamped" for a run that predates the stamp columns', async () => {
    renderHistory({
      profiles: 1,
      selections: [withStored({ engineTrades: 125, keptTrades: 0, admittedTrades: 0, keptRealisedPnl: 0, keptMarkedPnl: 0, admittedRealisedPnl: 0, admittedMarkedPnl: 0, unstamped: 125 })],
    });
    const tag = await screen.findByText('unstamped');
    expect(tag.getAttribute('title')).toMatch(/cannot be checked/i);
  });

  it('flags a stored population that does not match the reported one', async () => {
    renderHistory({
      profiles: 1,
      selections: [withStored({ engineTrades: 125, keptTrades: 47, admittedTrades: 15, keptRealisedPnl: 0, keptMarkedPnl: 0, admittedRealisedPnl: 0, admittedMarkedPnl: 0, unstamped: 0 })],
    });
    const tag = await screen.findByText('stored ≠ reported');
    expect(tag.getAttribute('title')).toMatch(/47 survived .* but this row reports 29/i);
  });

  it('adds NO extra cell — a span, not a td, or every value shifts left', async () => {
    const { container } = renderHistory({
      profiles: 1,
      selections: [withStored({ engineTrades: 125, keptTrades: 47, admittedTrades: 15, keptRealisedPnl: 0, keptMarkedPnl: 0, admittedRealisedPnl: 0, admittedMarkedPnl: 0, unstamped: 0 })],
    });
    await screen.findByText('stored ≠ reported');
    expect(container.querySelectorAll('thead th').length).toBe(container.querySelectorAll('tbody tr td').length);
  });
});
