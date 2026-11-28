/**
 * TradeHistoryPage — every trade this app recorded, and what it was countable for.
 *
 * ── WHAT THIS PAGE IS FOR (restated 2026-11-28) ─────────────────────────────────────────────────
 * The account pages answer "what am I holding". This one answers **"what happened, and was it my
 * bot's doing"** — which is the question the owner keeps asking and could not answer on screen,
 * because the fields that answer it (`legProtocolId`, `strategy`, `abTestSide`, `closeReason`) were
 * in the payload and rendered nowhere.
 *
 * ── THE THREE RULES IT NOW FOLLOWS, EACH FROM A MEASURED DEFECT ─────────────────────────────────
 * 1. **`pnlInvalid` rows are excluded AND counted.** `trade.pnlInvalid` marks a P&L the broker did
 *    not earn (#805 — 82 fabricated rows made a P&L report wrong). The old page computed win rate and
 *    best/worst over every closed row, so a fabricated figure could decide the summary. Excluded rows
 *    are named, never silently dropped.
 * 2. **An empty set is not a zero.** With no countable closed trades the old page printed a win rate
 *    of **0%** and best/worst of **$0.00** — three confident figures computed from nothing. They now
 *    render "—" and the tiles say so.
 * 3. **The tiles reconcile with each other.** Net P&L is computed over the SAME rows the win rate
 *    uses, so the strip cannot tell two different stories (the defect the T212 tiles were fixed for).
 *
 * ── DESIGN: QUOTED, NOT DRAWN ───────────────────────────────────────────────────────────────────
 * Summary Strip, Chip Bar and Dense Table are the named specimens from `/development/theme`, shared
 * through `core/specimens.css`. Nothing bespoke lives in `trade-history.css` except this page's own
 * layout. Register row 282 is the reason: *"it's almost like every table gets its own approach."*
 */
