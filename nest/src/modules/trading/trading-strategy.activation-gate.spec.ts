import { HttpException } from '@nestjs/common';
import { TradingStrategyService } from './trading-strategy.service';

/**
 * TradingStrategyService — the activation ceiling gate (#905).
 *
 * ⚠️ WHY THIS EXISTS. Two ACTIVE bots (`Gold Swing 1H`, `Gold Day-Trade M15`) carried bars of
 * 9% and 10% while their protocols' all-time measured ceilings were 7.69% and 8.24% — they
 * could never fire, and nothing refused or surfaced it for as long as they existed. The fix
 * has two halves, and this spec pins the REFUSAL half:
 *
 *   1. The health audit (`auditMeasuredCeilings`) compared RAW composite against a PERCENT bar
 *      and was silently blind (fixed in protocol-health.service.ts — same commit).
 *   2. Activation now refuses a bot whose protocol's measured ceiling is below its bar, using
 *      the SAME measurement the audit uses.
 *
 * FAIL-OPEN is a first-class part of the contract: no history, unknown protocol, or a
 * measurement failure must ALLOW the activation. The defect fixed here is a false GREEN; the
 * fix must not become a false RED that blocks new protocols from being tried.
 *
 * Harness note: only `prisma`, `protocolHealth` and `abPair` are touched by these paths, so the
 * prototype is borrowed and those are stubbed (same pattern as the venue-standby spec).
 *
 * ⚠️ `abPair` added 2026-09-23 (#963). `update()` now asks whether the bot is inside a RUNNING A/B
 * comparison before it touches anything — invariant 6 of SETTLED-DECISIONS #25. `findFirst`
 * returning null means "no running comparison", which is the world these tests describe, so their
 * intent is unchanged. The stub is REQUIRED: without it every one of these tests failed with
 * `Cannot read properties of undefined (reading 'findFirst')`, which is how the dependency was
 * found at all — `update()` now genuinely needs the comparison table to answer.
 */
