/* ── PLANNED IN #1235 ──
 * MISSING:  reachability. Nothing in src/ or nest/src/ names this file — no import, no route,
 *           no dynamic load. Either it is dead code, or it is a capability nobody wired up, and
 *           those two need opposite responses.
 * TODAY:    found by the name-reference scan in scripts/audit-code-health.cjs (see
 *           docs/CODE-HEALTH.md). Decide DELETE / WIRE UP / KEEP+explain, record it on the
 *           issue, then re-bank: node scripts/audit-code-health.cjs --write
 * WHEN BUILT: the file is either gone, or reachable and named by something.
 * CODE-HEALTH-MARKER — written by scripts/audit-code-health.cjs; re-run it rather than editing.
 */

import { useState, useCallback } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { apiPost, apiGet } from '../core/api/client';
import LoadingSkeleton from '../components/LoadingSkeleton';
import EmptyState from '../components/EmptyState';
import ApiOfflineBanner from '../components/ApiOfflineBanner';
import NoticeBlock from '../components/NoticeBlock';
import { noticeFromError } from '../core/notices/from-error.js';
import { formatDecimals } from '../core/format-utils';
import './advanced-research.css';
import { PageInfoSlotContent } from '../core/top-row-slot';

const AREAS = [
  { id: 'overview', name: 'Investigation Overview', desc: 'Price, conviction score, analyst consensus, earnings proximity', icon: '🔍' },
  { id: 'sentiment', name: 'Sentiment Analysis', desc: 'News sentiment, social media buzz, article breakdown', icon: '💬' },
  { id: 'analysts', name: 'Analyst Targets', desc: 'High, low, mean, consensus from Finnhub', icon: '🎯' },
  { id: 'articles', name: 'News Articles', desc: 'Recent articles with sentiment tagging', icon: '📰' },
  { id: 'fundamental', name: 'Fundamentals', desc: 'Earnings proximity, price targets, conviction model', icon: '📋' },
  { id: 'technical', name: 'Technical Indicators', desc: 'RSI, MACD, moving averages from live data', icon: '📈' },
];

