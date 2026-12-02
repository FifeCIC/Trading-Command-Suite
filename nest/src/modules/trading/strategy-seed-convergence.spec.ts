/**
 * Seed convergence — the guard for #833.
 *
 * ⚠️ THE DEFECT THIS LOCKS OUT. `seedDefaults()` was CREATE-ONLY: any bot that already existed
 * was `continue`d past. So the seeder could initialise a database and never repair one, and:
 *
 *   • a seed edit had no effect on a live bot (correcting four sizes and five modes needed
 *     13 hand-made PATCH calls);
 *   • a deliberately wrong value SURVIVED a re-seed — reproduced live with
 *     `Gold Swing 1H baseSize = 0.99` returning `{"created":0,"skipped":27}`;
 *   • 8 FX session bots exist only in the database and had no re-seed path at all.
 *
 * The seed file is the durable artefact; the database is not. So "the row exists" must write, not
 * skip — which is what these tests assert. Reverting to create-only fails them.
 *
 * The `active` tests are the other half. ⚠️ They encode a ONE-DIRECTIONAL rule, and the direction
 * is the whole point: a seed that DECLARES `active: false` is obeyed (a safety statement — worst
 * case a bot you wanted on stays off, which is visible), but a seed that declares `active: true`
 * is NOT written on UPDATE (worst case is a bot an operator switched OFF silently coming back on
 * and placing orders — invisible, and it moves money). A seed that omits `active` must not
 * resurrect a bot an operator switched off.
 *
 * ⚠️ Narrowed to one direction on 2026-10-14. It was previously symmetric, and that was measurably
 * harmful: with all 38 bots disabled, `POST /seed?dryRun=true` reported **13 bots** a re-seed would
 * silently re-enable — every forex session bot, i.e. the ones whose seed entry carries an explicit
 * `active: true`. The current seed declares `active: true` on those 13; nothing else does.
 * CREATE is untouched, so a fresh install still reproduces the intended starting state.
 */
import { TradingStrategyService } from './trading-strategy.service';

const SEEDED = {
  name: 'Gold Swing 1H',
  symbol: 'XAUUSD',
  protocolId: 'xau-speed-1h-long',
  brokerId: 'mt5',
  mode: 'semi-auto',
  timeframe: '1h',
  baseSize: 0.02,
  slPct: 1.5,
  tpPct: 3.0,
  minComposite: 9,
  // ⚠️ Deliberately `null` in THIS FIXTURE even though the typed seed forbids it since #982 — the
  // fixture exercises the serialiser's defensive null branch ("explicit null clears"), which the
  // update DTO can still reach. Real seed entries must declare `'all-hours'` or tags; that is gated
  // by `strategy-seed-session-declared.spec.ts`.
  sessionWindow: null,
  maxHoldHours: 72,
};

function harness(opts?: {
  existing?: Record<string, unknown> | null;
  subscription?: Record<string, unknown> | null;
}) {
  const calls = {
    update: [] as any[],
    create: [] as any[],
    subCreate: [] as any[],
    subUpdate: [] as any[],
  };

  const prisma: any = {
    isAvailable: true,
    tradingStrategy: {
      findFirst: jest.fn(async () => opts?.existing ?? null),
      update: jest.fn(async (a: any) => {
        calls.update.push(a);
        return a;
      }),
      create: jest.fn(async (a: any) => {
        calls.create.push(a);
        return { id: 'new-bot-id', ...a.data };
      }),
    },
    scoringStrategy: {
      findFirst: jest.fn(async () => ({ id: 'scoring-1' })),
      create: jest.fn(async (a: any) => ({ id: 'scoring-new', ...a.data })),
    },
    strategyProtocol: {
      findFirst: jest.fn(async () => opts?.subscription ?? null),
      create: jest.fn(async (a: any) => {
        calls.subCreate.push(a);
        return { id: 'sub-1', ...a.data };
      }),
      update: jest.fn(async (a: any) => {
        calls.subUpdate.push(a);
        return a;
      }),
    },
  };

  // Instantiate the prototype directly: this exercises the real method body without standing up
  // the whole Nest DI graph, which would test the wiring rather than the behaviour.
  const svc: any = Object.create(TradingStrategyService.prototype);
  svc.prisma = prisma;
  svc.logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };

  return { svc, calls, prisma };
}

