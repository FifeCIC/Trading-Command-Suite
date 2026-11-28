/**
 * ProviderHealthPage — Standalone provider health monitoring dashboard.
 * Consumes GET /api/providers/health with TanStack Query (30s refresh).
 * Route: /data/provider-health
 */
import { useMemo } from 'react';
import { motion } from 'motion/react';
import { useQuery } from '@tanstack/react-query';
import { apiGet } from '../core/api/client';
import LoadingSkeleton from '../components/LoadingSkeleton';
import ApiOfflineBanner from '../components/ApiOfflineBanner';
import EmptyState from '../components/EmptyState';
import './provider-health.css';

/**
 * STATUS_CONFIG — label and icon per provider status, and a TONE NAME rather than a colour.
 *
 * ⚠️ THE COLOURS WERE INLINE HEX AND ARE NOW CLASSES (2026-11-28). This table carried five
 * `color`/`bg` pairs as literals (`#22c55e`, `#f59e0b`, …) applied through an inline `style`, so the
 * page could not follow a theme pack and the same five colours were re-typed here rather than reused —
 * the owner's recurring complaint that each page invents its own treatment. The tone is now one of the
 * semantic tokens, resolved in `provider-health.css`:
 *   healthy → --color-profit · degraded → --color-warning · failed → --color-loss
 *   missing-credentials → --color-muted (neutral: a configuration state, not a fault)
 *   unknown → --color-neutral, rendered as "cannot judge", never as "fine".
 */
const STATUS_CONFIG = {
  healthy:               { label: 'Healthy',        tone: 'ok',      icon: '✅' },
  degraded:              { label: 'Degraded',       tone: 'warn',    icon: '⚠️' },
  failed:                { label: 'Failed',         tone: 'bad',     icon: '❌' },
  'missing-credentials': { label: 'No Credentials', tone: 'idle',    icon: '🔒' },
  unknown:               { label: 'Unknown',        tone: 'unknown', icon: '❓' },
};

import { timeAgo } from '../core/format-utils';
function ProviderCard({ provider, isActive }) {
  const cfg = STATUS_CONFIG[provider.status] || STATUS_CONFIG.unknown;
  const credOk = provider.credentialsConfigured;

  return (
    <motion.div
      className={`ph-card ${isActive ? 'ph-card--active' : ''}`}
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
    >
      <div className="ph-card-head">
        <div className="ph-card-name-row">
          <span className="ph-card-icon">{cfg.icon}</span>
          <h3 className="ph-card-name">{provider.displayName}</h3>
          {isActive && <span className="ph-active-badge">ACTIVE</span>}
        </div>
        <span className={`ph-status-badge ph-tone--${cfg.tone}`}>
          {cfg.label}
        </span>
      </div>

      <div className="ph-card-body">
        <div className="ph-card-row">
          <span className="ph-card-key">Adapter</span>
          <span className="ph-card-val">{provider.adapterType}</span>
        </div>
        <div className="ph-card-row">
          <span className="ph-card-key">Endpoint</span>
          <span className="ph-card-val ph-endpoint">{provider.endpoint || '—'}</span>
        </div>
        <div className="ph-card-row">
          <span className="ph-card-key">Provider ID</span>
          <span className="ph-card-val ph-mono">{provider.provider}</span>
        </div>
        <div className="ph-card-row">
          <span className="ph-card-key">Credentials</span>
          <span className={`ph-card-val ${credOk ? 'ph-cred-ok' : 'ph-cred-missing'}`}>
            {credOk ? '✓ Configured' : '✗ Missing'}
          </span>
        </div>
        <div className="ph-card-row">
          <span className="ph-card-key">Last Check</span>
          <span className="ph-card-val">{timeAgo(provider.checkedAt)}</span>
        </div>
        {provider.latencyMs != null && (
          <div className="ph-card-row">
            <span className="ph-card-key">Latency</span>
            <span className="ph-card-val">{provider.latencyMs}ms</span>
          </div>
        )}
      </div>

      {provider.message && (
        <div className="ph-card-msg">{provider.message}</div>
      )}
    </motion.div>
  );
}

