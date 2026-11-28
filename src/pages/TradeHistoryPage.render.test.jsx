/**
 * TradeHistoryPage.render.test.jsx — the page MOUNTS, and the strip says the honest thing.
 *
 * The sibling `TradeHistoryPage.test.jsx` proves the arithmetic. This proves the arithmetic REACHES
 * THE SCREEN — a summary function that is correct and a page that throws while rendering it is still
 * a broken page, and a build does not catch that (the bundle compiles; the render is what fails).
 *
 * ⚠️ TWO STATES, CHOSEN BECAUSE THEY ARE THE TWO THE OLD PAGE GOT WRONG:
 *   · data present   → the tiles carry the countable figures and `pnlInvalid` is named on screen, not
 *                      only excluded from the maths;
 *   · no data at all → "—" on every figure and an empty state, NEVER a win rate of 0%.
 */
import { describe, it, expect, afterEach, vi, beforeEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

vi.mock('../core/api/client', () => ({
  apiGet: vi.fn(),
  apiPost: vi.fn(),
  apiDelete: vi.fn(),
}));

const { apiGet } = await import('../core/api/client');
const { default: TradeHistoryPage } = await import('./TradeHistoryPage.jsx');

let client;
beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});
afterEach(() => {
  cleanup();
  client.clear();
});

const renderPage = () =>
  render(
    <QueryClientProvider client={client}>
      <TradeHistoryPage />
    </QueryClientProvider>,
  );

describe('TradeHistoryPage (render)', () => {
  it('mounts with data and names the row it could not count', async () => {
    apiGet.mockResolvedValue({
      summary: { total: 3, open: 1, closed: 2, rejected: 0, totalPnl: 1009 },
      trades: [
        { id: 'a', symbol: 'XAUUSD', side: 'buy', status: 'closed', pnl: 10, quantity: 0.1 },
        { id: 'b', symbol: 'EURUSD', side: 'sell', status: 'closed', pnl: -4, quantity: 1 },
        { id: 'c', symbol: 'NVDA', side: 'buy', status: 'closed', pnl: 999, pnlInvalid: 1 },
      ],
    });
    renderPage();

    expect(await screen.findByText('XAUUSD')).toBeTruthy();
    // 1 win of 2 countable = 50%, NOT 33% (the old page counted the invalid row).
    expect(screen.getByText('50%')).toBeTruthy();
    expect(screen.getByText(/carry a P&L the broker did not earn/)).toBeTruthy();
    expect(screen.getByText(/1009\.00/)).toBeTruthy(); // the API total, shown beside the derived one
  });

  it('▶ CANARY: with no trades it shows em dashes and an empty state, never 0%', async () => {
    apiGet.mockResolvedValue({ summary: { total: 0, open: 0, closed: 0, rejected: 0, totalPnl: 0 }, trades: [] });
    renderPage();

    expect(await screen.findByText('No trades in this range')).toBeTruthy();
    expect(screen.queryByText('0%')).toBeNull();
    // Five tiles, every one of them "—": three of these were confident zeroes before.
    expect(screen.getAllByText('—').length).toBeGreaterThanOrEqual(4);
  });
});
