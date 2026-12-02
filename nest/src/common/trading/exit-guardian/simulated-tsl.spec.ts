/**
 * simulated-tsl.spec.ts — the shared trailing-stop decision.
 *
 * ⚠️ THE POINT OF THESE CASES IS THAT ONE FORMULA NOW SERVES BOTH PATHS. A long and a short must be
 * exact mirrors, an unconfigured bot must produce `null` rather than an armed trail at zero distance,
 * and the watermark must never move backwards — the three ways a trail stops being a trail.
 */
import { simulatedTslState, trailTriggerPrice, TRAIL_STRENGTH_NOTE, simTslActionFor, parseSimTslAction } from './simulated-tsl';

describe('trailTriggerPrice', () => {
  it('sits the given distance BELOW the best price for a buy, and ABOVE for a sell', () => {
    expect(trailTriggerPrice('buy', 100, 5)).toBeCloseTo(95, 10);
    expect(trailTriggerPrice('sell', 100, 5)).toBeCloseTo(105, 10);
  });

  it('a zero distance is the best price itself — the caller must refuse it before calling', () => {
    // Documented, not guarded here: the guard lives in `simulatedTslState` and in each caller, because
    // this function is arithmetic and must stay total.
    expect(trailTriggerPrice('buy', 100, 0)).toBe(100);
  });
});

describe('simulatedTslState', () => {
  const config = { activationPct: 2, distancePct: 1 };

  it('▶ CANARY — an unconfigured bot produces NULL, never an armed trail at zero distance', () => {
    expect(simulatedTslState({ side: 'buy', entryPrice: 100, currentPrice: 110, config: {} })).toBeNull();
    expect(simulatedTslState({ side: 'buy', entryPrice: 100, currentPrice: 110, config: { activationPct: 2 } })).toBeNull();
    expect(simulatedTslState({ side: 'buy', entryPrice: 100, currentPrice: 110, config: { activationPct: 0, distancePct: 1 } })).toBeNull();
    expect(simulatedTslState({ side: 'buy', entryPrice: 0, currentPrice: 110, config })).toBeNull();
    expect(simulatedTslState({ side: 'buy', entryPrice: 100, currentPrice: NaN, config })).toBeNull();
  });

  it('is not armed until the position is activationPct in front', () => {
    const early = simulatedTslState({ side: 'buy', entryPrice: 100, currentPrice: 101, config })!;
    expect(early.profitPct).toBeCloseTo(1, 10);
    expect(early.armed).toBe(false);

    const armed = simulatedTslState({ side: 'buy', entryPrice: 100, currentPrice: 102, config })!;
    expect(armed.armed).toBe(true);
  });

  it('tracks the best price and reports a touch when the price crosses the trigger', () => {
    const climbing = simulatedTslState({
      side: 'buy', entryPrice: 100, currentPrice: 110, bestSoFar: undefined, config,
    })!;
    expect(climbing.best).toBe(110);
    expect(climbing.triggerPrice).toBeCloseTo(108.9, 10);
    expect(climbing.touched).toBe(false);

    const pulledBack = simulatedTslState({
      side: 'buy', entryPrice: 100, currentPrice: 108.8, bestSoFar: 110, config,
    })!;
    expect(pulledBack.best).toBe(110); // the watermark did NOT follow the price down
    expect(pulledBack.touched).toBe(true);
  });

  it('▶ CANARY — the watermark never moves backwards, in either direction', () => {
    const long = simulatedTslState({ side: 'buy', entryPrice: 100, currentPrice: 104, bestSoFar: 112, config })!;
    expect(long.best).toBe(112);

    const short = simulatedTslState({ side: 'sell', entryPrice: 100, currentPrice: 96, bestSoFar: 88, config })!;
    expect(short.best).toBe(88); // for a sell, "best" is the LOWEST price
  });

  it('a sell is the exact mirror: profit, trigger above the best, touch on the way up', () => {
    const st = simulatedTslState({ side: 'sell', entryPrice: 100, currentPrice: 90, bestSoFar: undefined, config })!;
    expect(st.profitPct).toBeCloseTo(10, 10);
    expect(st.best).toBe(90);
    expect(st.triggerPrice).toBeCloseTo(90.9, 10);
    expect(st.touched).toBe(false);

    const rising = simulatedTslState({ side: 'sell', entryPrice: 100, currentPrice: 91, bestSoFar: 90, config })!;
    expect(rising.touched).toBe(true);
  });

  it('profit is the favourable MOVE from entry, not the broker’s currency figure', () => {
    const st = simulatedTslState({ side: 'buy', entryPrice: 0.45, currentPrice: 2.24, config: { activationPct: 2, distancePct: 5 } })!;
    expect(st.profitPct).toBeCloseTo(397.7778, 3);
    expect(st.best).toBe(2.24);
  });

  it('states the strength difference, because a result must not imply protection live lacks', () => {
    expect(TRAIL_STRENGTH_NOTE).toContain('MOVES the stop');
    expect(TRAIL_STRENGTH_NOTE).toContain('#936');
  });
});

