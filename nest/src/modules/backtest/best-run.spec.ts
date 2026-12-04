/**
 * best-run.spec.ts — the guards on the BEST-RESULT record.
 *
 * The record exists so a tuning loop cannot "improve" its way below a result it already set. That
 * only works if the BASIS cannot be fooled, so the load-bearing cases here are:
 *
 *   · a run measuring MORE days with the same total must NOT replace the record (it improved nothing
 *     except its own denominator);
 *   · a zero-day run must be refused, not divided into `Infinity` — an infinite record can never be
 *     beaten, which would silently end the mechanism it is part of;
 *   · a record written under older execution semantics must be REPLACED rather than compared, since a
 *     delta between two different rule sets is arithmetic wearing a result's clothes;
 *   · a failed write must be reported, never thrown — the run produced real numbers and must not be
 *     failed by the bookkeeping beside it.
 */
import { BestRunService, bestProfileKey, perDayOf } from './best-run.service';
import { EXECUTION_SEMANTICS } from '../../common/trading/execution-semantics';

type Row = Record<string, any>;

/** A tiny in-memory `backtestBest` that behaves like the Prisma model for the calls used here. */
function fakePrisma(seed: Row[] = [], opts: { failWrite?: boolean; failRead?: boolean } = {}) {
  const rows: Row[] = seed.map((r) => ({ ...r }));
  const key = (w: Row) => `${w.scope}::${w.profileKey}`;
  const api = {
    findUnique: async ({ where }: any) => {
      if (opts.failRead) throw new Error('read exploded');
      const k = key(where.scope_profileKey);
      const row = rows.find((r) => key(r) === k);
      return row ? { ...row } : null;
    },
    findMany: async ({ where }: any) =>
      rows.filter((r) => r.scope === where.scope).map((r) => ({ ...r })),
    upsert: async ({ where, create, update }: any) => {
      if (opts.failWrite) throw new Error('write exploded');
      const k = key(where.scope_profileKey);
      const idx = rows.findIndex((r) => key(r) === k);
      if (idx === -1) {
        const row = { id: `id-${rows.length}`, attempts: 1, ...create };
        rows.push(row);
        return { ...row };
      }
      const merged = { ...rows[idx], ...update };
      if (update.attempts?.increment) merged.attempts = rows[idx].attempts + update.attempts.increment;
      rows[idx] = merged;
      return { ...merged };
    },
    update: async ({ where, data }: any) => {
      if (opts.failWrite) throw new Error('write exploded');
      const k = key(where.scope_profileKey);
      const idx = rows.findIndex((r) => key(r) === k);
      if (idx === -1) throw new Error('record not found');
      /**
       * ⚠️ MERGES EVERY FIELD, NOT ONLY THE ATTEMPT COUNTER (2026-12-03). It used to apply
       * `attempts.increment` and DISCARD the rest, so a test of any other `update` payload read as
       * "nothing was written" — a harness that silently swallowed what it was asked to carry.
       */
      const { attempts, ...rest } = data ?? {};
      rows[idx] = {
        ...rows[idx],
        ...rest,
        attempts: rows[idx].attempts + (attempts?.increment ?? 0),
      };
      return { ...rows[idx] };
    },
  };
  return { prisma: { backtestBest: api } as any, rows };
}

const candidate = (over: Partial<Parameters<BestRunService['consider']>[0]> = {}) => ({
  scope: 'movers-selection' as const,
  profileKey: bestProfileKey(['movers-v1-long', 'long', 'top1', '15:30']),
  label: 'Movers long · top 1 · 15:30',
  netPnl: 500,
  days: 5,
  trades: 20,
  wins: 9,
  winRate: 45,
  profitFactor: 1.2,
  config: [{ id: 'slPct', value: 5, applied: true }],
  runId: 'run-1',
  engineVersion: '0.172.1',
  ...over,
});

describe('perDayOf — the basis, and why it is not the raw total', () => {
  it('divides by the measured days', () => {
    expect(perDayOf(500, 5)).toBe(100);
    expect(perDayOf(-250, 5)).toBe(-50);
  });

  it('refuses zero days rather than returning Infinity', () => {
    expect(perDayOf(500, 0)).toBeNull();
    expect(perDayOf(500, -1)).toBeNull();
    expect(perDayOf(Number.NaN, 5)).toBeNull();
  });
});