/** A stored row that ALREADY matches the seed in every declared field. */
const MATCHING_ROW = {
  id: 'bot-1',
  name: SEEDED.name,
  // ⚠️ `slug` is converged since the bot-naming standard added the column, so a row that "already
  // matches" must carry it. The seeder DERIVES it (`botSlug(s.name)`), it is not declared in the
  // seed entry — without this the seeder writes a slug-only update and the convergence tests read
  // a false drift.
  slug: 'gold-swing-1h-bot',
  symbol: SEEDED.symbol,
  protocolId: SEEDED.protocolId,
  brokerId: SEEDED.brokerId,
  mode: SEEDED.mode,
  timeframe: SEEDED.timeframe,
  baseSize: 0.02,
  slPct: 1.5,
  tpPct: 3.0,
  minComposite: 9,
  sessionWindow: null,
  requireDirection: null,
  maxHoldHours: 72,
  active: true,
};

describe('seedDefaults — CONVERGENCE (#833)', () => {
  it('UPDATES an existing bot whose size drifted, instead of skipping it', async () => {
    const { svc, calls } = harness({
      existing: { ...MATCHING_ROW, baseSize: 0.05 }, // the real drift found on 2026-09-22
      subscription: { id: 'sub-1', role: 'long' },
    });

    const r = await svc.seedDefaults([SEEDED]);

    expect(calls.update).toHaveLength(1);
    expect(calls.update[0].data.baseSize).toBe(0.02);
    expect(r.updated).toBe(1);
    expect(r.created).toBe(0);
    expect(r.changes[0].fields).toContain('baseSize');
  });

  it('writes NOTHING when the row already matches, and reports it as unchanged', async () => {
    const { svc, calls } = harness({
      existing: MATCHING_ROW,
      subscription: { id: 'sub-1', role: 'long' },
    });

    const r = await svc.seedDefaults([SEEDED]);

    expect(calls.update).toHaveLength(0);
    expect(r.unchanged).toBe(1);
    expect(r.updated).toBe(0);
  });

  // ⚠️ MEASURED 2026-11-03 — `POST /seed?dryRun=true` CREATED three bots. Every write on the
  // UPDATE branch was guarded but the CREATE branch was not, so the one path a dry run exists to
  // preview was the one path it actually performed. It was triggered by something ordinary:
  // the seeder matches bots by NAME, so RENAMING a seeded bot makes it look absent, and the "dry
  // run" then inserted a duplicate of each — 58 bots where 55 were expected, with the originals
  // alive alongside their renames. A diagnostic that reports a change and causes it is worse than
  // no diagnostic. These two cases lock both halves.
  it('a DRY RUN creates NO bot and NO subscription — it only reports the would-be create', async () => {
    const { svc, calls } = harness({ existing: null });

    const r = await svc.seedDefaults([SEEDED], { dryRun: true });

    expect(calls.create).toHaveLength(0);
    expect(calls.subCreate).toHaveLength(0);
    expect(calls.update).toHaveLength(0);
    expect(r.created).toBe(1);
    expect(r.dryRun).toBe(true);
  });

  it('the SAME input WITHOUT dry run does create, so the guard is not just skipping silently', async () => {
    const { svc, calls } = harness({ existing: null });

    const r = await svc.seedDefaults([SEEDED]);

    expect(calls.create).toHaveLength(1);
    expect(calls.subCreate).toHaveLength(1);
    expect(r.created).toBe(1);
  });

  it('does not flap on a numeric string vs a number (would rewrite every run)', async () => {
    const { svc, calls } = harness({
      existing: { ...MATCHING_ROW, baseSize: '0.02' },
      subscription: { id: 'sub-1', role: 'long' },
    });

    await svc.seedDefaults([SEEDED]);

    expect(calls.update).toHaveLength(0);
  });

  /**
   * ⚠️ THE DEFECT THIS PINS, MEASURED 2026-11-03. The `simTsl` observer slot was added to the
   * `create` data block but NOT to the convergence `desired` object. Breaking the stored values and
   * re-seeding reported `unchanged: 3` and left `simTslEnabled = 0` — a seeder that can INSERT a slot
   * but can never REPAIR one. That is database-seed-discipline §3 exactly, and it would have made the
   * whole arming vanish the first time anyone re-seeded.
   */
  it('CONVERGES a declared observer slot — a seed field in `create` but not here can never repair', async () => {
    const withObserver = { ...SEEDED, simTsl: { enabled: true, activationPct: 1, distancePct: 0.5 } };
    const { svc, calls } = harness({
      // The stored row has the observer OFF — the drift a re-seed must be able to fix.
      existing: { ...MATCHING_ROW, simTslEnabled: false, simTslActivationPct: null, simTslDistancePct: null },
      subscription: { id: 'sub-1', role: 'long' },
    });

    const r = await svc.seedDefaults([withObserver as any]);

    expect(calls.update).toHaveLength(1);
    expect(calls.update[0].data.simTslEnabled).toBe(true);
    expect(calls.update[0].data.simTslActivationPct).toBe(1);
    expect(calls.update[0].data.simTslDistancePct).toBe(0.5);
    expect(r.changes[0].fields).toEqual(
      expect.arrayContaining(['simTslEnabled', 'simTslActivationPct', 'simTslDistancePct']),
    );
  });

  it('▶ CANARY — a seed run NEVER touches `simTslAction`, because that value decides whether a real stop moves', async () => {
    /**
     * ── THE GUARD ROW 326 PROMISES (2026-12-02, #936 completed) ─────────────────────────────────
     * `simTslAction` is written on CREATE only. Every neighbouring `simTsl*` field converges, and it
     * would be the obvious, consistent thing to add this one beside them — which is exactly why the
     * omission needs a test rather than a comment.
     *
     * The operator's choice must survive a reinstall: `tighten` is a decision about a real broker
     * stop, and #833 already measured what a convergent stale seed does (five bots reverted, four
     * time-stops nulled) on settings whose worst case was smaller than this one.
     */
    const withAction = { ...SEEDED, simTsl: { enabled: true, activationPct: 1, distancePct: 0.5, action: 'tighten' as const } };
    const { svc, calls } = harness({
      // Stored row carries the operator's choice; the seed must not overrule it either way.
      existing: { ...MATCHING_ROW, simTslEnabled: true, simTslActivationPct: 1, simTslDistancePct: 0.5, simTslAction: 'record' },
      subscription: { id: 'sub-1', role: 'long' },
    });

    const r = await svc.seedDefaults([withAction as any]);

    const wrote = calls.update.flatMap((c: any) => Object.keys(c.data));
    expect(wrote).not.toContain('simTslAction');
    expect(r.changes.flatMap((c: any) => c.fields)).not.toContain('simTslAction');
  });

  it('writes NOTHING for a bot whose seed declares no observer — absence is "no opinion"', async () => {    const { svc, calls } = harness({
      existing: { ...MATCHING_ROW, simTslEnabled: true, simTslActivationPct: 9, simTslDistancePct: 9 },
      subscription: { id: 'sub-1', role: 'long' },
    });

    await svc.seedDefaults([SEEDED]); // SEEDED has no `simTsl`

    // A slot the seed does not mention must be left ALONE, not cleared — the #833 rule.
    expect(calls.update).toHaveLength(0);
  });
});