export default function ProviderHealthPage() {
  const { data, isLoading, isError, isFetching, refetch } = useQuery({
    queryKey: ['provider-health-page'],
    queryFn: () => apiGet('/api/providers/health'),
    refetchInterval: 30_000,
    refetchOnWindowFocus: true,
  });

  const providers = useMemo(() => {
    if (Array.isArray(data?.providers)) return data.providers;
    if (Array.isArray(data)) return data;
    return [];
  }, [data]);

  const mode = data?.mode ?? null;
  const services = data?.services ?? {};
  const activeProvider = data?.activeProvider ?? null;

  const statusCounts = useMemo(() => {
    const counts = { total: providers.length };
    for (const p of providers) {
      const s = p.status || 'unknown';
      counts[s] = (counts[s] || 0) + 1;
    }
    return counts;
  }, [providers]);

  if (isLoading) return (
    <div className="ph-page">
      <header className="ph-header"><h1>Provider Health</h1></header>
      <LoadingSkeleton variant="card" count={7} />
    </div>
  );

  return (
    <div className="ph-page">
      <header className="ph-header">
        <div>
          <h1>Provider Health</h1>
          <p className="ph-subtitle">
            Real-time status of all configured data providers.
            {/*
              ⚠️ `mode` DEFAULTS TO THE STRING '...' WHEN THE API OMITS IT (fixed 2026-11-28). The page
              printed `Mode: ...`, which is three dots rendered as a VALUE — the "cannot judge" state
              dressed as a figure. It now says so in words.
            */}
            Mode: <strong>{mode ?? 'not reported'}</strong>
            {activeProvider && <> · Active: <strong>{activeProvider}</strong></>}
          </p>
        </div>
        <button className="ph-refresh-btn" onClick={() => refetch()} disabled={isFetching}>
          {isFetching ? '⟳ Refreshing…' : '↻ Refresh'}
        </button>
      </header>

      {isError && <ApiOfflineBanner />}

      {/* Status summary chips */}
      <div className="ph-summary-row">
        {Object.entries(STATUS_CONFIG).map(([key, cfg]) => {
          const count = statusCounts[key] || 0;
          if (count === 0) return null;
          return (
            <span key={key} className={`ph-summary-chip ph-tone--${cfg.tone}`}>
              {cfg.icon} {cfg.label}: {count}
            </span>
          );
        })}
        <span className="ph-summary-chip ph-summary-total">
          Total: {providers.length}
        </span>
      </div>

/* ── Services row ── */
      {/* ⚠️ "FALLBACK MODE IS NOT A FAULT" (2026-11-28). Measured live: `mode: 'fallback'`,
          `services: { database: true, queue: false, redis: false }` — and the page painted queue and
          redis as red DOWN chips, which reads as a broken system. It is the documented local-dev
          state (no Redis on this machine), and the instruction files say explicitly not to restart
          the API to "fix" it. A red chip with no explanation is how a normal state becomes an
          incident, so the mode now explains itself in words. */}
      {mode === 'fallback' && (
        <p className="ph-hint" role="note">
          Running in <strong>fallback</strong> mode: the queue and Redis are not in use, so the API
          works from the database directly. This is the expected local state, not a fault — providers
          below are still checked normally.
        </p>
      )}
      <div className="ph-services-row">
        {Object.entries(services).map(([name, ok]) => (
          <span key={name} className={`ph-service-chip ${ok ? 'ph-svc-up' : 'ph-svc-down'}`}>
            {name}: {ok ? 'UP' : 'DOWN'}
          </span>
        ))}
      </div>

      {/* Provider cards grid */}
      {providers.length === 0 ? (
        <EmptyState
          icon="🔌"
          title="No provider health data"
          description="Either no provider checks have run yet, or the API could not be read. This is not the same as every provider being healthy."
          actionLabel="Check again"
          actionOnClick={() => refetch()}
        />
      ) : (
        <div className="ph-grid">
          {providers.map((p) => (
            <ProviderCard
              key={p.provider}
              provider={p}
              isActive={p.provider === activeProvider || p.displayName === activeProvider}
            />
          ))}
        </div>
      )}
    </div>
  );
}