describe('BestRunService.consider — a mark is not a record (#1345)', () => {
  it('refuses to record a run whose every trade ended with the data', async () => {
    const { prisma } = fakePrisma();
    const service = new BestRunService(prisma);

    const result = await service.consider(candidate({ markOnly: true }));

    // Nothing is written: the book stays empty, so the next real result is the first record.
    expect(result.best).toBeNull();
    expect(result.improved).toBe(false);
    expect(result.because).toContain('MARK');
    expect(result.because).toContain('cannot set a record');
  });

  it('does not overwrite a real record with a mark', async () => {
    const { prisma } = fakePrisma();
    const service = new BestRunService(prisma);
    await service.consider(candidate({ netPnl: 500, days: 5 })); // perDay 100, a real record

    const result = await service.consider(candidate({ netPnl: 9000, days: 1, markOnly: true }));

    expect(result.improved).toBe(false);
    expect(result.best?.perDay).toBe(100); // the real record survives a much larger mark
  });

  it('⚠️ CANARY — a stored record that is 100% paper is REPLACED, not compared', async () => {
    // Measured 2026-12-04: 2 of 8 movers records were entirely end-of-data marks (one 4,836.32,
    // the top one 18,253.22 with 102% unrealised). Left comparable, a legitimate result can never
    // appear because it cannot beat a mark and the mark is never closed.
    const { prisma } = fakePrisma([
      {
        scope: 'movers-selection',
        profileKey: bestProfileKey(['movers-v1-long', 'long', 'top1', '15:30']),
        label: 'paper',
        perDay: 4836.32,
        netPnl: 4836.32,
        unrealisedPnl: 4836.32,
        days: 1,
        trades: 63,
        wins: 20,
        winRate: 31.7,
        profitFactor: null,
        configJson: null,
        runId: 'paper-run',
        semanticsVersion: EXECUTION_SEMANTICS,
        achievedAt: new Date('2026-12-04T00:00:00Z'),
        attempts: 1,
      },
    ]);
    const service = new BestRunService(prisma);

    // A real result 100× SMALLER must still take the record, because the incumbent is a mark.
    const result = await service.consider(candidate({ netPnl: 50, days: 1 }));

    expect(result.improved).toBe(true);
    expect(result.best?.perDay).toBe(50);
    expect(result.previous?.perDay).toBe(4836.32); // it was there, and is reported as replaced
  });

  it('a NEGATIVE record is still compared — a loss-making total makes the paper ratio meaningless', async () => {
    const { prisma } = fakePrisma([
      {
        scope: 'movers-selection',
        profileKey: bestProfileKey(['movers-v1-long', 'long', 'top1', '15:30']),
        label: 'loss',
        perDay: -50,
        netPnl: -50,
        unrealisedPnl: 80, // unrealised > net, but net is negative: not a paper PROFIT
        days: 1,
        trades: 4,
        wins: 0,
        winRate: 0,
        profitFactor: null,
        configJson: null,
        runId: 'loss-run',
        semanticsVersion: EXECUTION_SEMANTICS,
        achievedAt: new Date('2026-12-04T00:00:00Z'),
        attempts: 1,
      },
    ]);
    const service = new BestRunService(prisma);

    // A smaller real result must NOT take the record from a -50 floor: it did not beat it.
    const result = await service.consider(candidate({ netPnl: -80, days: 1 }));
    expect(result.improved).toBe(false);
    expect(result.best?.perDay).toBe(-50);
  });
});