describe('seedDefaults — `active` converges ONE WAY ONLY: false yes, true no', () => {
  it('does NOT re-enable a bot the operator switched off (seed omits active)', async () => {
    const { svc, calls } = harness({
      existing: { ...MATCHING_ROW, active: false },
      subscription: { id: 'sub-1', role: 'long' },
    });

    await svc.seedDefaults([SEEDED]); // SEEDED declares no `active`

    // Either no write at all, or a write that deliberately omits `active`.
    for (const u of calls.update) expect(u.data).not.toHaveProperty('active');
    expect(calls.update.every((u: any) => !('active' in u.data))).toBe(true);
  });

  it('⚠️ does NOT re-enable a bot when the seed says active:true — the 2026-10-14 trap', async () => {
    const { svc, calls } = harness({
      // `baseSize` drifted so an UPDATE genuinely happens — otherwise the assertion below would
      // pass because nothing was written at all, which is a different reason.
      existing: { ...MATCHING_ROW, active: false, baseSize: 0.05 }, // operator switched it OFF
      subscription: { id: 'sub-1', role: 'long' },
    });

    await svc.seedDefaults([{ ...SEEDED, active: true }]); // seed says it should be ON

    expect(calls.update).toHaveLength(1);
    // The operator's choice WINS. A re-seed must not restart a bot somebody stopped.
    expect(calls.update[0].data).not.toHaveProperty('active');
    // …and the REAL config must still have converged, or this guard passes for the wrong reason.
    expect(calls.update[0].data.baseSize).toBe(0.02);
  });

  it('DOES apply a declared active:false (the A/B control bot case)', async () => {
    const { svc, calls } = harness({
      existing: { ...MATCHING_ROW, active: true },
      subscription: { id: 'sub-1', role: 'long' },
    });

    await svc.seedDefaults([{ ...SEEDED, active: false }]);

    expect(calls.update).toHaveLength(1);
    expect(calls.update[0].data.active).toBe(false);
  });

  it('CREATE still honours a declared active:true (a fresh install must be faithful)', async () => {
    const { svc, calls } = harness({
      existing: null, // no such row → the create branch
      subscription: null,
    });

    await svc.seedDefaults([{ ...SEEDED, active: true }]);

    expect(calls.create).toHaveLength(1);
    expect(calls.create[0].data.active).toBe(true);
  });
});