describe('simTslActionFor — #936 completed', () => {
  const config = { activationPct: 2, distancePct: 1 };
  /**
   * ⚠️ `touched` NEEDS A WATERMARK ABOVE THE CURRENT PRICE, and getting this wrong is easy: a buy's
   * trigger is `distancePct` BELOW the best price, so a position sitting AT its high is never touched
   * — it becomes touched when price falls back onto the trigger. Best 112, now 110 → trigger 110.88.
   */
  const touched = simulatedTslState({
    side: 'buy', entryPrice: 100, currentPrice: 110, bestSoFar: 112, config,
  })!;

  it('the fixture really is touched, and the trigger sits between entry and best', () => {
    expect(touched.armed).toBe(true);
    expect(touched.touched).toBe(true);
    expect(touched.triggerPrice).toBeCloseTo(110.88, 6);
  });

  it('▶ CANARY — `record` is the incumbent and produces no action, only a reason', () => {
    const d = simTslActionFor({ action: 'record', state: touched, currentSl: 95, side: 'buy' });
    expect(d.do).toBe('none');
    expect(d.newSl).toBeNull();
    expect(d.why).toMatch(/record/);
  });

  it('`tighten` moves a buy stop UP to the trigger', () => {
    const d = simTslActionFor({ action: 'tighten', state: touched, currentSl: 95, side: 'buy' });
    expect(d.do).toBe('tighten');
    expect(d.newSl).toBeCloseTo(110.88, 6);
  });

  it('`tighten` moves a sell stop DOWN to the trigger', () => {
    // Sell: best 88 (lowest), price has risen back to 90 → trigger 88 × 1.01 = 88.88, touched.
    const sell = simulatedTslState({ side: 'sell', entryPrice: 100, currentPrice: 90, bestSoFar: 88, config })!;
    expect(sell.touched).toBe(true);
    const d = simTslActionFor({ action: 'tighten', state: sell, currentSl: 105, side: 'sell' });
    expect(d.do).toBe('tighten');
    expect(d.newSl).toBeCloseTo(88.88, 6);
  });

  it('equal is not an improvement — no row for a stop that did not move', () => {
    const d = simTslActionFor({ action: 'tighten', state: touched, currentSl: 110.88, side: 'buy' });
    expect(d.do).toBe('none');
  });

  /**
   * ── THE LOOSEN GUARD, STATED HONESTLY ────────────────────────────────────────────────────────────
   *
   * My first version of this case built a "wide distance" fixture and asserted the trigger sat below
   * the existing stop. It was wrong twice: that state is NOT `armed` (the position was 4% down), and
   * once armed-but-touched the arithmetic makes it unreachable — `touched` means the price has fallen
   * onto the trigger, so every VALID buy stop (below price) is already below the trigger. The same is
   * true mirrored for a sell.
   *
   * ⇒ The guard is DEFENSIVE, and it is still worth having:
   *   · it refuses the EQUAL case, which would otherwise write a `stop_adjustment` row every tick
   *     recording a change that did not happen;
   *   · it refuses a stop the broker reports on the wrong side of the trigger, which should be
   *     impossible — and "should be impossible" is precisely the input a money path must not act on.
   *
   * A guard tested only in the state where it cannot fail is a decoration, so this asserts the
   * refusal directly with a stop that is already better than the trigger, in both directions.
   */
  it('▶ CANARY — a stop already better than the trigger is never rewritten, either side', () => {
    // Buy: trigger 110.88, and the broker reports a stop ABOVE it. Worse-in-principle state → refuse.
    const buy = simTslActionFor({ action: 'tighten', state: touched, currentSl: 112, side: 'buy' });
    expect(buy.do).toBe('none');
    expect(buy.why).toMatch(/never loosens/);

    // Sell mirror: trigger 88.88, stop BELOW it (a sell's protection improves upward).
    const sell = simulatedTslState({ side: 'sell', entryPrice: 100, currentPrice: 90, bestSoFar: 88, config })!;
    const sold = simTslActionFor({ action: 'tighten', state: sell, currentSl: 88, side: 'sell' });
    expect(sold.do).toBe('none');
    expect(sold.why).toMatch(/never loosens/);
  });

  it('TIGHTEN is refused where the state is not armed or not touched', () => {
    const early = simulatedTslState({ side: 'buy', entryPrice: 100, currentPrice: 101, bestSoFar: 101, config })!;
    expect(early.armed).toBe(false);
    expect(simTslActionFor({ action: 'tighten', state: early, currentSl: 95, side: 'buy' }).do).toBe('none');

    const untouching = simulatedTslState({ side: 'buy', entryPrice: 100, currentPrice: 112, bestSoFar: 112, config })!;
    expect(untouching.touched).toBe(false);
    expect(simTslActionFor({ action: 'tighten', state: untouching, currentSl: 95, side: 'buy' }).do).toBe('none');
  });

  it('an unconfigured bot acts on nothing, whatever the action says', () => {
    expect(simTslActionFor({ action: 'tighten', state: null, currentSl: 95, side: 'buy' }).do).toBe('none');
  });

  it('▶ CANARY — an unlocked stop is the protective floor’s job, not the trail’s', () => {
    for (const sl of [null, undefined, 0]) {
      const d = simTslActionFor({ action: 'tighten', state: touched, currentSl: sl, side: 'buy' });
      expect(d.do).toBe('none');
      expect(d.why).toMatch(/no stop to tighten/);
    }
  });

  it('▶ CANARY — an unknown stored value fails CLOSED to `record`, never to `tighten`', () => {
    // A typo or a NULL from an unmigrated row must not escalate into moving a real broker stop.
    for (const v of [null, undefined, '', 'TIGHTEN', 'tighten ', 'close', 1, true, {}]) {
      expect(parseSimTslAction(v)).toBe('record');
    }
    expect(parseSimTslAction('tighten')).toBe('tighten');
  });

  it('a typo in the column cannot move a stop, even with a perfect setup', () => {
    const d = simTslActionFor({ action: parseSimTslAction('TIGHTEN'), state: touched, currentSl: 95, side: 'buy' });
    expect(d.do).toBe('none');
  });
});