describe('BestRunService.consider', () => {
  it('records the first run without claiming an improvement', async () => {
    const { prisma } = fakePrisma();
    const service = new BestRunService(prisma);

    const result = await service.consider(candidate());

    expect(result.improved).toBe(false);
    expect(result.previous).toBeNull();
    expect(result.best?.perDay).toBe(100);
    expect(result.best?.netPnl).toBe(500);
    expect(result.because).toContain('first record');
  });

  it('replaces the record when net P/L per day is higher', async () => {
    const { prisma } = fakePrisma();
    const service = new BestRunService(prisma);
    await service.consider(candidate());

    const result = await service.consider(candidate({ netPnl: 900, days: 5, runId: 'run-2' }));

    expect(result.improved).toBe(true);
    expect(result.best?.perDay).toBe(180);
    expect(result.previous?.perDay).toBe(100);
  });

  /**
   * ⚠️ THE CANARY FOR THE WHOLE DESIGN. 500 over 5 days is 100/day; 600 over 10 days is 60/day. The
   * raw total went UP and the record must NOT move — if this ever fails, the record is comparing two
   * numbers on different bases and will drift toward whichever run measured the most days.
   */
  it('does NOT replace the record when a bigger total came from more days', async () => {
    const { prisma } = fakePrisma();
    const service = new BestRunService(prisma);
    await service.consider(candidate({ netPnl: 500, days: 5 }));

    const result = await service.consider(candidate({ netPnl: 600, days: 10 }));

    expect(result.improved).toBe(false);
    expect(result.best?.perDay).toBe(100);
    expect(result.best?.netPnl).toBe(500);
    expect(result.because).toContain('no improvement');
  });

  it('counts an attempt that did not beat the record, so "unchanged" is not "not run"', async () => {
    const { prisma, rows } = fakePrisma();
    const service = new BestRunService(prisma);
    await service.consider(candidate({ netPnl: 500, days: 5 })); // 100/day — the record
    await service.consider(candidate({ netPnl: 490, days: 5 })); // 98/day — worse
    await service.consider(candidate({ netPnl: 495, days: 5 })); // 99/day — worse

    expect(rows[0].attempts).toBe(3);
    expect(rows[0].perDay).toBe(100);
  });

  it('refuses a zero-day run instead of recording an unbeatable Infinity', async () => {
    const { prisma, rows } = fakePrisma();
    const service = new BestRunService(prisma);

    const result = await service.consider(candidate({ days: 0 }));

    expect(result.best).toBeNull();
    expect(result.improved).toBe(false);
    expect(rows).toHaveLength(0);
    expect(result.because).toContain('undefined');
  });

  it('replaces a record set under different execution semantics rather than comparing it', async () => {
    const { prisma } = fakePrisma([
      {
        scope: 'movers-selection',
        profileKey: bestProfileKey(['movers-v1-long', 'long', 'top1', '15:30']),
        label: 'old',
        perDay: 10_000,
        netPnl: 50_000,
        days: 5,
        trades: 20,
        wins: 9,
        winRate: 45,
        profitFactor: 1.1,
        configJson: null,
        runId: 'legacy',
        // A version that predates the current one: its number measured different rules.
        semanticsVersion: EXECUTION_SEMANTICS - 1,
        engineVersion: '0.100.0',
        achievedAt: new Date('2026-01-01T00:00:00Z'),
        attempts: 4,
      },
    ]);
    const service = new BestRunService(prisma);

    const result = await service.consider(candidate({ netPnl: 50, days: 5 }));

    expect(result.improved).toBe(true);
    expect(result.best?.perDay).toBe(10);
    expect(result.previous?.perDay).toBe(10_000);
  });

  it('reports a failed write instead of failing the run that produced the numbers', async () => {
    const { prisma } = fakePrisma([], { failWrite: true });
    const service = new BestRunService(prisma);

    const result = await service.consider(candidate());

    expect(result.improved).toBe(false);
    expect(result.because).toContain('could not be stored');
    expect(result.because).toContain('100.00 per day');
  });

  it('continues when the record cannot be READ, treating it as absent rather than as a best', async () => {
    const { prisma } = fakePrisma([], { failRead: true });
    const service = new BestRunService(prisma);

    const result = await service.consider(candidate());

    // The run continues and the record is written; `previous` is null because nothing was seen, which
    // is the honest report rather than a fabricated comparison against a record we could not read.
    expect(result.previous).toBeNull();
    expect(result.best?.perDay).toBe(100);
  });

  it('says the record could not be stored when neither the read nor the write lands', async () => {
    const { prisma } = fakePrisma([], { failRead: true, failWrite: true });
    const service = new BestRunService(prisma);

    const result = await service.consider(candidate());

    expect(result.best).toBeNull();
    expect(result.because).toContain('could not be stored');
  });
});