describe('seedDefaults — queue routing is repaired, not left dead', () => {
  it('creates the MISSING `strategy_protocol` row (a bot without one can never trade)', async () => {
    const { svc, calls } = harness({
      existing: MATCHING_ROW,
      subscription: null, // lost its subscription — invisible in the bot queue, never trades
    });

    const r = await svc.seedDefaults([SEEDED]);

    expect(calls.subCreate).toHaveLength(1);
    expect(calls.subCreate[0].data.protocolId).toBe(SEEDED.protocolId);
    expect(r.subscriptionsRepaired).toBe(1);
  });

  it('corrects a subscription whose role is wrong', async () => {
    const { svc, calls } = harness({
      existing: MATCHING_ROW,
      subscription: { id: 'sub-1', role: 'long' },
    });

    const r = await svc.seedDefaults([{ ...SEEDED, requireDirection: 'SELL' }]);

    expect(calls.subUpdate).toHaveLength(1);
    expect(r.rolesCorrected).toBe(1);
  });

  it('leaves a correct subscription and role alone', async () => {
    const { svc, calls } = harness({
      existing: MATCHING_ROW,
      subscription: { id: 'sub-1', role: 'long' },
    });

    const r = await svc.seedDefaults([SEEDED]);

    expect(calls.subCreate).toHaveLength(0);
    expect(calls.subUpdate).toHaveLength(0);
    expect(r.subscriptionsRepaired).toBe(0);
    expect(r.rolesCorrected).toBe(0);
  });
});

