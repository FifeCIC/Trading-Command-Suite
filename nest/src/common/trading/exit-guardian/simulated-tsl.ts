/**
 * simulated-tsl.ts — THE simulated-trailing-stop DECISION, once, for both paths.
 *
 * ── WHY THIS FILE EXISTS (2026-11-20) ───────────────────────────────────────────────────────────
 * The same two columns (`simTslActivationPct`, `simTslDistancePct`) were read by two implementations
 * that computed the same numbers for different purposes:
 *
 *   · `automation/stop-guardian.service.ts` — `observeSimulatedTsl()`: once the position is
 *     `activationPct` in front, track a trigger `distancePct` behind the best price, and **record**
 *     the moment. It moves nothing and closes nothing (`sim_tsl_event.action` is hardcoded
 *     `recorded`), deliberately: acting on it is a maths change (#936) that a copied configuration
 *     must earn first.
 *   · `backtest/backtest.service.ts` — `stopPlan`: the same trigger price, but the stop is **moved**
 *     to it and the trade exits there.
 *
 * The ARITHMETIC was identical and written twice, which is how the two drift. The STRENGTH differs,
 * and that difference is the more serious of the two findings — a run with `simTslEnabled` shows a
 * trailing stop protecting the trade, while live the mere decision point is recorded and the broker
 * stop does all the protecting. See `TRAIL_STRENGTH_NOTE`.
 *
 * ── WHAT THIS DOES AND DOES NOT DO ──────────────────────────────────────────────────────────────
 * It extracts the DECISION (state, trigger price, touched?) as a pure function. It does not decide
 * what a caller may DO with it, because that is the difference above and collapsing it would be the
 * maths change #936 is waiting on.
 *
 * Part of the #1242 extraction: portable, no Nest, no Prisma, no clock. `computeAtr`, `protectiveSl`
 * and the money-target decision follow the same route.
 */

export type TradeSide = 'buy' | 'sell';

/** The bot's trailing configuration, as stored. `null` on either means NOT CONFIGURED. */
export interface TrailConfig {
  activationPct?: number | null;
  distancePct?: number | null;
}

export interface SimTslInput {
  side: TradeSide;
  entryPrice: number;
  currentPrice: number;
  /** The best price seen so far, INCLUDING this one. `undefined` on the first observation. */
  bestSoFar?: number;
  config: TrailConfig;
}

export interface SimTslState {
  /** Favourable-direction move from entry, as a percentage. Never the broker's currency profit. */
  profitPct: number;
  /** The watermark after this observation — the caller stores it. */
  best: number;
  /** The price at which the trail is considered touched. */
  triggerPrice: number;
  /** TRUE when the position is far enough in front for the trail to be armed at all. */
  armed: boolean;
  /** TRUE when the current price has crossed the trigger. Only meaningful when `armed`. */
  touched: boolean;
}

const usable = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;

/**
 * The decision, or `null` when the configuration cannot express one.
 *
 * ⚠️ `null` IS NOT "no touch" — it is "not configured". Returning a state with `touched: false` for
 * a bot with a blank distance would arm a trail nobody set, and the first touch of it would look
 * like a decision the operator made.
 */
export function simulatedTslState(input: SimTslInput): SimTslState | null {
  const activationPct = input.config?.activationPct;
  const distancePct = input.config?.distancePct;
  if (!usable(activationPct) || !usable(distancePct)) return null;
  if (!usable(input.entryPrice)) return null;
  if (typeof input.currentPrice !== 'number' || !Number.isFinite(input.currentPrice)) return null;

  const isBuy = input.side === 'buy';

  // Favourable-direction profit, independent of the broker's own `profit` (which is currency and
  // already net of swap/commission, so it cannot be compared with a percentage threshold).
  const profitPct =
    ((isBuy ? input.currentPrice - input.entryPrice : input.entryPrice - input.currentPrice)
      / input.entryPrice) * 100;

  const previous = input.bestSoFar;
  const best = previous === undefined
    ? input.currentPrice
    : isBuy
      ? Math.max(previous, input.currentPrice)
      : Math.min(previous, input.currentPrice);

  const triggerPrice = trailTriggerPrice(isBuy ? 'buy' : 'sell', best, distancePct);
  const armed = profitPct >= activationPct;
  const touched = isBuy ? input.currentPrice <= triggerPrice : input.currentPrice >= triggerPrice;

  return { profitPct, best, triggerPrice, armed, touched };
}

/**
 * The trigger price itself: `distancePct` behind the best price for a buy, in front for a sell.
 *
 * ⚠️ EXPORTED SEPARATELY because the backtest needs the number without the `armed` gate — it only
 * moves a stop that is already in profit, which it tests itself. Both callers therefore share ONE
 * formula, which is the point: the duplicated expression is what drifts.
 */
export function trailTriggerPrice(side: TradeSide, bestPrice: number, distancePct: number): number {
  return side === 'buy'
    ? bestPrice * (1 - distancePct / 100)
    : bestPrice * (1 + distancePct / 100);
}

/**
 * ── THE STRENGTH DIFFERENCE, WRITTEN DOWN SO A RESULT CANNOT IMPLY MORE THAN LIVE DOES ─────────
 *
 * Live: `observeSimulatedTsl()` records the moment and touches nothing. The broker stop is the only
 * protection. Live: a run that applies `stopPlan` MOVES the stop to the trigger and exits there.
 *
 * ⇒ **A backtest of a `simTslEnabled` bot measures protection the bot does not have.** That is not a
 * bug in either half — it is the declared state of #936 awaiting a copied configuration and a
 * monitored comparison — but it must be said wherever a run's exits are read.
 */