describe('bestProfileKey', () => {
  it('is stable for the same test and differs when a setting-bearing part differs', () => {
    const a = bestProfileKey(['p', 'long', 'top1', '15:30']);
    const b = bestProfileKey(['p', 'long', 'top1', '15:30']);
    const c = bestProfileKey(['p', 'short', 'top1', '15:30']);
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });

  it('treats a missing bot as its own case rather than as the empty string', () => {
    expect(bestProfileKey(['p', null])).not.toBe(bestProfileKey(['p', '']));
  });
});

/**
 * ── HOW MUCH OF A RECORD ACTUALLY HAPPENED (2026-12-03) ───────────────────────────────────────────
 *
 * Measured the day this was added: the best `movers-selection` record read **18,253.22 per day** and
 * **154 of its 186 trades were `EOD` for +18,684.35** — a REALISED **−431.13**. The panel printed that
 * total under *"not beaten"*, so the app was telling the operator their best work was something that
 * never closed. The record now carries the marked half beside the number it qualifies.
 */
describe('best-run — the record carries how much of itself never happened', () => {
  const service = (seed: Row[] = []) => {
    const { prisma, rows } = fakePrisma(seed);
    return { svc: new BestRunService(prisma), rows };
  };

  it('stores the marked half, and derives the share from it', async () => {
    const { svc, rows } = service();
    const r = await svc.consider(candidate({ netPnl: 18253.22, days: 1, unrealisedPnl: 18684.35 }));
    expect(rows[0].unrealisedPnl).toBe(18684.35);
    expect(r.best!.unrealisedPnl).toBe(18684.35);
    // 102.4% — above 100 means the realised half was NEGATIVE. Arithmetic, not a bug.
    expect(r.best!.unrealisedShare).toBeCloseTo(102.36, 1);
  });

  it('▶ CANARY — a caller that did not measure it stores NULL, never 0', async () => {
    // `0` is the lie that matters: it would claim every one of the 49 pre-existing records was fully
    // realised. `null` is a REPORTED "not recorded".
    const { svc, rows } = service();
    const r = await svc.consider(candidate({ unrealisedPnl: undefined }));
    expect(rows[0].unrealisedPnl ?? null).toBeNull();
    expect(r.best!.unrealisedPnl).toBeNull();
    expect(r.best!.unrealisedShare).toBeNull();
  });

  it('a zero total has no share — 0/0 must not render as a percentage', async () => {
    const { svc } = service();
    const r = await svc.consider(candidate({ netPnl: 0, unrealisedPnl: 0 }));
    expect(r.best!.unrealisedShare).toBeNull();
    // ...but the money is still reported: 0 marked is a real observation.
    expect(r.best!.unrealisedPnl).toBe(0);
  });

  it('▶ CANARY — an improved record takes the NEW run’s marked half, not the old one', async () => {
    // Leaving the old value on an update would attach one run's paper share to another run's total.
    const { svc } = service();
    await svc.consider(candidate({ netPnl: 100, days: 1, unrealisedPnl: 90 }));
    const r = await svc.consider(candidate({ netPnl: 500, days: 1, unrealisedPnl: 0 }));
    expect(r.improved).toBe(true);
    expect(r.best!.unrealisedPnl).toBe(0);
    expect(r.best!.unrealisedShare).toBe(0);
  });

  it('the record is still decided on per-day alone — a PARTLY paper record changes no verdict', async () => {
    // Register row 327: the paper share is disclosed BESIDE the basis and never in front of it, so a
    // record that is a result with some paper in it still stands. ⚠️ Only a record that is ENTIRELY
    // paper is not a record at all (#1345, the case below) — those are different claims.
    const { svc } = service();
    const first = await svc.consider(candidate({ netPnl: 1000, days: 1, unrealisedPnl: 400 }));
    expect(first.improved).toBe(false); // first record
    const worse = await svc.consider(candidate({ netPnl: 500, days: 1, unrealisedPnl: 0 }));
    expect(worse.improved).toBe(false); // a fully-realised but smaller result does NOT take the record
    expect(worse.best!.unrealisedPnl).toBe(400);
  });
});