describe('seedDefaults — an ABSENT optional field means "no opinion", never "set to null"', () => {
  /**
   * 🛑 THIS IS THE 2026-09-23 REGRESSION, TESTED.
   *
   * The first version of the convergence fix wrote `maxHoldHours: (s.maxHoldHours ?? null)` for
   * every bot. The seeder declares it for the FX session bots but OMITS it for the gold bots — so
   * the first live re-seed wrote `null` over four gold time-stops (72h/120h/4h/24h) and Tokyo
   * USDJPY's (12h), silently removing the slot-releasing control #773 exists to provide. The same
   * run flipped five bots `auto` → `semi-auto`, which stops them dispatching entirely.
   *
   * Neither was caught by a test at the time — they were caught by re-reading the rows. These
   * tests exist so the next person cannot repeat it.
   */
  const withoutMaxHold = { ...SEEDED, maxHoldHours: undefined };

  it('does NOT clear maxHoldHours when the seed entry omits it', async () => {
    const { svc, calls } = harness({
      existing: { ...MATCHING_ROW, maxHoldHours: 72 },
      subscription: { id: 'sub-1', role: 'long' },
    });

    await svc.seedDefaults([withoutMaxHold]);

    for (const u of calls.update) expect(u.data).not.toHaveProperty('maxHoldHours');
    expect(calls.update.every((u: any) => !('maxHoldHours' in u.data))).toBe(true);
  });

  it('DOES converge maxHoldHours when the seed declares it (the FX session bots)', async () => {
    const { svc, calls } = harness({
      existing: { ...MATCHING_ROW, maxHoldHours: null }, // drifted to null on the live run
      subscription: { id: 'sub-1', role: 'long' },
    });

    const r = await svc.seedDefaults([{ ...SEEDED, maxHoldHours: 12 }]);

    expect(calls.update).toHaveLength(1);
    expect(calls.update[0].data.maxHoldHours).toBe(12);
    expect(r.changes[0].fields).toContain('maxHoldHours');
  });

  it('does NOT clear sessionWindow when the seed entry omits it', async () => {
    const { svc, calls } = harness({
      existing: { ...MATCHING_ROW, sessionWindow: '["london"]' },
      subscription: { id: 'sub-1', role: 'long' },
    });

    const noWindow: any = { ...SEEDED };
    delete noWindow.sessionWindow;

    await svc.seedDefaults([noWindow]);

    expect(calls.update.every((u: any) => !('sessionWindow' in u.data))).toBe(true);
  });

  it('DOES clear sessionWindow when the seed declares null explicitly', async () => {
    const { svc, calls } = harness({
      existing: { ...MATCHING_ROW, sessionWindow: '["london"]' },
      subscription: { id: 'sub-1', role: 'long' },
    });

    await svc.seedDefaults([{ ...SEEDED, sessionWindow: null }]);

    expect(calls.update).toHaveLength(1);
    expect(calls.update[0].data.sessionWindow).toBeNull();
  });
});

describe('seedDefaults — an unavailable database is not a successful seed', () => {
  it('reports the rows as FAILED, never as unchanged or skipped', async () => {
    const { svc, prisma } = harness();
    prisma.isAvailable = false;

    const r = await svc.seedDefaults([SEEDED]);

    expect(r.failed).toBe(1);
    expect(r.unchanged).toBe(0);
    expect(r.created).toBe(0);
    expect(r.updated).toBe(0);
  });
});

/**
 * #1258 — `magic` must survive the CREATE path, not only the converge path.
 *
 * ⚠️ MEASURED 2026-11-13, by round-tripping a real bot through the seeder: delete `QQQ Day Bot`
 * (magic 234161), `POST /strategies/seed`, and it came back with **`magic: null`**. The CONVERGE
 * path writes `magic`; CREATE never did — while `SeedTradingStrategy.magic`'s own docblock claims
 * the opposite (*"SEEDED, not allocated, so a reinstall restores the SAME number and a position
 * opened long ago still attributes to the bot that opened it"*). A fresh install therefore produced
 * a fleet with no attribution at all, which is the exact state #1018 exists to eliminate.
 */
describe('seedDefaults — `magic` reaches CREATE, not just convergence (#1258)', () => {
  it('a NEW bot is created with the seed\'s magic', async () => {
    const { svc, calls } = harness();
    await svc.seedDefaults([{ ...SEEDED, magic: 234161 } as any]);
    expect(calls.create).toHaveLength(1);
    expect(calls.create[0].data.magic).toBe(234161);
  });

  it('an entry with NO magic omits the field rather than writing null over an allocated one', async () => {
    const { svc, calls } = harness();
    await svc.seedDefaults([{ ...SEEDED } as any]);
    expect(calls.create).toHaveLength(1);
    // Omitted, not `null`: `create()` on the API path allocates the next free magic, and a seed
    // that wrote `null` would overwrite nothing useful while making the column look chosen.
    expect('magic' in calls.create[0].data).toBe(false);
  });

  it('a re-seed CONVERGES magic onto a row that lost it — the repair half', async () => {
    // The measured case: the round-trip restored `QQQ Day Bot` with `magic: null`, and only the
    // converge path could put it back.
    const { svc, calls } = harness({ existing: { ...MATCHING_ROW, magic: null } });
    await svc.seedDefaults([{ ...SEEDED, magic: 234161 } as any]);
    expect(calls.update).toHaveLength(1);
    expect(calls.update[0].data.magic).toBe(234161);
  });
});
