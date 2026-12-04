import { apiGet, apiPost, apiDelete } from './client';

// ── MT5 Trading ──

export function fetchMt5Account() {
  return apiGet('/api/trading/mt5/account');
}

export function fetchMt5Positions() {
  return apiGet('/api/trading/mt5/positions');
}

export function fetchMt5History() {
  return apiGet('/api/trading/mt5/history');
}

export function placeMt5Order({ symbol, type, volume, sl, tp, comment }) {
  return apiPost('/api/trading/mt5/order', { symbol, type, volume, sl, tp, comment });
}

/**
 * ── DELETE, NOT POST (2026-12-04, #1367) ─────────────────────────────────────────────────────────
 * `@Delete('close/:ticket')` is the declared route; this helper posted to it, so it would have 404'd
 * the first time anything called it. Nothing does — which is the only reason closing a single position
 * from the UI has never silently failed. It is a one-line fix to a money-path helper, so it is fixed
 * rather than deleted: the next caller should not inherit the typo.
 */
export function closeMt5Position(ticket) {
  return apiDelete(`/api/trading/mt5/close/${encodeURIComponent(ticket)}`);
}

export function closeAllMt5Positions() {
  return apiPost('/api/trading/mt5/close-all');
}

export function closeProfitableMt5Positions() {
  return apiPost('/api/trading/mt5/close-profitable');
}

// ── Trading212 ──

export function sellAllProfitableT212() {
  return apiPost('/api/portfolio/trading212/close-profitable');
}

// ── Unified ──

export async function takeAllProfits() {
  const [mt5Result, t212Result] = await Promise.allSettled([
    closeProfitableMt5Positions().catch(() => null),
    sellAllProfitableT212().catch(() => null),
  ]);

  return {
    mt5: mt5Result.status === 'fulfilled' ? mt5Result.value : { closed: 0, failed: 0, skipped: 0, totalPnl: 0, closedTickets: [] },
    t212: t212Result.status === 'fulfilled' ? t212Result.value : { sold: 0, failed: 0, skipped: 0, totalPnl: 0, soldTickers: [] },
  };
}
