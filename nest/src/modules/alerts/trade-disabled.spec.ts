/**
 * #972/#1010 — `trade-disabled` must fire when NOTHING can place an order, and stay silent when
 * something can.
 *
 * Requirement (2026-09-27): I need the app to draw my attention when algo trading is not active.
 *
 * ⚠️ EVERY CASE BELOW IS A DIRECTION, NOT A DECORATION. A rule that only proves it fires cannot be
 * told apart from one that always fires; a rule that only proves it stays quiet cannot be told from
 * one that is dead. The measured defect this exists for — both terminals `connected: true` with
 * AutoTrading off, 19 refusals, ONE execution in 48h — sat behind a green `mt5-disconnected` trigger
 * for two days precisely because nobody tested the silent direction.
 */

import { AlertTriggerService } from './alert-trigger.service';

/** Reach the private check without widening the service's public surface for a test. */
function check(service: AlertTriggerService): () => Promise<any> {
  return (service as any).checkTradeDisabled.bind(service);
}

function serviceWith(brokers: any[]) {
  const notifications = { send: jest.fn().mockResolvedValue(undefined) };
  const svc = new AlertTriggerService(
    { addAlert: jest.fn() } as any,        // alerts
    {} as any,                              // prisma
    {} as any,                              // calendar
    { getAllBrokerHealths: async () => brokers } as any, // mt5Connection
    notifications as any,                   // notifications — the ONE dispatcher
  );
  return { svc, notifications };
}

const up = (brokerId: number, health: any) => ({
  brokerId,
  server: `srv${brokerId}`,
  reachable: true,
  health: { connected: true, ...health },
});

describe('#972/#1010 — trade-disabled', () => {
  it('FIRES when every connected bridge has AutoTrading off', async () => {
    const { svc } = serviceWith([
      up(2, { tradeAllowed: false, tradeapiDisabled: false }),
      up(3, { tradeAllowed: false, tradeapiDisabled: false }),
    ]);
    const r = await check(svc)();
    expect(r?.triggered).toBe(true);
    expect(r?.message).toContain('AutoTrading off');
    // It must say the bridges are UP — that is the fact that makes this alert necessary.
    expect(r?.message).toContain('CONNECTED');
  });

  it('STAYS SILENT when one broker can trade — even if the other cannot', async () => {
    // ⚠️ The direction that stops "one broken broker" reading as "trading is OFF". That word is
    // false while a second account fills orders, and a false alarm here spends the channel this
    // alert exists to win. The PARTIAL case is reported by `broker-trade-disabled` (#1313) below.
    const { svc } = serviceWith([
      up(2, { tradeAllowed: false, tradeapiDisabled: false }),
      up(3, { tradeAllowed: true, tradeapiDisabled: false }),
    ]);
    const r = await check(svc)();
    expect(r?.triggered).toBe(false);
  });

  it('STAYS SILENT when a flag is UNKNOWN (null) — unknown is not off', async () => {
    // ⚠️ In the same family as everything else: an unreadable poll must never be published as a
    // definite fault. `null` means the bridge could not read terminal_info() at all.
    const { svc } = serviceWith([
      up(2, { tradeAllowed: null, tradeapiDisabled: null }),
      up(3, { tradeAllowed: null, tradeapiDisabled: null }),
    ]);
    const r = await check(svc)();
    expect(r?.triggered).toBe(false);
  });

  it('FIRES on tradeapiDisabled EVEN WHEN tradeAllowed is true — the second flag is independent', async () => {
    // ⚠️ This is the case #1010 exists for: the terminal button is ON and the API path is closed.
    // A check that read only `tradeAllowed` would report "fine" here while nothing could execute.
    const { svc } = serviceWith([up(2, { tradeAllowed: true, tradeapiDisabled: true })]);
    const r = await check(svc)();
    expect(r?.triggered).toBe(true);
    expect(r?.message).toContain('API trade path disabled');
  });

  it('STAYS SILENT when NO bridge is connected — that is mt5-disconnected_s case, not this one', async () => {
    // ⚠️ Direction that stops this trigger double-reporting a dropped bridge. Two alerts for one
    // cause is how an alert channel stops being read.
    const { svc } = serviceWith([
      { brokerId: 2, server: '?', reachable: false, health: null },
      { brokerId: 3, server: '?', reachable: false, health: null },
    ]);
    const r = await check(svc)();
    expect(r).toBeNull();
  });

  it('STAYS SILENT when the bridge health query throws — cannot judge is not a fault', async () => {
    const notifications = { send: jest.fn() };
    const svc = new AlertTriggerService(
      { addAlert: jest.fn() } as any,
      {} as any,
      {} as any,
      { getAllBrokerHealths: async () => { throw new Error('bridge down'); } } as any,
      notifications as any,
    );
    expect(await check(svc)()).toBeNull();
  });
});