describe('TradingStrategyService — activation ceiling gate (#905)', () => {
  const doomedCeiling = { slug: 'xau-speed-1h-long', ceilingPct: 7.69, ceilingRaw: 70, capacity: 910, samples: 457 };

  function makeService(opts: { strategy?: any; ceiling?: any }) {
    const svc = Object.create(TradingStrategyService.prototype) as TradingStrategyService;
    const update = jest.fn(async ({ where, data }: any) => ({ id: where.id, ...data }));
    (svc as any).prisma = {
      tradingStrategy: {
        findUnique: jest.fn(async () => opts.strategy ?? null),
        update,
      },
      // No running A/B comparison — see the harness note above (#963).
      abPair: { findFirst: jest.fn(async () => null), findUnique: jest.fn(async () => null) },
    };
    (svc as any).protocolHealth = {
      measureProtocolCeiling: jest.fn(async () => opts.ceiling ?? null),
    };
    // #1193 — the active-bot cap gate is a SEPARATE guard that also runs on an activation. It is
    // stubbed as ENFORCED-BUT-UNCAPPED (`botCap: null`) so these tests keep describing #905's
    // ceiling refusal and nothing else. The cap has its own spec
    // (`trading-strategy.bot-cap-gate.spec.ts`); without this stub every test here failed with
    // `Cannot read properties of undefined (reading 'isEnforcementEnabled')`, which is how the new
    // dependency was found.
    (svc as any).progression = {
      isEnforcementEnabled: jest.fn(async () => ({ enabled: true, source: 'default' })),
      getView: jest.fn(async () => ({
        status: 'ok',
        activeBots: 0,
        botCap: null,
        level: { level: 5 },
        xp: 1000,
        nextLevel: null,
        levels: [],
      })),
    };
    return { svc, update };
  }

  const doomedBot = {
    id: 'bot-1',
    name: 'Gold Swing 1H',
    active: false,
    protocolId: 'xau-speed-1h-long',
    minComposite: 9,
  };

  it('REFUSES to activate a bot whose protocol can never reach its bar', async () => {
    const { svc, update } = makeService({ strategy: doomedBot, ceiling: doomedCeiling });
    // ⚠️ ASSERT THE CODE AND THE DATA, NOT THE SENTENCE. The refusal is now a coded notice
    // (TCS-TRADE-024) whose wording lives in the client registry; matching the prose here would
    // re-break on any rewording, and a bare 400 lost the explanation entirely on the UI.
    const err: any = await svc.toggle('bot-1').catch((e) => e);
    // A coded notice, not a bare BadRequestException: an HttpException whose status comes from the
    // server catalogue (400) and whose identity is the code. Both are asserted, because the status
    // is what the client's transport layer reports and the code is what it renders.
    expect(err).toBeInstanceOf(HttpException);
    expect(err.getStatus()).toBe(400);
    expect(err.code).toBe('TCS-TRADE-024');
    expect(err.params).toMatchObject({
      name: 'Gold Swing 1H',
      protocol: 'xau-speed-1h-long',
      ceiling: '7.7',
      bar: 9,
      samples: 457,
    });
    // The refusal must NOT persist the activation.
    expect(update).not.toHaveBeenCalled();
  });

  it('ALLOWS activation when the ceiling clears the bar (restore direction)', async () => {
    const healthy = { slug: 'forex-session-v1-long', ceilingPct: 27.3, ceilingRaw: 198, capacity: 725, samples: 1500 };
    const { svc, update } = makeService({ strategy: doomedBot, ceiling: healthy });
    await svc.toggle('bot-1');
    expect(update).toHaveBeenCalledWith({ where: { id: 'bot-1' }, data: { active: true } });
  });

  it('NEVER checks the ceiling when DEACTIVATING — that direction must always be allowed', async () => {
    const { svc } = makeService({ strategy: { ...doomedBot, active: true }, ceiling: doomedCeiling });
    await svc.toggle('bot-1');
    expect((svc as any).protocolHealth.measureProtocolCeiling).not.toHaveBeenCalled();
  });

  it('FAILS OPEN with thin history — cannot judge is not a refusal', async () => {
    const thin = { slug: 'new-proto', ceilingPct: 2, ceilingRaw: 9, capacity: 450, samples: 5 };
    const { svc, update } = makeService({ strategy: doomedBot, ceiling: thin });
    await svc.toggle('bot-1');
    expect(update).toHaveBeenCalled();
  });

  it('FAILS OPEN when the measurement is unavailable', async () => {
    const { svc, update } = makeService({ strategy: doomedBot, ceiling: null });
    await svc.toggle('bot-1');
    expect(update).toHaveBeenCalled();
  });

  it('refuses an UPDATE that would activate a doomed bot', async () => {
    const { svc, update } = makeService({ strategy: doomedBot, ceiling: doomedCeiling });
    await expect(svc.update('bot-1', { active: true })).rejects.toMatchObject({ code: 'TCS-TRADE-024' });
    expect(update).not.toHaveBeenCalled();
  });

  it('refuses an UPDATE that raises the bar of an ACTIVE bot above its ceiling', async () => {
    const { svc } = makeService({
      strategy: { ...doomedBot, active: true },
      ceiling: doomedCeiling,
    });
    await expect(svc.update('bot-1', { minComposite: 20 })).rejects.toMatchObject({
      code: 'TCS-TRADE-024',
      params: expect.objectContaining({ ceiling: '7.7', bar: 20 }),
    });
  });

  it('ALLOWS lowering the bar below the ceiling on an active bot — that is the FIX direction', async () => {
    const { svc, update } = makeService({
      strategy: { ...doomedBot, active: true },
      ceiling: doomedCeiling,
    });
    await svc.update('bot-1', { minComposite: 7 });
    expect(update).toHaveBeenCalled();
  });

  it('ALLOWS a rename of an already-active doomed bot — operators are not locked out of edits', async () => {
    const { svc, update } = makeService({
      strategy: { ...doomedBot, active: true },
      ceiling: doomedCeiling,
    });
    await svc.update('bot-1', { name: 'Gold Swing 1H (review needed)' });
    expect((svc as any).protocolHealth.measureProtocolCeiling).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalled();
  });

  it('does not check the ceiling for an update that does not activate or re-bar the bot', async () => {
    const { svc } = makeService({ strategy: doomedBot, ceiling: doomedCeiling });
    await svc.update('bot-1', { cooldownMinutes: 10 });
    expect((svc as any).protocolHealth.measureProtocolCeiling).not.toHaveBeenCalled();
  });

  /**
   * #1275 — the FLOOR, which is the question the ceiling cannot ask.
   *
   * ⚠️ These assert a WARNING, not a refusal, and that is deliberate: the measured floor
   * (`forex-session-v1-long` emits 8.391608% on 84.6% of readings) means a bot at bar 9 sits
   * 0.6pp from trading noise, but blocking that bot is a trading-behaviour decision reserved in
   * #1275. What must not happen is silence — which is what the operator had.
   */
  describe('#1275 — no-signal floor is reported at activation', () => {
    const forex = {
      slug: 'forex-session-v1-long',
      ceilingPct: 27.3, ceilingRaw: 198, capacity: 715,
      samples: 11945,
      floorPct: 8.391608, floorRaw: 60, floorReadings: 10105, floorSharePct: 84.6,
    };

    it('WARNS when the bar sits AT the floor — equal trades noise', async () => {
      const { svc, update } = makeService({ strategy: { ...doomedBot, minComposite: 8.391608 }, ceiling: forex });
      (svc as any).logger = { warn: jest.fn(), log: jest.fn(), debug: jest.fn() };

      await svc.toggle('bot-1');

      // Reported, not refused — the box that refuses is #1275's open decision.
      expect(update).toHaveBeenCalled();
      const warned = (svc as any).logger.warn.mock.calls.map((c: any[]) => String(c[0])).join('\n');
      expect(warned).toContain('#1275');
      expect(warned).toContain('AT OR BELOW');
      expect(warned).toContain('8.39');
    });

    it('WARNS when the bar is BELOW the floor, naming the negative margin', async () => {
      const { svc } = makeService({ strategy: { ...doomedBot, minComposite: 0 }, ceiling: forex });
      (svc as any).logger = { warn: jest.fn(), log: jest.fn(), debug: jest.fn() };

      await svc.toggle('bot-1');

      const warned = (svc as any).logger.warn.mock.calls.map((c: any[]) => String(c[0])).join('\n');
      expect(warned).toContain('margin -8.39pp');
    });

    it('STAYS QUIET when the bar clears the floor', async () => {
      const { svc } = makeService({ strategy: { ...doomedBot, minComposite: 10 }, ceiling: forex });
      (svc as any).logger = { warn: jest.fn(), log: jest.fn(), debug: jest.fn() };

      await svc.toggle('bot-1');

      expect((svc as any).logger.warn).not.toHaveBeenCalled();
    });

    it('STAYS QUIET when the floor was never measured — cannot judge is not a warning', async () => {
      const unmeasured = { slug: 'forex-session-v1-long', ceilingPct: 27.3, ceilingRaw: 198, capacity: 715, samples: 11945, floorPct: null, floorRaw: null, floorReadings: 0, floorSharePct: null };
      const { svc } = makeService({ strategy: doomedBot, ceiling: unmeasured });
      (svc as any).logger = { warn: jest.fn(), log: jest.fn(), debug: jest.fn() };

      await svc.toggle('bot-1');

      expect((svc as any).logger.warn).not.toHaveBeenCalled();
    });

    it('names the floor in the CEILING refusal detail, because a bar can be below both', async () => {
      const lowFloor = { ...forex, ceilingPct: 5, ceilingRaw: 36, floorPct: 8.391608, floorRaw: 60 };
      const { svc } = makeService({ strategy: doomedBot, ceiling: lowFloor });
      (svc as any).logger = { warn: jest.fn(), log: jest.fn(), debug: jest.fn() };

      const err: any = await svc.toggle('bot-1').catch((e) => e);

      expect(err.code).toBe('TCS-TRADE-024');
      expect(err.detail).toContain('floor 8.39%');
      // The raw arithmetic survives, so the reader is not asked to trust a derived number.
      expect(err.detail).toContain('raw 60 of 715');
    });
  });
});