import { useState, useCallback, useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { apiGet } from '../core/api/client';
import { feedUnavailable } from '../core/api/feed-state.js';
import { noticeFromError } from '../core/notices/from-error.js';
import NoticeBlock from '../components/NoticeBlock';
import EmptyState from '../components/EmptyState';
import LoadingSkeleton from '../components/LoadingSkeleton';
import LastUpdated from '../components/LastUpdated';
import { formatDateTime, formatPnl, formatAmount } from '../core/format-utils';
import './trade-history.css';

const SOURCES = [
  { id: 'all', label: 'All' },
  { id: 'mt5', label: 'MT5' },
  { id: 'trading212', label: 'Trading212' },
];

const DATE_RANGES = [
  { id: '7', label: '7 days' },
  { id: '30', label: '30 days' },
  { id: '90', label: '90 days' },
  { id: 'all', label: 'All time' },
];

/**
 * CSV_COLUMNS — the header and one row's cells in the SAME order.
 *
 * ⚠️ ONE LIST, NOT TWO. The old export built its header string and its row array separately, so the
 * two could drift and an exported CSV would carry a column that no longer matched its heading. Here
 * the header is derived from the same list that produces the cells.
 */
const CSV_COLUMNS = [
  ['Opened', (t) => (t.openedAt ? new Date(t.openedAt).toISOString() : '')],
  ['Closed', (t) => (t.closedAt ? new Date(t.closedAt).toISOString() : '')],
  ['Symbol', (t) => t.symbol ?? ''],
  ['Side', (t) => (t.side ?? '').toUpperCase()],
  ['Qty', (t) => t.quantity ?? ''],
  ['Entry', (t) => t.entryPrice ?? ''],
  ['Exit', (t) => t.exitPrice ?? ''],
  ['P&L', (t) => t.pnl ?? ''],
  ['P&L countable', (t) => (t.pnlInvalid ? 'no' : 'yes')],
  ['Status', (t) => t.status ?? ''],
  ['Made by', (t) => t.strategy || t.legProtocolId || t.origin || ''],
  ['Provider', (t) => t.provider ?? ''],
  ['Account', (t) => t.accountId ?? ''],
];

/** RFC-4180: a field containing a comma, a quote or a newline is quoted, and quotes are doubled. */
function csvField(value) {
  const s = value == null ? '' : String(value);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function exportCSV(trades) {
  const lines = [
    CSV_COLUMNS.map(([h]) => csvField(h)).join(','),
    ...trades.map((t) => CSV_COLUMNS.map(([, get]) => csvField(get(t))).join(',')),
  ];
  const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `trade-history-${new Date().toISOString().slice(0, 10)}.csv`;
  link.click();
  URL.revokeObjectURL(url);
}

/**
 * summarise — everything the strip shows, derived ONCE from one countable set.
 *
 * A "countable" closed trade is `status === 'closed'` with a finite `pnl` that the broker did not
 * flag as invalid. A scratch (`pnl === 0`) is countable and counts as neither a win nor a loss —
 * dropping it would inflate the win rate.
 */
export function summarise(trades, apiSummary) {
  const countable = trades.filter(
    (t) => t.status === 'closed' && !t.pnlInvalid && Number.isFinite(Number(t.pnl)),
  );
  const wins = countable.filter((t) => Number(t.pnl) > 0);
  const losses = countable.filter((t) => Number(t.pnl) < 0);
  const scratches = countable.length - wins.length - losses.length;
  const netPnl = countable.reduce((sum, t) => sum + Number(t.pnl), 0);
  const pnls = countable.map((t) => Number(t.pnl));
  const excludedInvalid = trades.filter((t) => t.status === 'closed' && t.pnlInvalid).length;

  return {
    countable: countable.length,
    wins: wins.length,
    losses: losses.length,
    scratches,
    // `null` — not 0 — when there is nothing to divide by. The tile renders "—".
    winRate: countable.length ? Math.round((wins.length / countable.length) * 100) : null,
    netPnl: countable.length ? netPnl : null,
    best: pnls.length ? Math.max(...pnls) : null,
    worst: pnls.length ? Math.min(...pnls) : null,
    excludedInvalid,
    // The API's own total, kept beside the derived one so a disagreement is visible rather than
    // hidden behind a single figure (a derived number must not hide the data it came from).
    apiTotalPnl: apiSummary?.totalPnl ?? null,
    open: apiSummary?.open ?? trades.filter((t) => t.status === 'open').length,
    rejected: apiSummary?.rejected ?? trades.filter((t) => t.status === 'rejected').length,
  };
}

function Stat({ label, value, tone, hint }) {
  return (
    <div className={`thm-stat${tone === 'accent' ? ' thm-stat--accent' : ''}`} title={hint}>
      <span className="thm-stat-label">{label}</span>
      <span className={`thm-stat-value${tone === 'pos' ? ' thm-pos' : tone === 'neg' ? ' thm-neg' : ''}`}>
        {value}
      </span>
    </div>
  );
}

function ChipSet({ label, options, value, onChange }) {
  return (
    <div className="thm-chipset" role="group" aria-label={label}>
      <span className="thm-chipset-label">{label}</span>
      {options.map((o) => (
        <button
          key={o.id}
          type="button"
          className={`thm-chip${value === o.id ? ' is-on' : ''}`}
          aria-pressed={value === o.id}
          onClick={() => onChange(o.id)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

export default function TradeHistoryPage() {
  const [source, setSource] = useState('all');
  const [dateRange, setDateRange] = useState('30');

  const historyQuery = useQuery({
    queryKey: ['trade-history', source, dateRange],
    queryFn: async () => {
      const params = new URLSearchParams();
      if (source !== 'all') params.set('provider', source);
      if (dateRange !== 'all') params.set('days', dateRange);
      params.set('limit', '200');
      return apiGet(`/api/trading/trade-history?${params.toString()}`);
    },
    staleTime: 30_000,
    refetchInterval: 300_000,
  });

  // ⚠️ NO `.catch(() => [])` ANYWHERE ON THIS PATH (#782 / INV-NO-EMPTY-SWALLOW). A failed request and
  // an account with no trades must not render the same "no trades found" sentence — the first is a
  // broken feed and the second is a fact.
  const trades = useMemo(
    () => (Array.isArray(historyQuery.data?.trades) ? historyQuery.data.trades : []),
    [historyQuery.data],
  );
  const s = useMemo(() => summarise(trades, historyQuery.data?.summary), [trades, historyQuery.data]);
  const unreadable = feedUnavailable(historyQuery);
  const onExport = useCallback(() => exportCSV(trades), [trades]);

  const pnlTone = s.netPnl == null ? undefined : s.netPnl >= 0 ? 'pos' : 'neg';

  return (
    <div className="trh-page">
      <div className="trh-toolbar">
        <div className="trh-toolbar-stats">
          <span>Total <strong>{formatAmount(trades.length, 0)}</strong></span>
          <span>Countable <strong>{formatAmount(s.countable, 0)}</strong></span>
          <span>Open <strong>{formatAmount(s.open, 0)}</strong></span>
          {s.rejected > 0 && <span>Rejected <strong>{formatAmount(s.rejected, 0)}</strong></span>}
          <LastUpdated at={historyQuery.dataUpdatedAt} inline />
        </div>
        <div className="trh-toolbar-actions">
          <button
            type="button"
            className="thm-chip trh-chip-btn"
            onClick={() => historyQuery.refetch()}
            disabled={historyQuery.isFetching}
          >
            {historyQuery.isFetching ? 'Refreshing…' : 'Refresh'}
          </button>
          <button
            type="button"
            className="thm-chip trh-chip-btn"
            onClick={onExport}
            disabled={trades.length === 0}
            title={trades.length === 0 ? 'Nothing to export' : `Export ${trades.length} row(s) as CSV`}
          >
            Export CSV
          </button>
        </div>
      </div>

      <div className="thm-chipbar">
        <ChipSet label="Source" options={SOURCES} value={source} onChange={setSource} />
        <ChipSet label="Range" options={DATE_RANGES} value={dateRange} onChange={setDateRange} />
      </div>

      {historyQuery.error && (
        <NoticeBlock
          notice={noticeFromError(historyQuery.error, 'TCS-SYS-007', { operation: 'read the trade history' })}
        />
      )}

      <div className="thm-tint">
        <div className="thm-stat-grid">
          <Stat
            label="Win rate"
            value={s.winRate == null ? '—' : `${s.winRate}%`}
            tone={s.winRate == null ? undefined : s.winRate >= 50 ? 'pos' : 'neg'}
            hint={s.winRate == null
              ? 'No countable closed trade in this range, so there is no rate — this is not 0%.'
              : `${s.wins} win(s) of ${s.countable} countable closed trade(s).`}
          />
          <Stat
            label="Net P&L"
            value={s.netPnl == null ? '—' : formatPnl(s.netPnl)}
            tone={pnlTone}
            hint={s.netPnl == null
              ? 'No countable closed trade, so nothing to net.'
              : `Sum of ${s.countable} countable closed trade(s), in each account's own currency — not FX-converted.`}
          />
          <Stat
            label="Best"
            value={s.best == null ? '—' : formatPnl(s.best)}
            tone={s.best == null ? undefined : 'pos'}
            hint={s.best == null ? 'No countable closed trade.' : 'Largest single countable result.'}
          />
          <Stat
            label="Worst"
            value={s.worst == null ? '—' : formatPnl(s.worst)}
            tone={s.worst == null ? undefined : 'neg'}
            hint={s.worst == null ? 'No countable closed trade.' : 'Smallest single countable result.'}
          />
          <Stat
            label="Wins / losses"
            value={`${s.wins} / ${s.losses}${s.scratches ? ` · ${s.scratches} flat` : ''}`}
            hint="Countable closed trades only. A flat result (exactly zero) is counted as neither."
          />
        </div>
      </div>

      {s.excludedInvalid > 0 && (
        <p className="trh-payout" role="note">
          ⚠️ <strong>{s.excludedInvalid}</strong> closed trade{s.excludedInvalid === 1 ? '' : 's'} carry
          a P&amp;L the broker did not earn (<code>pnlInvalid</code>, #805). They are shown below and
          excluded from the win rate, net, best and worst — counting them would let a fabricated figure
          decide the summary.
          {s.apiTotalPnl != null && s.netPnl != null && Math.abs(s.apiTotalPnl - s.netPnl) >= 0.01 && (
            <> The API&apos;s own total is {formatPnl(s.apiTotalPnl)}, which differs because it includes them.</>
          )}
        </p>
      )}

      {s.countable > 0 && s.losses > 0 && (
        <p className="trh-payout">
          {s.wins} win{s.wins === 1 ? '' : 's'} against {s.losses} loss{s.losses === 1 ? '' : 'es'} —
          at 1:1 reward-to-risk it takes <strong>{s.losses - s.wins}</strong> more winning trade
          {s.losses - s.wins === 1 ? '' : 's'} to break even.
        </p>
      )}

      {historyQuery.isLoading ? (
        <LoadingSkeleton variant="table" rows={8} cols={7} />
      ) : trades.length === 0 ? (
        unreadable ? (
          <EmptyState
            icon="⚠️"
            title="The trade history could not be read"
            description="This is not an empty history — the request failed, so nothing here is a fact about your trading."
            actionLabel="Try again"
            actionOnClick={() => historyQuery.refetch()}
          />
        ) : (
          <EmptyState
            icon="📄"
            title="No trades in this range"
            description={
              source === 'all'
                ? 'Nothing was recorded in the selected period. Widen the range, or check that a bot has been trading.'
                : `Nothing from ${source === 'mt5' ? 'MT5' : 'Trading212'} in the selected period. Try All, or widen the range.`
            }
            actionLabel="Show all time"
            actionOnClick={() => setDateRange('all')}
          />
        )
      ) : (
        <>
          <p className="trh-caption">
            P&amp;L is in each account&apos;s own currency and is not FX-converted. Point at a row for
            the full record — close reason, stops, and any A/B arm.
          </p>
          <div className="thm-scroll">
            <table className="thm-table thm-table--dense">
              <thead>
                <tr>
                  <th scope="col">Opened</th>
                  <th scope="col">Symbol</th>
                  <th scope="col">Side</th>
                  <th scope="col">Qty</th>
                  <th scope="col">Entry</th>
                  <th scope="col">Exit</th>
                  <th scope="col">P&amp;L</th>
                  <th scope="col">State</th>
                  <th scope="col">Made by</th>
                  <th scope="col">Source</th>
                </tr>
              </thead>
              <tbody>
                {trades.map((t) => {
                  const countable = t.status === 'closed' && !t.pnlInvalid;
                  const pnl = Number(t.pnl);
                  const attribution = t.strategy || t.legProtocolId || t.origin || null;
                  return (
                    <tr
                      key={t.id}
                      title={[
                        t.closeReason ? `Closed: ${t.closeReason}` : null,
                        t.abTestSide ? `A/B arm: ${t.abTestSide}` : null,
                        t.sl != null ? `SL ${t.sl}` : null,
                        t.tp != null ? `TP ${t.tp}` : null,
                        t.pnlInvalid ? `P&L not counted — ${t.pnlInvalidReason || 'flagged invalid'}` : null,
                        t.brokerComment || null,
                      ].filter(Boolean).join(' · ') || 'No further detail recorded'}
                    >
                      <td>{t.openedAt ? formatDateTime(t.openedAt) : '—'}</td>
                      <td className="thm-sym">{t.symbol || '—'}</td>
                      <td>
                        <span className={`pf-type-badge ${(t.side || '').toLowerCase() === 'buy' ? 'pf-type-buy' : 'pf-type-sell'}`}>
                          {(t.side || '—').toUpperCase()}
                        </span>
                      </td>
                      <td className="num">{t.quantity != null ? formatAmount(t.quantity, 2) : '—'}</td>
                      <td className="num">{t.entryPrice != null ? formatAmount(t.entryPrice, 2) : '—'}</td>
                      <td className="num">{t.exitPrice != null ? formatAmount(t.exitPrice, 2) : '—'}</td>
                      <td className={`num ${countable && pnl > 0 ? 'thm-pos' : countable && pnl < 0 ? 'thm-neg' : 'thm-muted'}`}>
                        {!countable
                          ? t.pnlInvalid ? 'not counted' : '—'
                          : pnl === 0 ? '0.00' : formatPnl(pnl)}
                      </td>
                      <td className={t.status === 'open' ? 'thm-accent' : t.status === 'rejected' ? 'thm-warn' : 'thm-soft'}>
                        {t.status || '—'}
                      </td>
                      <td>
                        {attribution
                          ? <span className="trh-attrib thm-soft">{attribution}</span>
                          : <span className="thm-muted">unattributed</span>}
                      </td>
                      <td className="thm-soft">
                        {t.provider || '—'}
                        {t.accountId ? <span className="thm-muted"> · {t.accountId}</span> : null}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}