describe('best-run — a record can complete a fact about ITSELF', () => {
  /**
   * ⚠️ THE IDENTITY IS THE RESULT, NOT THE `runId` — and my first version of this rule compared run
   * ids, which can never match on a re-run (a re-run is a NEW run). It was dead code that read as
   * protection, and the canary below would have passed against it because the fixture reused an id a
   * real re-run never would. Measured live on 2026-11-19: a re-run reproduced 2,631.96 across 22
   * trades exactly, and the record stayed `null`.
   */
  const seed = (over: Row = {}) => [{
    id: 'id-0', scope: 'movers-selection',
    profileKey: bestProfileKey(['movers-v1-long', 'long', 'top1', '15:30']),
    label: 'Movers long · top 1 · 15:30',
    perDay: 2631.9618, netPnl: 2631.9618, days: 1, trades: 22, wins: 21,
    winRate: 95.5, profitFactor: 2635.6, configJson: null,
    achievedAt: new Date('2026-11-23T21:43:19.108Z'), attempts: 11,
    runId: 'the-original-run', semanticsVersion: EXECUTION_SEMANTICS, engineVersion: '0.184.0',
    unrealisedPnl: null,
    ...over,
  }];
  const svc = (rows: Row[]) => {
    // `fakePrisma` COPIES its seed, so assertions must read the fake's OWN rows.
    const fake = fakePrisma(rows);
    return { svc: new BestRunService(fake.prisma), rows: fake.rows };
  };

  it('▶ CANARY — a re-run that REPRODUCES the record fills its missing qualification', async () => {
    const h = svc(seed());
    const r = await h.svc.consider(candidate({
      netPnl: 2631.9618, days: 1, trades: 22, wins: 21,
      // A REAL re-run: same result, brand-new id.
      runId: 'a-brand-new-run', unrealisedPnl: 2631.9618,
    }));
    expect(r.improved).toBe(false);                   // the verdict is untouched
    expect(r.best!.perDay).toBeCloseTo(2631.9618);    // ...and so is the number
    expect(h.rows[0].unrealisedPnl).toBe(2631.9618);  // the FACT is completed
    /**
     * ⚠️ AND THE RESPONSE MUST CARRY IT. Returning a row read BEFORE the write reported
     * `unrealisedPnl: null` on the very response that filled it — measured live, the column held
     * 2,631.96 while the API answered null, so the page said "not recorded" and the fix looked broken.
     */
    expect(r.best!.unrealisedPnl).toBe(2631.9618);
    expect(r.best!.unrealisedShare).toBeCloseTo(100, 6);
  });

  it('▶ CANARY — a DIFFERENT result never rewrites a record’s paper share', async () => {
    // Attaching one run's marked half to another run's total is the defect this rule exists to avoid.
    for (const over of [
      { netPnl: 100 },            // different money
      { trades: 18 },             // different population
      { wins: 5 },                // different outcome mix
    ]) {
      const h = svc(seed());
      const r = await h.svc.consider(candidate({
        netPnl: 2631.9618, days: 1, trades: 22, wins: 21, unrealisedPnl: 90, ...over,
      }));
      expect(r.improved).toBe(false);
      expect(h.rows[0].unrealisedPnl).toBeNull();
    }
  });

  it('a known value is never overwritten by a reproducing run', async () => {
    const h = svc(seed({ unrealisedPnl: 400 }));
    await h.svc.consider(candidate({
      netPnl: 2631.9618, days: 1, trades: 22, wins: 21, unrealisedPnl: 999,
    }));
    expect(h.rows[0].unrealisedPnl).toBe(400);
  });

  it('a caller that measured nothing leaves the record unknown', async () => {
    const h = svc(seed());
    await h.svc.consider(candidate({
      netPnl: 2631.9618, days: 1, trades: 22, wins: 21, unrealisedPnl: null,
    }));
    expect(h.rows[0].unrealisedPnl).toBeNull();
  });
});