export default function AdvancedResearchPage() {
  const [symbol, setSymbol] = useState('');
  const [selected, setSelected] = useState(null);
  const [lastSymbol, setLastSymbol] = useState(null);

  const investigateMutation = useMutation({
    mutationFn: (sym) => apiPost('/api/research/investigations', { symbol: sym, trigger: 'manual' }),
    onSuccess: () => setLastSymbol(symbol.toUpperCase()),
  });

  /**
   * ── THERE IS NO BULK INDICATOR ROUTE, AND THE PANEL ASSUMED ONE (2026-12-04, #1367) ─────────────
   * This called `/api/indicators/:symbol`, which no controller declares, inside a query whose failure
   * the panel did not branch on — so the Technical tab rendered a full grid of `—` that reads as
   * "no data yet" rather than "the URL is wrong". It had never shown a number.
   *
   * The declared route is `/api/indicators/:symbol/:indicator` and it returns ONE series with a
   * `currentValue`. So the panel's figures are fetched as the five series it actually displays.
   *
   * ⚠️ BOLLINGER IS GONE FROM THIS PANEL, and so is MACD's signal line — neither is served by the
   * indicator service (`rsi · macd · sma · ema · atr · adx · cci · mfi`). They were rendering `—` for
   * the same reason and would have gone on doing so. A card that can never fill is not a placeholder;
   * it is a claim that the number exists.
   *
   * ⚠️ NO per-series catch. One failed series fails the query, so `isError` is true and the panel says
   * so. Quietly substituting `null` per indicator would put five honest-looking dashes back.
   */
  const INDICATOR_CARDS = [
    { key: 'rsi14', indicator: 'rsi', period: 14 },
    { key: 'macd', indicator: 'macd', period: 14 },
    { key: 'sma20', indicator: 'sma', period: 20 },
    { key: 'sma50', indicator: 'sma', period: 50 },
    { key: 'sma200', indicator: 'sma', period: 200 },
  ];
  const indicatorsQuery = useQuery({
    queryKey: ['indicators', lastSymbol],
    queryFn: async () => {
      const pairs = await Promise.all(
        INDICATOR_CARDS.map(async (d) => {
          const r = await apiGet(
            `/api/indicators/${encodeURIComponent(lastSymbol)}/${d.indicator}?tf=1d&period=${d.period}`,
          );
          return [d.key, typeof r?.currentValue === 'number' ? r.currentValue : null];
        }),
      );
      return Object.fromEntries(pairs);
    },
    enabled: !!lastSymbol,
    staleTime: 30000,
  });

  const analystQuery = useQuery({
    queryKey: ['analyst', lastSymbol],
    queryFn: () => apiGet(`/api/research/analyst/targets/${lastSymbol}`),
    enabled: !!lastSymbol,
    staleTime: 60000,
  });

  const handleRun = useCallback((symOverride) => {
    const sym = (symOverride || symbol).trim().toUpperCase();
    if (!sym) return;
    setSymbol(sym);
    investigateMutation.mutate(sym);
  }, [symbol, investigateMutation]);

  const inv = investigateMutation.data;
  const findings = inv?.keyFindings || {};
  const ind = indicatorsQuery.data || {};
  const at = analystQuery.data || {};

  const convictionColor = findings.convictionScore > 70 ? '#22c55e' : findings.convictionScore > 40 ? '#f59e0b' : '#ef4444';

  return (
    <div className="ar-page">
      <motion.header className="ar-header" initial={{ opacity: 0, y: -10 }} animate={{ opacity: 1, y: 0 }}>
        <div>
          <h1>Advanced Research Engine
          <PageInfoSlotContent>
            Deep-dive analysis — real-time Finnhub data: quote, news sentiment, analyst targets, social buzz.
          </PageInfoSlotContent>
        </h1>
        </div>
      </motion.header>

      {/* ── Symbol Input ── */}
      <motion.div className="ar-controls" initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ delay: 0.05 }}>
        <input
          type="text"
          className="ar-symbol-input"
          placeholder="Enter symbol (e.g. AAPL, NVDA)..."
          value={symbol}
          onChange={(e) => setSymbol(e.target.value.toUpperCase())}
          onKeyDown={(e) => e.key === 'Enter' && handleRun()}
        />
        <button className="ar-run-btn" onClick={() => handleRun()} disabled={investigateMutation.isPending || !symbol.trim()}>
          {investigateMutation.isPending ? '⏳ Investigating...' : '▶ Investigate'}
        </button>
      </motion.div>

      {investigateMutation.isError && <ApiOfflineBanner />}

      {/* ── Research Area Cards ── */}
      <motion.div className="ar-grid" initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.08 }}>
        {AREAS.map((area, i) => (
          <motion.div
            key={area.id}
            className={`ar-card ${selected === area.id ? 'ar-selected' : ''} ${!lastSymbol ? 'ar-disabled' : ''}`}
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.08 + i * 0.04 }}
            onClick={() => lastSymbol && setSelected(selected === area.id ? null : area.id)}
          >
            <span className="ar-card-icon">{area.icon}</span>
            <h3>{area.name}</h3>
            <p>{area.desc}</p>
          </motion.div>
        ))}
      </motion.div>

      {/* ── Detail Panels ── */}
      <AnimatePresence>
        {selected && lastSymbol && (
          <motion.div
            className="ar-detail"
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: 'auto' }}
            exit={{ opacity: 0, height: 0 }}
            transition={{ duration: 0.2 }}
            key={selected}
          >
            {investigateMutation.isPending && <LoadingSkeleton variant="card" count={1} />}

            {/* Overview */}
            {selected === 'overview' && findings.convictionScore != null && (
              <div className="ar-panel">
                <h2>{lastSymbol} — Investigation Overview</h2>
                <div className="ar-overview-grid">
                  <div className="ar-ov-card">
                    <span className="ar-ov-label">Price</span>
                    <span className="ar-ov-val">${findings.price?.toFixed(2) || '—'}</span>
                  </div>
                  <div className="ar-ov-card">
                    <span className="ar-ov-label">Conviction</span>
                    <span className="ar-ov-val" style={{ color: convictionColor }}>{findings.convictionScore}/100</span>
                    <span className="ar-ov-sub" style={{ color: convictionColor }}>{findings.convictionLabel}</span>
                  </div>
                  <div className="ar-ov-card">
                    <span className="ar-ov-label">Analyst Consensus</span>
                    <span className="ar-ov-val">{findings.analystTarget?.consensus || '—'}</span>
                  </div>
                  <div className="ar-ov-card">
                    <span className="ar-ov-label">Earnings</span>
                    <span className="ar-ov-val">{findings.earningsProximity?.nextDate || '—'}</span>
                    {findings.earningsProximity?.daysUntil != null && (
                      <span className="ar-ov-sub">{findings.earningsProximity.daysUntil} days away</span>
                    )}
                  </div>
                </div>
                {inv?.summary && (
                  <div className="ar-summary">
                    <h4>AI Summary</h4>
                    <p>{inv.summary}</p>
                  </div>
                )}
                {inv?.actionItems?.length > 0 && (
                  <div className="ar-actions">
                    <h4>Action Items</h4>
                    {inv.actionItems.map((a, i) => (
                      <div key={i} className="ar-action-row">{a.priority === 'high' ? '🔴' : a.priority === 'medium' ? '🟡' : '🟢'} {a.text}</div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* Sentiment */}
            {selected === 'sentiment' && (
              <div className="ar-panel">
                <h2>{lastSymbol} — Sentiment Analysis</h2>
                <div className="ar-sentiment-grid">
                  <div className="ar-sent-card">
                    <span className="ar-sent-label">News Bullish</span>
                    <span className="ar-sent-val" style={{ color: 'var(--color-profit)' }}>{findings.newsSentiment?.bullish ?? '—'}</span>
                  </div>
                  <div className="ar-sent-card">
                    <span className="ar-sent-label">News Bearish</span>
                    <span className="ar-sent-val" style={{ color: 'var(--color-loss)' }}>{findings.newsSentiment?.bearish ?? '—'}</span>
                  </div>
                  <div className="ar-sent-card">
                    <span className="ar-sent-label">Buzz Score</span>
                    <span className="ar-sent-val">{findings.newsSentiment?.buzz ?? '—'}</span>
                  </div>
                  <div className="ar-sent-card">
                    <span className="ar-sent-label">Reddit Sentiment</span>
                    <span className="ar-sent-val" style={{ color: findings.socialSentiment?.reddit > 0 ? 'var(--color-profit)' : 'var(--color-loss)' }}>
                      {findings.socialSentiment?.reddit?.toFixed(1) ?? '—'}
                    </span>
                  </div>
                  <div className="ar-sent-card">
                    <span className="ar-sent-label">Twitter Sentiment</span>
                    <span className="ar-sent-val" style={{ color: findings.socialSentiment?.twitter > 0 ? 'var(--color-profit)' : 'var(--color-loss)' }}>
                      {findings.socialSentiment?.twitter?.toFixed(1) ?? '—'}
                    </span>
                  </div>
                  <div className="ar-sent-card">
                    <span className="ar-sent-label">Articles Analyzed</span>
                    <span className="ar-sent-val">{findings.articles?.length || 0}</span>
                  </div>
                </div>
              </div>
            )}

            {/* Analyst Targets */}
            {selected === 'analysts' && (
              <div className="ar-panel">
                <h2>{lastSymbol} — Analyst Targets</h2>
                <div className="ar-analyst-grid">
                  <div className="ar-analyst-card">
                    <span className="ar-analyst-label">High</span>
                    <span className="ar-analyst-val" style={{ color: 'var(--color-profit)' }}>${findings.analystTarget?.high?.toFixed(2) || at.high || '—'}</span>
                  </div>
                  <div className="ar-analyst-card">
                    <span className="ar-analyst-label">Mean</span>
                    <span className="ar-analyst-val">${findings.analystTarget?.mean?.toFixed(2) || at.mean || '—'}</span>
                  </div>
                  <div className="ar-analyst-card">
                    <span className="ar-analyst-label">Low</span>
                    <span className="ar-analyst-val" style={{ color: 'var(--color-loss)' }}>${findings.analystTarget?.low?.toFixed(2) || at.low || '—'}</span>
                  </div>
                  <div className="ar-analyst-card">
                    <span className="ar-analyst-label">Consensus</span>
                    <span className="ar-analyst-val">{findings.analystTarget?.consensus || at.consensus || '—'}</span>
                  </div>
                </div>
                {findings.price && findings.analystTarget?.mean && (
                  <div className="ar-upside">
                    Upside to mean target: <strong style={{ color: findings.analystTarget.mean > findings.price ? 'var(--color-profit)' : 'var(--color-loss)' }}>
                      {(((findings.analystTarget.mean - findings.price) / findings.price) * 100).toFixed(1)}%
                    </strong>
                  </div>
                )}
              </div>
            )}

            {/* News Articles */}
            {selected === 'articles' && (
              <div className="ar-panel">
                <h2>{lastSymbol} — News Articles ({findings.articles?.length || 0})</h2>
                <div className="ar-article-list">
                  {(findings.articles || []).map((a, i) => (
                    <div key={i} className={`ar-article-row ar-art-${a.sentiment > 0.1 ? 'pos' : a.sentiment < -0.1 ? 'neg' : 'neut'}`}>
                      <span className="ar-art-sent">{a.sentiment > 0.1 ? '🟢' : a.sentiment < -0.1 ? '🔴' : '⚪'}</span>
                      <span className="ar-art-headline">{a.headline}</span>
                      <span className="ar-art-source">{a.source}</span>
                      <span className="ar-art-age">{a.age}</span>
                    </div>
                  ))}
                  {(!findings.articles || findings.articles.length === 0) && (
                    <p className="ar-empty">No articles found for {lastSymbol}.</p>
                  )}
                </div>
              </div>
            )}

            {/* Fundamentals */}
            {selected === 'fundamental' && (
              <div className="ar-panel">
                <h2>{lastSymbol} — Fundamentals</h2>
                <div className="ar-fund-grid">
                  <div className="ar-fund-card">
                    <span className="ar-fund-label">Price</span>
                    <span className="ar-fund-val">${findings.price?.toFixed(2) || '—'}</span>
                  </div>
                  <div className="ar-fund-card">
                    <span className="ar-fund-label">Analyst Mean Target</span>
                    <span className="ar-fund-val">${findings.analystTarget?.mean?.toFixed(2) || at.mean || '—'}</span>
                  </div>
                  <div className="ar-fund-card">
                    <span className="ar-fund-label">Next Earnings</span>
                    <span className="ar-fund-val">{findings.earningsProximity?.nextDate || '—'}</span>
                    <span className="ar-fund-sub">{findings.earningsProximity?.daysUntil != null ? `${findings.earningsProximity.daysUntil} days` : ''}</span>
                  </div>
                  <div className="ar-fund-card">
                    <span className="ar-fund-label">Conviction Model</span>
                    <span className="ar-fund-val" style={{ color: convictionColor }}>{findings.convictionLabel}</span>
                    <span className="ar-fund-sub">
                      News(30) + Analyst(25) + Social(20) + Volume(15) + Momentum(10) = {findings.convictionScore}/100
                    </span>
                  </div>
                </div>
              </div>
            )}

            {/* Technical */}
            {selected === 'technical' && (
              <div className="ar-panel">
                <h2>{lastSymbol} — Technical Indicators</h2>
                {indicatorsQuery.isLoading ? <LoadingSkeleton variant="card" count={1} /> : indicatorsQuery.isError ? (
                  <NoticeBlock
                    notice={noticeFromError(indicatorsQuery.error, 'TCS-SYS-002', { operation: 'load technical indicators' })}
                  />
                ) : (
                  <div className="ar-tech-grid">
                    <div className="ar-tech-card">
                      <span className="ar-tech-label">RSI (14)</span>
                      <span className="ar-tech-val" style={{ color: (ind.rsi14 ?? 50) > 70 ? 'var(--color-loss)' : (ind.rsi14 ?? 50) < 30 ? 'var(--color-profit)' : 'var(--ink)' }}>
                        {formatDecimals(ind.rsi14, 1)}
                      </span>
                      <span className="ar-tech-sub">{(ind.rsi14 ?? 50) > 70 ? 'Overbought' : (ind.rsi14 ?? 50) < 30 ? 'Oversold' : 'Neutral'}</span>
                    </div>
                    <div className="ar-tech-card">
                      <span className="ar-tech-label">MACD</span>
                      <span className="ar-tech-val">{formatDecimals(ind.macd, 3)}</span>
                      <span className="ar-tech-sub">MACD line — the service does not return a signal line</span>
                    </div>
                    <div className="ar-tech-card">
                      <span className="ar-tech-label">SMA 20</span>
                      <span className="ar-tech-val">{formatDecimals(ind.sma20, 2)}</span>
                    </div>
                    <div className="ar-tech-card">
                      <span className="ar-tech-label">SMA 50</span>
                      <span className="ar-tech-val">{formatDecimals(ind.sma50, 2)}</span>
                    </div>
                    <div className="ar-tech-card">
                      <span className="ar-tech-label">SMA 200</span>
                      <span className="ar-tech-val">{formatDecimals(ind.sma200, 2)}</span>
                    </div>
                  </div>
                )}
              </div>
            )}
          </motion.div>
        )}
      </AnimatePresence>

      {/* Empty State */}
      {!lastSymbol && !investigateMutation.isPending && (
        <EmptyState
          icon="🔬"
          title="Enter a symbol to investigate"
          description="Deep-dive analysis pulls live data from Finnhub: quotes, news sentiment, analyst targets, social buzz, and earnings proximity — all scored into a conviction model."
        />
      )}
    </div>
  );
}