describe('#1313 — broker-trade-disabled (ONE broker refuses, another works)', () => {
  const checkBroker = (service: AlertTriggerService) => (service as any).checkBrokerTradeDisabled.bind(service);

  it('FIRES when one connected broker is blocked and another can trade — naming the blocked one', async () => {
    // ⚠️ THE MEASURED OUTAGE, 2026-11-19: broker 3's terminal had AutoTrading off and refused every
    // order (retcode 10027) for as long as it stayed off, while broker 2 filled orders. The
    // all-or-nothing check cannot see this, which is why the whole event was silent.
    const { svc } = serviceWith([
      up(2, { tradeAllowed: true, tradeapiDisabled: false, account: 10011309743 }),
      up(3, { tradeAllowed: false, tradeapiDisabled: false, account: 62148195 }),
    ]);
    const r = await checkBroker(svc)();
    expect(r?.triggered).toBe(true);
    expect(r?.message).toContain('broker 3');
    expect(r?.message).toContain('AutoTrading off');
    // The blocked broker must not be named as the one that is fine.
    expect(r?.message).not.toContain('broker 2');
    // The fact that makes the alert necessary: the bridge is UP, so nothing else reports it.
    expect(r?.message).toContain('CONNECTED');
  });

  it('FIRES on the API trade path too — the second flag is independent of the terminal button', async () => {
    const { svc } = serviceWith([
      up(2, { tradeAllowed: true, tradeapiDisabled: false }),
      up(3, { tradeAllowed: true, tradeapiDisabled: true }),
    ]);
    const r = await checkBroker(svc)();
    expect(r?.triggered).toBe(true);
    expect(r?.message).toContain('API trade path disabled');
  });

  it('STAYS SILENT when NO broker can trade — that is trade-disabled_s case, not this one', async () => {
    // ⚠️ Direction that stops one cause producing two alerts. The severe case is already reported,
    // critically, by `trade-disabled`; repeating it here would split one fault across two codes.
    const { svc } = serviceWith([
      up(2, { tradeAllowed: false, tradeapiDisabled: false }),
      up(3, { tradeAllowed: false, tradeapiDisabled: false }),
    ]);
    const r = await checkBroker(svc)();
    expect(r?.triggered).toBe(false);
  });

  it('STAYS SILENT when no broker is blocked', async () => {
    const { svc } = serviceWith([
      up(2, { tradeAllowed: true, tradeapiDisabled: false }),
      up(3, { tradeAllowed: true, tradeapiDisabled: false }),
    ]);
    const r = await checkBroker(svc)();
    expect(r?.triggered).toBe(false);
  });

  it('STAYS SILENT when a flag is UNKNOWN (null) — unknown is not blocked', async () => {
    // The inverse defect: an unreadable poll published as a definite fault.
    const { svc } = serviceWith([
      up(2, { tradeAllowed: true, tradeapiDisabled: false }),
      up(3, { tradeAllowed: null, tradeapiDisabled: null }),
    ]);
    const r = await checkBroker(svc)();
    expect(r?.triggered).toBe(false);
  });

  it('STAYS SILENT when the blocked broker is DISCONNECTED — that is mt5-disconnected, not this', async () => {
    const { svc } = serviceWith([
      up(2, { tradeAllowed: true, tradeapiDisabled: false }),
      { brokerId: 3, server: '?', reachable: false, health: null },
    ]);
    const r = await checkBroker(svc)();
    expect(r?.triggered).toBe(false);
  });

  it('STAYS SILENT (null) when the bridge health query throws — cannot judge is not a fault', async () => {
    const svc = new AlertTriggerService(
      { addAlert: jest.fn() } as any,
      {} as any,
      {} as any,
      { getAllBrokerHealths: async () => { throw new Error('bridge down'); } } as any,
      { send: jest.fn() } as any,
    );
    expect(await checkBroker(svc)()).toBeNull();
  });

  it('is NOT an attention key — a partial block must not spend the Windows channel', async () => {
    const keys = (new (AlertTriggerService as any)(
      { addAlert: jest.fn() } as any, {} as any, {} as any,
      { getAllBrokerHealths: async () => [] } as any,
      { send: jest.fn() } as any,
    ) as any).ATTENTION_KEYS as Set<string>;

    // ⚠️ Trading still happens through the working broker, so this earns an in-app row and not a
    // toast. If this ever becomes true, the decision in the trigger config has been reversed.
    expect(keys.has('broker-trade-disabled')).toBe(false);
  });
});

describe('ATTENTION_KEYS — which conditions earn an out-of-app notification', () => {
  it('includes trade-disabled, and is deliberately small', () => {
    const keys = (new (AlertTriggerService as any)(
      { addAlert: jest.fn() } as any, {} as any, {} as any,
      { getAllBrokerHealths: async () => [] } as any,
      { send: jest.fn() } as any,
    ) as any).ATTENTION_KEYS as Set<string>;

    expect(keys.has('trade-disabled')).toBe(true);
    // ⚠️ A CHANNEL THAT FIRES FOR EVERY WARNING IS ONE THAT GETS DISMISSED UNREAD. If this set
    // grows past a handful, the notification stops carrying information — that is the assertion,
    // not the specific membership.
    expect(keys.size).toBeLessThanOrEqual(4);
  });
});
