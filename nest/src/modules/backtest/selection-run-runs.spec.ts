/**
 * selection-run-runs.spec.ts — the MISSING HOP between a stored movers test and its trades.
 *
 * `history()` returns a test's summary. `GET /api/backtest/results/:runId` returns a run's trades.
 * The link between them — `backtestrun.selectionId` — was reachable from no endpoint, so the only
 * way to answer "what happened to NXXT on 11 Nov" was to query `backtestrun` directly and discover
 * the column by reading the service source. Measured cost: seven throwaway Prisma scripts for data
 * two endpoints already returned.
 *
 * ⚠️ THE LOAD-BEARING CASE IS THE MIXED ONE. A movers test is a GROUP of per-symbol engine runs, so
 * one selection must not carry another selection's runs — otherwise a reader sees five symbols'
 * trades as one symbol's, which is the same class of error as reading a peak as a move.
 */
import { SelectionRunService } from './selection-run.service';

type Row = Record<string, any>;

function selectionRow(over: Row = {}): Row {
  return {
    id: 'sel-1',
    profileKey: 'pk-1',
    datasetName: 'movers-winners-2026-11-11',
    answerDate: new Date('2026-11-11T00:00:00.000Z'),
    side: 'winners',
    directionMode: 'long',
    protocolId: 'movers-v1-long',
    botId: 'bot-1',
    botName: 'Movers V1 Long Bot',
    topN: 1,
    cutoffUtc: '15:30',
    trades: 29,
    wins: 5,
    winRate: 17.24,
    netPnl: 229.49,
    engineTradesOutsideSelection: 34,
    semanticsVersion: 3,
    engineVersion: '0.184.0',
    createdAt: new Date('2026-12-03T15:50:16.329Z'),
    ...over,
  };
}

function runRow(over: Row = {}): Row {
  return {
    id: 'run-1',
    selectionId: 'sel-1',
    totalTrades: 29,
    symbol: { ticker: 'NXXT' },
    _count: { trades: 63 },
    ...over,
  };
}

function fakePrisma(selections: Row[], runs: Row[]) {
  const calls: Array<{ what: string; args: any }> = [];
  return {
    calls,
    backtestSelection: {
      findMany: async (args: any) => {
        calls.push({ what: 'selection.findMany', args });
        return selections.map((r) => ({ ...r }));
      },
    },
    backtestRun: {
      findMany: async (args: any) => {
        calls.push({ what: 'run.findMany', args });
        const ids: string[] = args?.where?.selectionId?.in ?? [];
        return runs.filter((r) => ids.includes(r.selectionId)).map((r) => ({ ...r }));
      },
    },
  };
}

function service(prisma: any) {
  return new SelectionRunService(prisma, {} as any, {} as any);
}

describe('selection history carries its per-symbol engine runs', () => {
  it('attaches each run to its OWN selection — the mixed case', async () => {
    const prisma = fakePrisma(
      [selectionRow({ id: 'sel-A', datasetName: 'movers-winners-2026-11-11' }), selectionRow({ id: 'sel-B', datasetName: 'movers-losers-2026-11-12' })],
      [
        runRow({ id: 'run-A1', selectionId: 'sel-A', symbol: { ticker: 'NXXT' }, _count: { trades: 63 } }),
        runRow({ id: 'run-B1', selectionId: 'sel-B', symbol: { ticker: 'DOMH' }, _count: { trades: 11 } }),
        runRow({ id: 'run-B2', selectionId: 'sel-B', symbol: { ticker: 'MVST' }, _count: { trades: 9 } }),
      ],
    );

    const out = await service(prisma).history({ datasetName: 'x' });
    const byId = new Map(out.selections.map((s: any) => [s.id, s]));

    expect((byId.get('sel-A') as any).runs).toEqual([{ runId: 'run-A1', symbol: 'NXXT', engineTrades: 63 }]);
    // ⚠️ B has TWO runs, one per candidate symbol. A single-run assumption would silently drop one.
    expect((byId.get('sel-B') as any).runs).toEqual([
      { runId: 'run-B1', symbol: 'DOMH', engineTrades: 11 },
      { runId: 'run-B2', symbol: 'MVST', engineTrades: 9 },
    ]);
  });

  it('reports an empty list for a selection whose runs did not persist — never omits the field', async () => {
    const prisma = fakePrisma([selectionRow()], []);
    const out = await service(prisma).history({ datasetName: 'x' });
    const sel: any = out.selections[0];
    expect(sel).toHaveProperty('runs');
    expect(sel.runs).toEqual([]);
    // the summary must survive alongside it: an empty `runs` is not "no trades were reported"
    expect(sel.totals).toEqual({ trades: 29, wins: 5, winRate: 17.24, netPnl: 229.49 });
  });

  it('ignores a run with a null selectionId rather than attaching it to the first selection', async () => {
    const prisma = fakePrisma([selectionRow({ id: 'sel-1' })], [runRow({ id: 'orphan', selectionId: null })]);
    const out = await service(prisma).history({ datasetName: 'x' });
    expect((out.selections[0] as any).runs).toEqual([]);
  });

  it('does not query runs at all when no selections came back', async () => {
    const prisma = fakePrisma([], []);
    const out = await service(prisma).history({ datasetName: 'x' });
    expect(out.selections).toEqual([]);
    // `in: []` is a pointless round trip, and on a driver that rejects an empty IN list it is a bug
    expect(prisma.calls.filter((c) => c.what === 'run.findMany')).toHaveLength(0);
  });

  it('keys the run lookup on the selection ids it actually returned', async () => {
    const prisma = fakePrisma([selectionRow({ id: 'sel-1' })], []);
    await service(prisma).history({ datasetName: 'x' });
    const runCall = prisma.calls.find((c) => c.what === 'run.findMany');
    expect(runCall?.args?.where).toEqual({ selectionId: { in: ['sel-1'] } });
  });
});