export const TRAIL_STRENGTH_NOTE =
  'The engine MOVES the stop to the trail and exits there; the live guardian only RECORDS the decision '
  + 'point (#936) and leaves the broker stop in charge. A run with a trailing stop therefore shows '
  + 'protection the live bot does not yet have.';

/**
 * ── WHAT A DECISION POINT IS ALLOWED TO DO — #936 COMPLETED (2026-12-02) ─────────────────────────
 *
 * #936 was closed on 2026-09-25 with the trail as an OBSERVER: `sim_tsl_event.action` was hardcoded
 * `recorded` and nothing moved. The owner's intent recorded on that issue was that the simulated
 * trail is *"a decision making moment that MAY OR MAY NOT close the position"*, and the reason for
 * having it at all was *"trial closing the distance a bit more and locking in 1-2 extra dollars"* —
 * i.e. **tighten the stop**, which is what a trailing stop IS. A trail that closes at market is not
 * a trail: the tightened stop is what closes the position, at the stop's price rather than a worse one
 * a tick later.
 *
 * ⚠️ `record` IS THE DEFAULT AND IT IS THE INCUMBENT. Every bot that exists keeps byte-identical
 * behaviour until an operator chooses otherwise, which is what makes this safe to ship:
 * `maths-change-requires-ab` says a value with performance history is changed by a COPY, and a new
 * column whose default reproduces the old behaviour does not touch the history at all. The action is
 * per-bot for exactly that reason — the copy compares itself against the arm still recording.
 */
export type SimTslAction = 'record' | 'tighten';

/** The values the column accepts, in the order a reader should consider them. */
export const SIM_TSL_ACTIONS: readonly SimTslAction[] = ['record', 'tighten'];

/**
 * Read the stored action. Anything unrecognised is `record`, never `tighten`.
 *
 * ⚠️ FAILING CLOSED MATTERS HERE: `tighten` writes to a real broker stop. A typo, a NULL from an
 * unmigrated row, or a value added later by a UI must not silently escalate into moving money —
 * the safe reading of "I do not know what you asked for" is to keep recording.
 */
export function parseSimTslAction(value: unknown): SimTslAction {
  return value === 'tighten' ? 'tighten' : 'record';
}

export interface SimTslDecision {
  /** What the caller should do on this tick. */
  do: 'none' | 'tighten';
  /** The stop to write when `do === 'tighten'`; `null` otherwise. */
  newSl: number | null;
  /** Why, in the words an operator reading `stop_adjustment` needs. */
  why: string;
}

/**
 * Turn the decision point into an ACTION. Pure — no broker, no clock, no Prisma.
 *
 * The rules, in order, each of which can refuse:
 *
 *   1. A configuration that cannot express a trail → nothing (`simulatedTslState` returns null).
 *   2. Not far enough in front, or the trigger has not been touched → nothing.
 *   3. `record` → nothing. Recording is the CALLER's job and happens on every action, including this.
 *   4. `tighten` → move the stop to the trigger, **only if that improves it**.
 *
 * ⚠️ A TRAIL MAY ONLY EVER TIGHTEN, NEVER LOOSEN. `triggerPrice` trails `distancePct` behind the
 * BEST price, and the best price is a watermark, so it should always be in front of the entry stop —
 * but "should always" is not a guarantee: a wide `distancePct` on a position that has only just armed
 * produces a trigger BELOW the current stop. Writing it would LOOSEN the protection the operator
 * already has, which is the one direction a trailing stop must never move.
 *
 * ⚠️ AN UNLOCKED STOP IS NOT THIS MECHANISM'S JOB. With `currentSl` null/0 the position has no stop
 * at all, and the guardian's own protective floor handles that on a shorter path. Arming a trail from
 * a blank stop would make the trail look like it placed one.
 */
export function simTslActionFor(input: {
  action: SimTslAction;
  state: SimTslState | null;
  currentSl: number | null | undefined;
  side: TradeSide;
}): SimTslDecision {
  const none = (why: string): SimTslDecision => ({ do: 'none', newSl: null, why });

  if (!input.state) return none('trail is not configured on this bot');
  if (!input.state.armed) {
    return none(`not armed — profit ${input.state.profitPct.toFixed(2)}% is short of the activation`);
  }
  if (!input.state.touched) return none('trigger not touched');

  if (input.action !== 'tighten') return none('action is record — the moment is recorded, nothing moves');

  const trigger = input.state.triggerPrice;
  const current = input.currentSl == null ? 0 : Number(input.currentSl);
  if (!Number.isFinite(trigger) || trigger <= 0) return none('no usable trigger price');

  if (!(current > 0)) {
    return none('the position has no stop to tighten — the protective floor owns that case');
  }

  // Buy: the stop rises toward the trigger. Sell: it falls. Equal is not an improvement, and writing
  // it anyway would produce a `stop_adjustment` row recording a change that did not happen.
  const improves = input.side === 'buy' ? trigger > current : trigger < current;
  if (!improves) {
    return none(
      `trigger ${trigger} would not improve the stop at ${current} — a trail never loosens`,
    );
  }

  return {
    do: 'tighten',
    newSl: trigger,
    why: `sim-TSL armed at ${input.state.profitPct.toFixed(2)}% profit, stop trailed to ${trigger}`,
  };
}
