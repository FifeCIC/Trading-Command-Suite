/**
 * measure-min-move-floor.cjs — does demanding a bigger move before entering help?
 *
 * #1366 Entry 4 measured that a symbol already up ≥20% at the cutoff had +36.2% of the day still ahead
 * and none had peaked, while one up 5–10% had +5.2% and only 16.7% added another 10%. This is the A/B.
 *
 * ⚠️ PORTFOLIO ADMISSION for every arm, so the population is one the bot could actually trade — the
 * error #1364 made was screening the engine's trades. ⚠️ REALISED P&L only: an EOD mark is not a result
 * (#1345), and a floor changes which trades exist, so a total that mixes marks would move for reasons
 * that have nothing to do with the entry.
 *
 * ⚠️ A floor makes a day UNTRADED. That is a result, not a gap: a strategy that declines to enter is
 * different from one that could not run, and the two are counted separately here.
 */
const API = 'http://localhost:3201';
const CAP = 5;
const PROTOCOL = { winners: 'movers-v1-long', losers: 'movers-v1-short' };
const FLOORS = [null, 10, 15, 20, 30];

const post = async (body) => {
  const res = await fetch(`${API}/api/backtest/selection-run`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const j = await res.json();
  if (!res.ok) throw new Error(`${res.status} ${JSON.stringify(j).slice(0, 140)}`);
  return j;
};

async function storedFor(datasetName, selectionId) {
  const res = await fetch(`${API}/api/backtest/selection-history?datasetName=${encodeURIComponent(datasetName)}&limit=20`);
  const j = await res.json();
  const row = (j.selections ?? []).find((s) => s.id === selectionId);
  return row?.stored ?? null;
}

const money = (n) => (n >= 0 ? '+' : '−') + Math.abs(n).toFixed(2);
const pad = (s, n) => String(s).padEnd(n);

(async () => {
  const datasets = (await fetch(`${API}/api/backtest/movers-datasets`).then((r) => r.json())).datasets ?? [];
  const arms = {};
  for (const f of FLOORS) arms[String(f)] = { realised: 0, marked: 0, trades: 0, traded: 0, declined: 0, droppedSymbols: 0 };

  console.log(`[floor] ${datasets.length} day(s) · floors ${FLOORS.map((f) => (f === null ? 'none' : `${f}%`)).join(' / ')}\n`);
  for (const d of datasets) {
    const protocolId = PROTOCOL[d.side];
    if (!protocolId) continue;
    const base = { datasetName: d.name, protocolId, topN: 3, cutoffUtc: '15:30', admission: 'portfolio', maxConcurrent: CAP };
    const cells = [];
    for (const f of FLOORS) {
      const key = String(f);
      try {
        const r = await post({ ...base, ...(f === null ? {} : { minMovePct: f }) });
        // A floor that clears nothing produces no trades, so there is no `stored` block to read.
        // That is a DECLINED day — a result — not a failure, and it is counted as one.
        const cleared = r.moveFloor ? r.moveFloor.cleared : null;
        const st = cleared === 0 ? null : await storedFor(d.name, r.selectionRun?.id);
        const realised = st?.admittedRealisedPnl ?? 0;
        const marked = st?.admittedMarkedPnl ?? 0;
        const trades = st?.admittedTrades ?? 0;
        arms[key].realised += realised;
        arms[key].marked += marked;
        arms[key].trades += trades;
        if (trades > 0) arms[key].traded += 1; else arms[key].declined += 1;
        arms[key].droppedSymbols += r.moveFloor?.dropped?.length ?? 0;
        cells.push(`${f === null ? 'base' : `${f}%`}:${trades ? `${money(realised)}/${trades}t` : 'DECLINED'}`);
      } catch (err) {
        cells.push(`${f === null ? 'base' : `${f}%`}:ERR(${String(err.message).slice(0, 18)})`);
      }
    }
    console.log(`  ${pad(d.name.replace('movers-', ''), 22)} ${cells.join('  ')}`);
  }

  console.log('\n=== REALISED P&L by floor (portfolio admission) ===');
  console.log('floor  realised        marked        trades  days traded  days declined  symbols dropped');
  for (const f of FLOORS) {
    const x = arms[String(f)];
    console.log(
      `${pad(f === null ? 'none' : `${f}%`, 6)} ${pad(money(x.realised), 15)} ${pad(money(x.marked), 13)} ${pad(x.trades, 7)} ${pad(x.traded, 13)} ${pad(x.declined, 14)} ${x.droppedSymbols}`,
    );
  }
  const baseR = arms['null'].realised;
  console.log('\n=== vs no floor ===');
  for (const f of FLOORS) {
    if (f === null) continue;
    const x = arms[String(f)];
    const delta = x.realised - baseR;
    const pct = baseR ? ((delta / Math.abs(baseR)) * 100).toFixed(1) : '—';
    const perTrade = x.trades ? (x.realised / x.trades).toFixed(2) : '—';
    console.log(`  ${pad(`${f}%`, 5)} ${pad(money(delta), 13)} (${pct}%)  · per trade ${perTrade}`);
  }
  console.log('\n  ⚠️ Declining a day is a decision, not a miss — but only the traded days earn anything.');
})().catch((e) => {
  console.error('[floor] FAILED', e);
  process.exit(1);
});
