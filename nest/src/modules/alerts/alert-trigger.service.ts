/**
 * AlertTriggerService
 * ===================
 * Evaluates real trading conditions on a configurable interval and creates
 * real alerts via AlertsService — replacing simulated alerts with live monitoring.
 *
 * Trigger types:
 *  - position-pnl      — position profit/loss exceeds $ or %
 *  - swap-accrual      — daily swap cost exceeds threshold
 *  - margin-utilization — margin used exceeds % of equity
 *  - data-staleness    — last quote older than N seconds
 *  - provider-degraded — provider health changes
 *  - mt5-disconnected  — MT5 bridge connection lost
 *  - market-close      — time until session close < N minutes
 *  - weekend-gap-risk  — projected gap risk exceeds % of equity
 *  - earnings-proximity — earnings event within N hours
 *  - bridge-clock-skew — MT5 bridge clock-offset telemetry missing or implausible (#750)
 *  - trade-disabled    — NO connected broker can place an order (#972/#1010)
 *  - broker-trade-disabled — ONE connected broker refuses every order while another can trade (#1313)
 */

import { Injectable, Logger, Optional, OnModuleInit } from '@nestjs/common';
import { FaultsService } from '../faults/faults.service';
import { EpisodeTracker, isFaultWorthy } from '../faults/episode-tracker';
import { AlertsService, type AlertSeverity } from './alerts.service';
import { NotificationService } from '../notifications/notifications.service';
import { PrismaService } from '../../database/prisma.service';
import { stalenessReport, stalenessMessage } from '../../common/alerts/data-staleness';
import { pnlBreaches, worstBreach, pnlAlertMessage } from '../../common/alerts/pnl-alert';
import { summariseSilentSymbols, silentSymbolLine } from '../../common/alerts/symbol-silent';
// ⚠️ THE CANONICAL BAR LENGTH, not a second map. A local `{ '5m': 5 }` here would be a copy of a
// fact the repo already owns, and only one of the copies would get the next fix.
import { BAR_LENGTH_MS } from '../../common/utils/timeframe';
import { MarketCalendarService } from '../calendar/market-calendar.service';
import { Mt5ConnectionManager } from '../providers/mt5/mt5-connection-manager.service';
import {
  summariseExposure,
  parseIntent,
  overrideKey,
  type PositionIntent,
} from '../risk/position-intent';
import * as http from 'http';

interface TriggerConfig {
  enabled: boolean;
  cooldownSeconds: number;
  severity: AlertSeverity;
  threshold?: number;
}

/**
 * The window a risk-cap breach is measured over, in minutes (#1086).
 *
 * ⚠️ Both caps refuse per ORDER ATTEMPT, so the raw rate is tens per minute once a bot family is
 * trying — measured 2026-10-07: 440 refusals for `risk.maxDailyLoss` alone in a day. The window
 * exists so the alert reports "this has been happening for half an hour" rather than reacting to a
 * momentary over-cap on a single order. It is paired with each trigger's `threshold` (minimum
 * refusals inside the window), so BOTH have to hold before anything is announced.
 */
const RISK_CAP_BREACH_WINDOW_MIN = 30;

/**
 * scoreWindowHoursBetween() — the span a `score` count actually covered, in hours.
 *
 * ⚠️ WHY THIS EXISTS (#1245 follow-up, measured 2026-11-18). `checkSymbolSilent` counts scores with
 * `WHERE timestamp >= UTC_TIMESTAMP() - INTERVAL 24 HOUR`, but `score` is throttled to 100 rows per
 * (symbol, protocol) — about **4.2–4.4 HOURS** for an actively-scored pair. The SQL says 24 hours;
 * the answer is four. The message then told the operator "Scored 20+ times in 24h", which was a claim
 * about a window nobody measured. **26 symbols were firing with that wording.**
 *
 * @returns the span in hours to one decimal, or **0 when it cannot be established** (no rows, a
 *   single row, unparseable dates, or a reversed pair). 0 is a deliberate sentinel: the caller then
 *   omits the window from the message rather than printing "within the last 0h".
 */
export function scoreWindowHoursBetween(from: Date | null, to: Date | null): number {
  if (!from || !to) return 0;
  const a = new Date(from).getTime();
  const b = new Date(to).getTime();
  if (!Number.isFinite(a) || !Number.isFinite(b) || b <= a) return 0;
  return Math.round(((b - a) / 3_600_000) * 10) / 10;
}

@Injectable()
export class AlertTriggerService implements OnModuleInit {
  private readonly logger = new Logger(AlertTriggerService.name);
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastFired = new Map<string, number>(); // triggerKey → timestamp
  private lastHousekeepingAt = 0; // → autoDismissStale(), at most hourly
  private readonly POLL_INTERVAL_MS = 60_000; // 60 seconds

  /**
   * Decides "new episode" vs "same episode" for the fault registry. See `faults/episode-tracker.ts`:
   * without it, `count` would measure how often this loop ran (15 conditions × 1/min) rather than
   * how often a condition actually happened — a number that rises fastest while the app is healthy.
   */
  private readonly episodes = new EpisodeTracker();

  /**
   * Which PATHWAY each trigger sits on, so the registry can be read per subsystem. Explicit rather
   * than derived from the key: `mt5-disconnected` is a bridge fault, not a trading one, and a guess
   * from the name would put it in the wrong column of the screen.
   */
  private static readonly FAULT_AREA: Record<string, 'bridge' | 'provider' | 'data' | 'trading' | 'api'> = {
    'mt5-disconnected': 'bridge',
    'bridge-clock-skew': 'bridge',
    'provider-degraded': 'provider',
    'data-staleness': 'data',
    'symbol-silent': 'data',
    'market-close': 'data',
    'weekend-gap-risk': 'data',
    'earnings-proximity': 'api',
    'position-pnl': 'trading',
    'swap-accrual': 'trading',
    'margin-utilization': 'trading',
    'trade-disabled': 'trading',
    'broker-trade-disabled': 'trading',
    'risk-daily-loss': 'trading',
    'risk-portfolio-risk': 'trading',
  };

  // Default trigger configs
  private readonly configs: Record<string, TriggerConfig> = {
    'position-pnl':      { enabled: true, cooldownSeconds: 300, severity: 'warning', threshold: 5 },    // 5% P&L
    'swap-accrual':      { enabled: true, cooldownSeconds: 3600, severity: 'warning', threshold: 1 },    // $1/day
    'margin-utilization':{ enabled: true, cooldownSeconds: 300, severity: 'high', threshold: 50 },       // 50%
    'data-staleness':    { enabled: true, cooldownSeconds: 600, severity: 'warning', threshold: 300 },   // 5 min
    'provider-degraded': { enabled: true, cooldownSeconds: 600, severity: 'high' },
    'mt5-disconnected':  { enabled: true, cooldownSeconds: 120, severity: 'critical' },
    'market-close':      { enabled: true, cooldownSeconds: 900, severity: 'info', threshold: 30 },       // 30 min
    'weekend-gap-risk':  { enabled: true, cooldownSeconds: 3600, severity: 'warning', threshold: 2 },    // 2%
    'earnings-proximity':{ enabled: true, cooldownSeconds: 7200, severity: 'info', threshold: 24 },      // 24h
    // threshold is HOURS here (the only trigger that is): a real broker offset is at
    // most ±14h, so anything larger means the measurement itself is broken.
    'bridge-clock-skew': { enabled: true, cooldownSeconds: 3600, severity: 'high', threshold: 14 },      // 14h
    // threshold is MINIMUM SCORES in 24h — see checkSymbolSilent(). 20 is deliberately low:
    // a symbol scoring 20+ times a day is being evaluated continuously, so producing zero
    // executions is a signal about the PATH, not about the market being quiet.
    'symbol-silent':     { enabled: true, cooldownSeconds: 3600, severity: 'warning', threshold: 20 },
    // ── #972/#1010, added 2026-09-27 at the project's request ──────────────────────────────────
    // Requirement: I need the app to draw my attention when algo trading is not active.
    //
    // ⚠️ THIS IS NOT `mt5-disconnected`. A bridge can be fully `connected: true` and still refuse
    // every single order, because AutoTrading (`trade_allowed`) or the API trade path
    // (`tradeapi_disabled`) is off at the TERMINAL. Measured 2026-09-27: both terminals reported
    // `connected: true, tradeAllowed: false`, 19 orders were refused `retcode 10027` in 48h, and
    // `decision_log` held ONE execution. `mt5-disconnected` stayed silent throughout, correctly —
    // the bridges never dropped. So this needs its own trigger; folding it in would have made the
    // existing one lie about what it detects.
    'trade-disabled':    { enabled: true, cooldownSeconds: 900, severity: 'critical' },
    // ── #1313, added 2026-12-01 ────────────────────────────────────────────────────────────────
    // WHY THIS IS A SEPARATE KEY FROM `trade-disabled`: measured 2026-11-19, broker 3's terminal had
    // AutoTrading off and refused EVERY order (`retcode 10027`) while broker 2 traded normally. The
    // all-or-nothing check returns early as soon as ONE broker can trade, so the refusal was silent
    // for as long as the terminal stayed off — every bot routed to broker 3 was dead and nothing said
    // so. Keeping one key cannot express this: `trade-disabled` means "trading is impossible", and
    // saying that while broker 2 fills orders would be a false alarm.
    //
    // DELIVERY (decided here, reversible): `warning` and NOT in ATTENTION_KEYS. Trading still
    // happens through the working broker, so it earns an in-app alert but not the Windows channel
    // that exists for "no order can be placed" — a toast that fires for a partial block trains the
    // owner to dismiss the one that matters.
    'broker-trade-disabled': { enabled: true, cooldownSeconds: 900, severity: 'warning' },
    // ── Risk-cap breaches (#1086, added 2026-10-07) ────────────────────────────────────────
    //
    // ── DECISION (2026-10-07, primary) ──
    // WHAT:       A breached risk cap announces itself, and the two caps are announced
    //             DIFFERENTLY — `maxDailyLoss` is attended (Windows toast), `maxPortfolioRisk`
    //             is not.
    // WHY:        Measured 2026-10-07: 440 refusals for the daily-loss cap and ~282 for the
    //             portfolio cap, against 7 executions, and NOTHING was said. `maxDailyLoss` is
    //             SELF-BLOCKING — opening a position is the very thing it blocks, so it clears
    //             only via a position ALREADY OPEN closing green, or at local midnight.
    //             `maxPortfolioRisk` CLEARS ITSELF. One generic alert would collapse two
    //             different events. ⚠️ THIS SAID "a LATCH — cannot clear until local midnight",
    //             WHICH IS FALSE: `dailyPnl` is recomputed from today's closed trades, so a green
    //             close reopens the gate mid-day. The spec asserts that wording ABSENT.
    // INSTEAD OF: Auto-escalating to `emergencyStop()` — it also halts the Stop Guardian
    //             (trailing-stop tightening) precisely when losses are running, and it still could
    //             not reach a path that bypasses the caps (#1082). ALSO NOT: moving either cap
    //             value (100 / 0.15), which is the maths and needs a copied configuration.
    // REVERSE BY: Removing the two registry keys and the `risk-daily-loss` entry from
    //             ATTENTION_KEYS — the caps are untouched, so nothing else has to change.
    // REGISTER:  docs/SETTLED-DECISIONS.md row 68
    // GUARD:     nest/src/modules/alerts/alert-risk-cap-breach.spec.ts
    'risk-daily-loss':     { enabled: true, cooldownSeconds: 1800, severity: 'critical', threshold: 5 },
    'risk-portfolio-risk': { enabled: true, cooldownSeconds: 3600, severity: 'warning', threshold: 5 },
  };

  /**
   * Triggers whose condition warrants a REAL Windows notification, not just an in-app row.
   *
   * ⚠️ Deliberately a short list. A notification channel that fires for every `warning` is one the
   * owner learns to dismiss without reading — the same failure as an allowlisted guard, and it
   * would spend the attention this feature exists to win. These are the conditions that make
   * TRADING IMPOSSIBLE while the app still looks healthy.
   */
  private readonly ATTENTION_KEYS = new Set(['trade-disabled', 'mt5-disconnected', 'risk-daily-loss']);

  constructor(
    private readonly alerts: AlertsService,
    private readonly prisma: PrismaService,
    private readonly calendar: MarketCalendarService,
    private readonly mt5Connection: Mt5ConnectionManager,
    private readonly notifications: NotificationService,
    /**
     * ⚠️ `@Optional()` because specs construct this service with the five real collaborators and no
     * registry; an absent registry degrades to "not recorded", never to a throw. A diagnostic must
     * never be able to break the alert path it observes.
     */
    @Optional() private readonly faults?: FaultsService,
  ) {}

  onModuleInit() {
    this.start();
  }

  start() {
    if (this.timer) return;
    this.logger.log('AlertTriggerService started — polling every 60s');
    // ⚠️ BEFORE the first evaluation: episode state is in memory, so without this every restart
    // counts each still-active fault as a NEW occurrence and `count` becomes a count of deploys.
    // Measured 2026-11-19: a rebuild took all four TCS-ALERT-* faults from ×1 to ×2.
    void this.adoptRunningEpisodes();
    this.timer = setInterval(() => this.evaluateAll(), this.POLL_INTERVAL_MS);
    // Run first evaluation after 10s delay
    setTimeout(() => this.evaluateAll(), 10_000);
  }

  /**
   * How long a fault may have been unobserved and still be adopted as "probably running during the
   * restart". Ten minutes is ~10 poll cycles: long enough to cover a build, short enough that a
   * genuine recurrence an hour later is still counted as one.
   */
  private static readonly ADOPT_WINDOW_MS = 10 * 60_000;

  private async adoptRunningEpisodes(): Promise<void> {
    if (!this.faults) return;
    try {
      const since = new Date(Date.now() - AlertTriggerService.ADOPT_WINDOW_MS);
      const codes = await this.faults.openCodesSince('TCS-ALERT-', since);
      if (codes.length) {
        this.episodes.adopt(codes);
        this.logger.log(
          `Adopted ${codes.length} fault episode(s) still open from before this boot — they will not be counted again: ${codes.join(', ')}`,
        );
      }
    } catch (err) {
      // A registry that cannot be read must not stop the alert poller; the cost is one extra count.
      this.logger.debug(`Could not adopt running fault episodes: ${(err as Error).message}`);
    }
  }

  stop() {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
  }

  // ── Main evaluation loop ────────────────────────────

  private async evaluateAll() {
    const promises = Object.entries(this.configs)
      .filter(([, cfg]) => cfg.enabled)
      .map(([key, cfg]) => this.evaluateTrigger(key, cfg));
    await Promise.allSettled(promises);

    // Housekeeping (2026-09-23) — enforce the DECLARED autoDismissDays.
    //
    // `autoDismissDays: 3` has been in the notification settings (and on the Settings page) since
    // the beginning, while nothing enforced it: condition alerts fired for months and nothing
    // aged them out (12,865 undismissed rows, 9,818 "runs"). The rule lives in
    // AlertsService.autoDismissStale() — ONE owner — and this loop only decides WHEN to run it.
    // First run happens on the evaluation 10s after boot, so the setting takes effect live.
    if (Date.now() - this.lastHousekeepingAt > 3_600_000) {
      this.lastHousekeepingAt = Date.now();
      void this.alerts.autoDismissStale();
    }
  }

  private async evaluateTrigger(key: string, cfg: TriggerConfig) {
    try {
      let condition: { triggered: boolean; title: string; message: string; severity?: AlertSeverity } | null = null;

      switch (key) {
        case 'mt5-disconnected':   condition = await this.checkMt5Connection(); break;
        case 'provider-degraded':  condition = await this.checkProviderHealth(); break;
        case 'data-staleness':     condition = await this.checkDataStaleness(cfg); break;
        case 'position-pnl':       condition = await this.checkPositionPnl(cfg); break;
        case 'swap-accrual':       condition = await this.checkSwapAccrual(cfg); break;
        case 'margin-utilization': condition = await this.checkMarginUtilization(cfg); break;
        case 'market-close':       condition = await this.checkMarketClose(cfg); break;
        case 'weekend-gap-risk':   condition = await this.checkWeekendGapRisk(cfg); break;
        case 'earnings-proximity': condition = await this.checkEarningsProximity(cfg); break;
        case 'bridge-clock-skew':  condition = await this.checkBridgeClockSkew(cfg); break;
        case 'symbol-silent':      condition = await this.checkSymbolSilent(cfg); break;
        case 'trade-disabled':     condition = await this.checkTradeDisabled(); break;
        case 'broker-trade-disabled': condition = await this.checkBrokerTradeDisabled(); break;
        case 'risk-daily-loss':    condition = await this.checkRiskCapBreach('risk-daily-loss', cfg); break;
        case 'risk-portfolio-risk':condition = await this.checkRiskCapBreach('risk-portfolio-risk', cfg); break;
      }

      // ⚠️ ONLY fault-worthy triggers reach the registry. A firing P&L, margin or earnings notice is
      // the market being the market; recording those turned six faults out of six into three real
      // ones plus three notices (measured 2026-11-19). See `isFaultWorthy()` for the test applied.
      const faultWorthy = isFaultWorthy(key);
      const faultCode = this.conditionFaultCode(key);
      if (faultWorthy) {
        if (condition?.triggered) {
          // ONE fault observation per EPISODE, not per poll. This loop runs 15 conditions every 60 s;
          // recording each poll would make a single stuck symbol read as ~500 occurrences a day.
          const event = this.episodes.observe(faultCode, true);
          if (event === 'started') this.recordConditionFault(key, condition);
          // ⚠️ An ongoing episode still moves `lastSeen` (count untouched) — otherwise a fault that is
          // failing RIGHT NOW keeps the timestamp from when it started and ages into looking stale.
          else if (event === 'ongoing') this.touchConditionFault(key, condition);
        } else {
          // Clears the episode so a returning condition is counted again — see EpisodeTracker.
          this.episodes.observe(faultCode, false);
        }
      }

      if (condition?.triggered) {
        this.fireAlert(key, cfg, condition.title, condition.message, condition.severity || cfg.severity);
      }
    } catch (err) {
      this.logger.warn(`Trigger "${key}" evaluation failed: ${(err as Error).message}`);
    }
  }

  /**
   * Record a firing condition as a persistent fault — ONCE per episode (see `episodes` above).
   *
   * ⚠️ This is the second writer in the system (the first is `ProviderDegradationService`) and it
   * exists because a condition alert is already the app TELLING us something is wrong; until now that
   * knowledge lived only as an alert row that auto-dismisses after 3 days, so a fault that recurs
   * every week left no trace except a badge count. `TCS-ALERT-*` codes are stable across restarts,
   * so "this has happened 9 times" becomes answerable.
   *
   * Fire-and-forget: the alert path must not fail because the registry did, and the failure is
   * logged rather than swallowed.
   */
  /**
   * The fault code for a trigger key. ⚠️ ONE owner: `record` and `touch` must produce the SAME string
   * or a fault's history splits in two — the recurrence count would then be split across codes and
   * neither would be the truth.
   */
  private conditionFaultCode(key: string): string {
    return `TCS-ALERT-${key.toUpperCase().replace(/[^A-Z0-9]+/g, '-')}`;
  }

  /**
   * Move `lastSeen` for an episode that is still happening, without counting it again. Without this a
   * fault that is failing right now would keep the timestamp from when it began and read as stale.
   */
  private touchConditionFault(key: string, condition: { message: string }): void {
    if (!this.faults) return;
    void this.faults
      .touch(this.conditionFaultCode(key), { trigger: key, message: condition.message, at: new Date().toISOString() })
      .catch((err) => this.logger.debug(`Could not touch alert fault ${key}: ${(err as Error).message}`));
  }

  private recordConditionFault(
    key: string,
    condition: { title: string; message: string; severity?: AlertSeverity },
  ): void {
    if (!this.faults) return;
    const isAttention = this.ATTENTION_KEYS.has(key) || String(condition.severity) === 'critical';
    void this.faults
      .record({
        code: this.conditionFaultCode(key),
        // `fault.title` is varchar(200) and a trigger title carries the symbol and the numbers.
        title: String(condition.title).slice(0, 200),
        area: AlertTriggerService.FAULT_AREA[key] ?? 'api',
        severity: isAttention ? 'critical' : 'warning',
        evidence: { trigger: key, message: condition.message, severity: condition.severity, at: new Date().toISOString() },
      })
      .catch((err) => this.logger.debug(`Could not record alert fault ${key}: ${(err as Error).message}`));
  }

  // ── Trigger checks ──────────────────────────────────

  private async checkMt5Connection(): Promise<{ triggered: boolean; title: string; message: string; severity?: AlertSeverity } | null> {
    try {
      const brokers = await this.mt5Connection.getAllBrokerHealths();
      if (brokers.length === 0) {
        return { triggered: true, title: 'MT5 Bridge Unreachable', message: 'No MT5 broker bridges configured.' };
      }
      const down = brokers.filter((b) => !b.reachable || !b.health?.connected);

      /**
       * #984 — name the broker, and NEVER render a bare `?`.
       *
       * The message used `b.server`. That field is null when the bridge cannot be reached — and a
       * failed probe is EXACTLY when this alert fires, so the live alert read
       * `MT5 Bridge(s) Down: ? unreachable`, which cannot be acted on because it does not say
       * WHICH broker is down.
       *
       * `brokerId` comes from `MT5_ACTIVE_BROKERS` and is ALWAYS known, so it leads; the server
       * name is appended when available. This is the substance of #984 — its own words are
       * *"a single `mt5` bucket cannot answer 'is my second broker working?'"*
       */
      const label = (b: { brokerId: number; server?: string | null }) => {
        // ⚠️ MEASURED LIVE, 2026-09-25: when broker 3's bridge is STOPPED,
        // `getAllBrokerHealths()` reports `server: '?'` — a literal placeholder, NOT null. My first
        // version checked truthiness only, which would have rendered `broker 3 (?)`: it names the
        // broker (the point of #984) but still prints the meaningless mark, so it is only
        // half-fixed. The placeholder is treated as unknown here.
        const named = b.server && b.server !== '?' ? ` (${b.server})` : '';
        return `broker ${b.brokerId}${named}`;
      };

      if (down.length === brokers.length) {
        const servers = down.map(label).join(', ');
        return { triggered: true, title: 'All MT5 Bridges Disconnected', message: `${servers} not connected. Automated trading disabled.` };
      }
      if (down.length > 0) {
        const servers = down.map(label).join(', ');
        // ⚠️ TITLE MUST NOT CARRY THE COUNT (2026-09-23). The title is the collapse key for
        // `collapseOrCreateAlert()` — "1 MT5 Bridge(s) Down" and "2 MT5 Bridge(s) Down" were two
        // DIFFERENT keys for ONE condition, so the row fractured every time the number moved.
        // The counts stay in the message, where a human still reads them.
        //
        // ⚠️ AND THE MESSAGE MUST NAME THE CONSEQUENCE (2026-10-11). "broker 3 unreachable. Only
        // 1/2 active." was true and told the operator nothing about the 8 active bots it stranded.
        const stranded = await this.strandedRouting(down.map((b) => b.brokerId));
        const affected =
          stranded && stranded.botCount > 0
            ? ` Affected: ${stranded.botCount} active bot(s) routed via the unavailable broker(s) — ${stranded.symbols.join(', ')}.`
            : '';
        return { triggered: true, title: 'MT5 Bridge(s) Down', message: `${servers} unreachable. Only ${brokers.length - down.length}/${brokers.length} active.${affected}`, severity: 'warning' };
      }
      // ── "Account no longer available" with EVERY bridge healthy ─────────────────────────────
      // A route can point at a broker id that is not in `MT5_ACTIVE_BROKERS` at all — the slot the
      // bots were configured against was removed from the launcher, so NO bridge will ever answer
      // it. All bridges report healthy and every routed bot still cannot trade. Added 2026-10-11;
      // this is the purest form of "a bot assigned an account that is no longer available".
      const strandedRoutes = await this.strandedRouting([]);
      if (strandedRoutes && strandedRoutes.inactiveBrokerIds.length > 0 && strandedRoutes.botCount > 0) {
        return {
          triggered: true,
          title: 'MT5 Route(s) Target Inactive Broker',
          message:
            `route(s) for ${strandedRoutes.symbols.join(', ')} point at broker ` +
            `${strandedRoutes.inactiveBrokerIds.join(', ')}, which is not an active bridge. ` +
            `${strandedRoutes.botCount} active bot(s) cannot route orders there — activate the ` +
            `bridge (nest/.env MT5_ACTIVE_BROKERS) or re-select the broker.`,
          severity: 'warning',
        };
      }
      return { triggered: false, title: '', message: '' };
    } catch {
      return { triggered: true, title: 'MT5 Bridge Error', message: 'Failed to query MT5 bridge health.' };
    }
  }

  /**
   * strandedRouting() — which SYMBOLS, and how many ACTIVE BOTS, a set of unavailable brokers strands.
   *
   * WHY THIS EXISTS (2026-10-11). Broker 3's session died for ~24h (expired demo, `Terminal:
   * Authorization failed`) and the alert said only "broker 3 unreachable. Only 1/2 active." — a true
   * sentence that did not name a single consequence. Measured at the time: **8 active bots across 7
   * routed symbols** were unable to trade, and the operator's question ("are any BOTS affected?")
   * could not be answered from the alert. The message now carries the count and the symbols.
   *
   * TWO KINDS OF STRANDING, both computed here:
   *   1. a bridge that IS active but not connected (`downBrokerIds`), and
   *   2. a route that targets an id NOT in `MT5_ACTIVE_BROKERS` — the account was removed, so no
   *      bridge will ever answer it. This one fires with EVERY bridge healthy, which is why the
   *      caller checks it in its own branch.
   *
   * ⚠️ Bots WITHOUT an explicit route are NOT counted: they follow the primary broker, so a partial
   * outage does not strand them. Counting them would inflate the figure — a plausible number that
   * answers a different question, which is this repo's most repeated defect.
   *
   * `null` = the database was not readable — callers keep their original message rather than
   * printing a fabricated zero.
   */
  private async strandedRouting(
    downBrokerIds: number[],
  ): Promise<{ symbols: string[]; botCount: number; inactiveBrokerIds: number[] } | null> {
    const prisma = this.prisma as any;
    if (!prisma?.isAvailable) return null;
    try {
      const conn = this.mt5Connection as any;
      const activeIds: number[] =
        typeof conn?.getBrokerIds === 'function' ? conn.getBrokerIds() : [];
      const routes: Array<{ symbol: string; brokerId: number }> = await prisma.symbolRoute.findMany({
        where: { enabled: true, provider: 'mt5' },
        select: { symbol: true, brokerId: true },
      });
      // Empty `activeIds` means "no multi-broker registry" (single-bridge installs, unit tests) —
      // every route's brokerId IS the default bridge there, so nothing can be inactive.
      const inactiveBrokerIds = activeIds.length
        ? [...new Set(routes.map((r) => Number(r.brokerId)).filter((id) => !activeIds.includes(id)))]
        : [];
      const strandedIds = [...new Set([...downBrokerIds, ...inactiveBrokerIds])];
      if (strandedIds.length === 0) return { symbols: [], botCount: 0, inactiveBrokerIds };
      const symbols = [
        ...new Set(
          routes.filter((r) => strandedIds.includes(Number(r.brokerId))).map((r) => String(r.symbol)),
        ),
      ].sort();
      const botCount = symbols.length
        ? await prisma.tradingStrategy.count({ where: { active: true, symbol: { in: symbols } } })
        : 0;
      return { symbols, botCount, inactiveBrokerIds };
    } catch (err) {
      this.logger.warn(`stranded-routing lookup failed: ${(err as Error).message}`);
      return null;
    }
  }

  /**
   * #972/#1010 — NO BROKER CAN PLACE AN ORDER, while every bridge reports itself healthy.
   *
   * ⚠️ WHY THIS IS SEPARATE FROM `checkMt5Connection`, in its own words: a terminal can be
   * `connected: true` and still refuse every order because AutoTrading is switched off in the MT5
   * UI (`trade_allowed`) or because the whole API trade path is disabled (`tradeapi_disabled`).
   * Neither is visible from `connected`, so `mt5-disconnected` correctly stayed silent through the
   * measured outage of 2026-09-27 — both bridges were up the entire time and NOT ONE order could
   * be placed. That is the worst possible shape: every surface green, nothing executable.
   *
   * ⚠️ `null` MEANS UNKNOWN, NOT OFF. `tradeAllowed` is null only when the bridge could not read
   * `terminal_info()` at all. Reporting a fault on an unreadable poll would be the same defect in
   * the opposite direction — absence of information published as a definite value — so an unknown
   * flag is skipped, and only a definite `false` triggers.
   *
   * ⚠️ THIS ANSWERS "CAN ANY BROKER TRADE", NOT "CAN THIS BROKER TRADE". The partial case — one
   * bridge refuses everything while another works — is `checkBrokerTradeDisabled()` (#1313).
   * Do not merge them: this one means trading is IMPOSSIBLE, and that word is false when a second
   * account is filling orders.
   */
  private async checkTradeDisabled(): Promise<{ triggered: boolean; title: string; message: string; severity?: AlertSeverity } | null> {
    try {
      const brokers = await this.mt5Connection.getAllBrokerHealths();
      if (brokers.length === 0) return null; // nothing configured — not this trigger's business

      const connected = brokers.filter((b: any) => b.health?.connected);
      // No bridge up at all is `mt5-disconnected`'s case; do not double-report it here.
      if (connected.length === 0) return null;

      const canTrade = (b: any) =>
        b.health?.tradeAllowed === true && b.health?.tradeapiDisabled !== true;
      // ⚠️ A DEFINITE block. This predicate is the fix for a bug my own canary caught: my first
      // version triggered purely on `!some(canTrade)`, and `canTrade` is FALSE for an UNKNOWN flag
      // (`null === true` is false) — so two unreadable bridges rendered as "trading is off". That is
      // the exact defect this file's docblock says must not happen, written by me, and only the
      // silent-direction test found it. Triggering now additionally requires a positive statement
      // that something is blocked.
      const definitelyBlocked = (b: any) =>
        b.health?.tradeAllowed === false || b.health?.tradeapiDisabled === true;

      if (connected.some(canTrade)) {
        // Trading is possible again. No throttle to clear here — `NotificationService` decides
        // delivery from the project's stored preferences, not from a counter this class owns.
        return { triggered: false, title: '', message: '' };
      }
      if (!connected.some(definitelyBlocked)) {
        // Nothing can trade, but nothing SAID it cannot either — every flag is unknown. Cannot
        // judge is not a fault, so this stays silent rather than raising a false alarm.
        return { triggered: false, title: '', message: '' };
      }

      // ⚠️ Every remaining candidate reported a DEFINITE block. Distinguish the two flags, because
      // they need different actions: one is a button in the terminal, the other is an API setting.
      const reasons = connected.map((b: any) => {
        const parts: string[] = [];
        if (b.health?.tradeAllowed === false) parts.push('AutoTrading off');
        if (b.health?.tradeapiDisabled === true) parts.push('API trade path disabled');
        const why = parts.length ? parts.join(' + ') : 'no broker permits trading';
        return `broker ${b.brokerId} (${b.server ?? '?'}): ${why}`;
      });

      return {
        triggered: true,
        title: 'Algo Trading Is OFF — no order can be placed',
        message:
          `${reasons.join('; ')}. Every bridge is CONNECTED, so nothing else will report this. ` +
          `Enable AutoTrading in each MT5 terminal to resume.`,
      };
    } catch (err) {
      // Cannot read the state — that is not evidence trading is off, so it does not trigger.
      this.logger.warn(`trade-disabled check failed: ${(err as Error).message}`);
      return null;
    }
  }

  /**
   * #1313 — ONE bridge is connected and refuses EVERY order, while another can trade.
   *
   * ⚠️ WHY `checkTradeDisabled()` CANNOT ANSWER THIS. Its predicate is `connected.some(canTrade)` —
   * a true answer means "trading is possible", which is correct for its own question and silent for
   * this one. Measured 2026-11-19: broker 3's terminal had AutoTrading off and every order routed to
   * it was refused `retcode 10027`, while broker 2 traded normally. Nothing anywhere said so.
   *
   * THE THREE STATES, and the two that stay quiet:
   *   all blocked  → `trade-disabled` fires; THIS ONE stays quiet (one cause, one alert)
   *   some blocked → this fires, naming each blocked broker and its account
   *   none blocked → quiet
   *
   * ⚠️ A `null` flag is NOT a block. `tradeAllowed` is null only when the bridge could not read
   * `terminal_info()`, and publishing an unreadable poll as a definite fault is the defect this
   * module exists to avoid — in the opposite direction.
   */
  private async checkBrokerTradeDisabled(): Promise<{ triggered: boolean; title: string; message: string; severity?: AlertSeverity } | null> {
    try {
      const brokers = await this.mt5Connection.getAllBrokerHealths();
      if (!Array.isArray(brokers) || brokers.length === 0) return null; // nothing configured

      const connected = brokers.filter((b: any) => b.health?.connected);
      if (connected.length === 0) return null; // `mt5-disconnected` owns that case

      const blocked = (b: any) =>
        b.health?.tradeAllowed === false || b.health?.tradeapiDisabled === true;
      const canTrade = (b: any) =>
        b.health?.tradeAllowed === true && b.health?.tradeapiDisabled !== true;

      const dead = connected.filter(blocked);
      // No definite block, or no survivor to route around it — the all-or-nothing key owns that.
      if (dead.length === 0 || !connected.some(canTrade)) return { triggered: false, title: '', message: '' };

      // ⚠️ STABLE TITLE — it is the alert's identity in a list and a notification body. The broker
      // ids go in the MESSAGE, because a title that changes with the broker count splits one
      // recurring fault into several rows.
      const detail = dead.map((b: any) => {
        const parts: string[] = [];
        if (b.health?.tradeAllowed === false) parts.push('AutoTrading off');
        if (b.health?.tradeapiDisabled === true) parts.push('API trade path disabled');
        const account = b.health?.account ? `, account ${b.health.account}` : '';
        return `broker ${b.brokerId} (${b.server ?? '?'}${account}): ${parts.join(' + ')}`;
      });

      return {
        triggered: true,
        title: 'A Broker Cannot Trade — its orders will be refused',
        message:
          `${detail.join('; ')}. The bridge reports CONNECTED, and another broker can trade, so ` +
          `nothing else reports this. Every bot routed to the blocked broker above is dead until ` +
          `AutoTrading is switched on in that MT5 terminal.`,
      };
    } catch (err) {
      // Cannot read the state — that is not evidence a broker is blocked, so it does not trigger.
      this.logger.warn(`broker-trade-disabled check failed: ${(err as Error).message}`);
      return null;
    }
  }

  private async checkProviderHealth(): Promise<{ triggered: boolean; title: string; message: string; severity?: AlertSeverity } | null> {
    try {
      const res = await this.httpGet('http://localhost:3201/api/providers/health');
      const data = JSON.parse(res);
      const degraded = Array.isArray(data) ? data.filter((p: any) => p.status === 'degraded' || p.status === 'failed') : [];
      if (degraded.length > 0) {
        const names = degraded.map((p: any) => p.name || p.id).join(', ');
        // ⚠️ STABLE TITLE — see the note on the MT5 title above. `${degraded.length} Provider(s)`
        // was a collapse key that changed whenever the set of degraded providers changed size.
        return { triggered: true, title: 'Provider(s) Degraded', message: `${degraded.length} degraded: ${names} — scoring may be affected.`, severity: degraded.some((p: any) => p.status === 'failed') ? 'critical' : 'warning' };
      }
      return { triggered: false, title: '', message: '' };
    } catch {
      return null; // API unavailable — don't fire alert
    }
  }

  /**
   * checkDataStaleness() — is our market data stale? (#1067)
   *
   * ⚠️ WHAT THIS USED TO DO, AND WHY IT WAS A TRADING DEFECT. It ran:
   *
   *     const staleCount = await this.prisma.marketBar.count({
   *       where: { timestamp: { lt: threshold } },
   *     });
   *     if (staleCount > 0) { …fire… }
   *
   * That counts EVERY bar older than the threshold — the whole historical table — and fires when
   * the count is greater than zero. Measured 2026-10-02: `marketbar` holds **1,009,146** rows and
   * **995,489** are older than 5 minutes, so the alert fired on **98.6% of the table, every poll,
   * forever**. It was **structurally incapable of being false** and had fired **×2,621**.
   *
   * ⚠️ The cost is not the noise. Staleness is the failure that makes SCORING ACT ON STALE PRICES,
   * and this was the only thing watching for it. A guard that always fires carries no information:
   * a dead feed at 03:00 looked exactly like a working feed, because both produced the same alert.
   *
   * The question is now **"is the NEWEST bar for a symbol we are actually trading older than the
   * threshold?"** — which is what staleness means. History is supposed to be old.
   *
   * ⚠️ SCOPED TO ACTIVELY-BOTTED SYMBOLS ON PURPOSE. Judging every symbol in `marketbar` would
   * reproduce the same defect in a subtler form: a delisted ticker, or one whose feed we dropped
   * long ago, has a permanently stale newest bar, so the alert would be permanently true again.
   * `stalenessReport()` also reports symbols with NO bars as **cannot-judge**, never as stale — a
   * bot subscribed this morning must not alert.
   */
  private async checkDataStaleness(cfg: TriggerConfig): Promise<{ triggered: boolean; title: string; message: string } | null> {
    if (!this.prisma.isAvailable) return null;
    try {
      const thresholdMinutes = Math.round((cfg.threshold || 300) / 60);

      // Which symbols would we ACT on? A stale bar only matters where a bot can trade.
      const bots = await this.prisma.tradingStrategy.findMany({
        where: { active: true },
        select: { symbol: true },
      });
      const traded = [...new Set(bots.map((b: any) => String(b.symbol || '').toUpperCase()).filter(Boolean))];
      if (!traded.length) return { triggered: false, title: '', message: '' };

      const symbols = await this.prisma.symbol.findMany({
        where: { ticker: { in: traded } },
        select: { id: true, ticker: true },
      });
      if (!symbols.length) return { triggered: false, title: '', message: '' };

      // Newest bar per symbol AND timeframe, in ONE query — not one query per symbol.
      //
      // ⚠️ THE TIMEFRAME IS NOT DECORATION. A flat threshold cannot work: a bar exists only once it
      // has CLOSED, so a symbol is legitimately up to one whole interval behind before anything is
      // wrong. Measured 2026-10-02, newest-bar age for actively-botted symbols: 5m -> 7 min,
      // 1h -> 64 min, 1d -> 1422 min. A 5-minute threshold therefore sat BELOW the normal floor of
      // every timeframe in use and would have fired permanently, reproducing the exact defect being
      // fixed. `stalenessReport` scales the allowance by 2 x the interval.
      const latest = await this.prisma.marketBar.groupBy({
        by: ['symbolId', 'timeframe'],
        where: { symbolId: { in: symbols.map((s: any) => s.id) } },
        _max: { timestamp: true },
      });

      // Per symbol, judge on its FINEST available timeframe — the one that updates most often. If
      // the fastest bar is current the symbol is current; if it has stopped, that is the signal.
      const finestById = new Map<string, { latest: Date | null; intervalMinutes: number }>();
      for (const r of latest as any[]) {
        const id = String(r.symbolId);
        const ms = BAR_LENGTH_MS[String(r.timeframe)];
        if (!ms) continue;
        const iv = ms / 60_000;
        const prev = finestById.get(id);
        if (!prev || iv < prev.intervalMinutes) {
          finestById.set(id, { latest: r._max?.timestamp ?? null, intervalMinutes: iv });
        }
      }

      const report = stalenessReport(
        symbols.map((s: any) => {
          const f = finestById.get(String(s.id));
          return {
            symbol: String(s.ticker),
            latest: f?.latest ?? null,
            intervalMinutes: f?.intervalMinutes,
          };
        }),
        thresholdMinutes,
        new Date(),
      );

      if (report.stale.length) {
        return {
          triggered: true,
          title: 'Market Data Stale',
          message: stalenessMessage(report, thresholdMinutes),
        };
      }
      return { triggered: false, title: '', message: '' };
    } catch { return null; }
  }

  /**
   * checkPositionPnl() — every position past the P&L threshold (#1068).
   *
   * ⚠️ WHAT THIS USED TO DO. It looped the open positions and **returned on the FIRST match**:
   *
   *     for (const pos of positions) {
   *       if (pnlPct > thresholdPct) return { title: `${pos.symbol} P&L Alert`, … };
   *     }
   *
   * Measured 2026-10-02: one permanently-loss-making position (R3NK, −34.8%) always occupied that
   * first slot, so the alert fired **872 times in two hours — every one naming R3NK**, and the other
   * eight open positions could not be reported at all. The channel was not noisy, it was CONSUMED.
   *
   * ⚠️ AND THE TITLE WAS THE OTHER HALF. `"${symbol} P&L Alert"` makes the collapse key PER SYMBOL,
   * so each breach became its own permanent row instead of one row reporting the state. The title is
   * now STABLE and the message names every breach, worst first.
   *
   * ⚠️ THIS IS NOT TUNED FOR OUR BOOK. Nothing here compensates for our data — a fresh install with
   * one position or ten gets the same rule: report them all. The old behaviour was simply wrong; it
   * was merely most visible on us because we hold one outsized loser.
   */
  private async checkPositionPnl(cfg: TriggerConfig): Promise<{ triggered: boolean; title: string; message: string; severity?: AlertSeverity } | null> {
    if (!this.prisma.isAvailable) return null;
    try {
      const positions = await this.prisma.position.findMany({ where: { pnl: { not: null } } });
      const thresholdPct = cfg.threshold || 5;

      const breaches = pnlBreaches(
        positions.map((p: any) => ({
          symbol: String(p.symbol),
          side: p.side,
          avgPrice: Number(p.avgPrice),
          currentPrice: p.currentPrice == null ? null : Number(p.currentPrice),
          pnl: p.pnl == null ? null : Number(p.pnl),
        })),
        thresholdPct,
      );

      if (!breaches.length) return { triggered: false, title: '', message: '' };

      // Severity follows the WORST breach, so a book of small losses does not read as critical
      // and one large one does.
      const worst = worstBreach(breaches)!;
      const severity: AlertSeverity = worst.movePct < 0 ? (Math.abs(worst.movePct) > 25 ? 'critical' : 'warning') : 'info';

      return {
        triggered: true,
        title: 'Position P&L Alert',
        message: pnlAlertMessage(breaches),
        severity,
      };
    } catch { return null; }
  }

  private async checkSwapAccrual(cfg: TriggerConfig): Promise<{ triggered: boolean; title: string; message: string } | null> {
    if (!this.prisma.isAvailable) return null;
    try {
      const positions = await this.prisma.position.findMany({ where: { provider: 'mt5' } });
      let totalSwap = 0;
      for (const pos of positions) {
        // Approximate swap from stored data — real implementation would query MT5
        totalSwap += 0;
      }
      if (totalSwap > (cfg.threshold || 1)) {
        return { triggered: true, title: 'Swap Cost Alert', message: `Daily swap costs estimated at $${totalSwap.toFixed(2)}.` };
      }
      return { triggered: false, title: '', message: '' };
    } catch { return null; }
  }

  private async checkMarginUtilization(cfg: TriggerConfig): Promise<{ triggered: boolean; title: string; message: string; severity?: AlertSeverity } | null> {
    try {
      const acc = await this.mt5Connection.getAccountInfo();
      if (!acc) return null;
      if (acc.margin && acc.equity) {
        const utilPct = (acc.margin / acc.equity) * 100;
        if (utilPct > (cfg.threshold || 50)) {
          return { triggered: true, title: 'Margin Utilization High', message: `Margin at ${utilPct.toFixed(1)}% of equity (threshold: ${cfg.threshold}%).`, severity: utilPct > 80 ? 'critical' : 'high' };
        }
      }
      return { triggered: false, title: '', message: '' };
    } catch { return null; }
  }

  private async checkMarketClose(cfg: TriggerConfig): Promise<{ triggered: boolean; title: string; message: string } | null> {
    const status = this.calendar.getMarketStatus('US');
    if (!status.isOpen && status.status === 'pre-market') {
      // Market hasn't opened yet — no close alert needed
      return { triggered: false, title: '', message: '' };
    }
    if (status.minutesUntilClose != null && status.minutesUntilClose > 0 && status.minutesUntilClose < (cfg.threshold || 30)) {
      const label = status.holidayName ? `${status.holidayName} (Early Close)` : 'US Session';
      return {
        triggered: true,
        title: `${label} Closing Soon`,
        message: `US market closes in ${status.minutesUntilClose} minutes${status.holidayName ? ` (${status.holidayName})` : ''}.`,
      };
    }
    return { triggered: false, title: '', message: '' };
  }

  /**
   * weekend-gap-risk — counts positions a WEEKEND GAP can actually hurt.
   *
   * ⚠️ This used to report `position.length` — every row, with no concept of what a position is
   * FOR. On Friday 2026-09-18 that produced:
   *
   *     "26 position(s) open going into weekend. Consider flattening or tightening stops."
   *
   * Measured: 5 were MT5 CFD positions opened within 30 hours (genuine gap risk) and **21 were
   * Trading212 equity holdings**, the oldest opened 25 July, aggregate −996 and held deliberately.
   * "Consider flattening" applied to a long-term holding is the opposite of the correct advice,
   * and because it repeats every Friday it trains the reader to ignore the alert entirely.
   *
   * The fix is not a filter on `provider` — that would hard-code today's two brokers into a
   * heuristic and silently mis-handle a third. Intent is resolved by `position-intent.ts`, where
   * the provider defaults are declared and labelled as inference, and where an unknown provider
   * becomes a QUESTION rather than either a nag or a silent omission.
   */
  private async checkWeekendGapRisk(cfg: TriggerConfig): Promise<{ triggered: boolean; title: string; message: string } | null> {
    const now = new Date();
    const day = now.getUTCDay();
    // Friday check
    if (day !== 5) return { triggered: false, title: '', message: '' };
    if (!this.prisma.isAvailable) return null;
    try {
      const positions = await this.prisma.position.findMany();
      if (positions.length === 0) return { triggered: false, title: '', message: '' };

      const overrides = await this.loadIntentOverrides();
      const { exposed, held, needingDecision } = summariseExposure(positions, overrides);

      if (exposed.length === 0) {
        // No gap-exposed position. Not an alert — and specifically NOT the old behaviour of
        // reporting the whole ledger. Returning `triggered:false` here is what stops the Friday
        // noise; the held/unknown counts are stated below so their absence is not mistaken for
        // the check having failed to run ("fine" must not look like "cannot judge").
        if (needingDecision.length > 0) {
          return {
            triggered: true,
            title: 'Position Intent Unconfirmed',
            message:
              `No gap-exposed positions. ${needingDecision.length} position(s) on a provider with ` +
              `no declared intent (${needingDecision.map((p) => p.symbol).join(', ')}) — the app will ` +
              'not decide these for you. Set an intent to include them in risk checks.',
          };
        }
        return { triggered: false, title: '', message: '' };
      }

      const byProvider = new Map<string, number>();
      for (const p of exposed) byProvider.set(p.provider, (byProvider.get(p.provider) || 0) + 1);
      const breakdown = [...byProvider.entries()].map(([k, v]) => `${v} ${k}`).join(', ');

      return {
        triggered: true,
        title: 'Weekend Gap Risk',
        message:
          `${exposed.length} gap-exposed position(s) open going into weekend (${breakdown}). ` +
          `Consider flattening or tightening stops. ${held.length} long-term holding(s) are ` +
          'excluded by intent.' +
          (needingDecision.length > 0
            ? ` ${needingDecision.length} further position(s) are unclassified and were NOT ` +
              'assessed — set an intent to include them.'
            : ''),
      };
    } catch { return null; }
  }

  /**
   * Reads per-position intent overrides into the map `position-intent.ts` expects.
   *
   * ⚠️ A read FAILURE must not look like "no overrides". With an empty map every position falls
   * back to its provider default — for `trading212` that is `long-term`, i.e. a database hiccup
   * would silently EXEMPT the account's holdings from the alert. The failure is therefore logged
   * and rethrown so `checkWeekendGapRisk` returns null (cannot judge) rather than a clean pass.
   */
  private async loadIntentOverrides(): Promise<Map<string, PositionIntent>> {
    const rows = await this.prisma.positionIntentSetting.findMany();
    const map = new Map<string, PositionIntent>();
    for (const r of rows) {
      const parsed = parseIntent(r.intent);
      if (parsed) map.set(overrideKey(r.provider, r.symbol), parsed);
      else this.logger.warn(`position_intent row ${r.provider}/${r.symbol} has unreadable intent "${r.intent}" — ignored`);
    }
    return map;
  }

  private async checkEarningsProximity(cfg: TriggerConfig): Promise<{ triggered: boolean; title: string; message: string } | null> {
    if (!this.prisma.isAvailable) return null;
    try {
      const threshold = new Date(Date.now() + (cfg.threshold || 24) * 3600 * 1000);
      const upcoming = await this.prisma.earningsEvent.findMany({
        where: { reportDate: { lte: threshold, gte: new Date() } },
        take: 5,
      });
      if (upcoming.length > 0) {
        const symbols = [...new Set(upcoming.map(e => e.symbol))].slice(0, 3).join(', ');
        return { triggered: true, title: 'Earnings Events Approaching', message: `${upcoming.length} earnings event(s) in next ${cfg.threshold}h: ${symbols}...` };
      }
      return { triggered: false, title: '', message: '' };
    } catch { return null; }
  }

  /**
   * Bridge clock-offset telemetry (#750).
   *
   * WHY THIS ALERT EXISTS
   * ---------------------
   * The MT5 bridge measures the broker's server-clock offset (+3h on MetaQuotes-Demo)
   * and subtracts it in `utc_iso()`, so every MT5-sourced timestamp is true UTC. Two
   * failure modes are silent and expensive, and both look like healthy data:
   *
   *  1. **The telemetry is gone.** A bridge build from before #750 (or a rollback)
   *     stamps raw server-clock epochs as UTC, so every bar lands ~3h in the FUTURE.
   *     `computeMarketStatus` then computes a negative `ageMs`, which can never exceed
   *     the staleness threshold — the tradability gate fails OPEN and a stale or
   *     weekend feed reads as tradable. Nothing else in the app complains; scores
   *     still compute, they just describe the wrong moment.
   *  2. **The offset is implausible.** A broken measurement applies a nonsense
   *     conversion to every timestamp. Real broker offsets are within ±14h.
   *
   * Only evaluated while a bridge is reachable AND connected — an unreachable bridge is
   * already covered by `mt5-disconnected`, and firing both would be noise.
   *
   * `cfg.threshold` is in HOURS. This is intentionally an in-app alert rather than a
   * silent log line: the pre-#750 failure survived for weeks because nothing surfaced it.
   */
  private async checkBridgeClockSkew(cfg: TriggerConfig): Promise<{ triggered: boolean; title: string; message: string; severity?: AlertSeverity } | null> {
    try {
      const brokers = await this.mt5Connection.getAllBrokerHealths();
      const live = brokers.filter((b) => b.reachable && b.health?.connected);
      if (live.length === 0) return { triggered: false, title: '', message: '' };

      const missing = live.filter((b) => typeof b.health?.serverUtcOffsetSeconds !== 'number');
      if (missing.length > 0) {
        const servers = missing.map((b) => b.server || `broker ${b.brokerId}`).join(', ');
        return {
          triggered: true,
          title: 'MT5 Clock-Offset Telemetry Missing',
          message: `${servers}: /health reports no serverUtcOffsetSeconds, so the bridge is stamping broker SERVER time as UTC again (pre-#750 build). Timestamps will run ~3h ahead and the market-status gate will fail open. Redeploy scripts/mt5-bridge/mt5_bridge_v2.py.`,
          severity: 'critical',
        };
      }

      const limitHours = cfg.threshold ?? 14;
      const implausible = live.filter((b) => Math.abs(b.health!.serverUtcOffsetSeconds!) > limitHours * 3600);
      if (implausible.length > 0) {
        const detail = implausible
          .map((b) => `${b.server || `broker ${b.brokerId}`} ${(b.health!.serverUtcOffsetSeconds! / 3600).toFixed(2)}h`)
          .join(', ');
        return {
          triggered: true,
          title: 'MT5 Clock-Offset Implausible',
          message: `Measured server-clock offset beyond ±${limitHours}h: ${detail}. Every MT5-sourced timestamp is being shifted by a suspect offset — check GET :5000/health.`,
          severity: 'high',
        };
      }

      return { triggered: false, title: '', message: '' };
    } catch {
      return null; // bridge health unavailable — mt5-disconnected covers this case
    }
  }

  // ── Helpers ─────────────────────────────────────────

  /**
   * checkSymbolSilent() — A SYMBOL THAT IS BEING SCORED AND NEVER TRADES (#946).
   *
   * ---------------------------------------------------------------------------------
   * WHY THIS TRIGGER EXISTS
   * ---------------------------------------------------------------------------------
   * ⚠️ VOCABULARY, because getting it wrong here is how it drifts into the code:
   *   a PROTOCOL scores a symbol. A BOT consumes the score and decides whether to trade.
   *   Bots do not score. `score` rows are written per (symbol, protocol) — never per bot —
   *   so every count in this method is a count for the SYMBOL, not for any one bot.
   *
   * Measured 2026-09-22: five USD majors (AUDUSD, EURUSD, GBPUSD, USDCAD, USDCHF) each had
   * an `active=1` auto bot, live prices and live bars, and their SYMBOLS produced **no score,
   * no decision and no trade for a week** — because nothing had assigned them a protocol, so
   * no protocol was scoring them. No error was raised anywhere. the only reason it was found is that the brief asked why nothing was
   * trading.
   *
   * VIX is the second instance: its SYMBOL was scored 5–190 times a day by its protocols, and
   * its trades were refused 82 times in 24h with `price is 0 (no quote for VIX)`. Again: no
   * alert, no error surface — just a log line and a silent symbol.
   *
   * ⚠️ THIS IS A SYMPTOM TRIGGER, DELIBERATELY. It does not care WHY a symbol is silent.
   * The two known instances have *different* causes (a missing assignment vs a quote
   * resolved against the wrong bridge), and neither cause would have been expressible as a
   * check when this was written. A cause trigger would need the theory to be right; this one
   * fires on the observable outcome instead, which is the property that makes it worth having.
   *
   * ---------------------------------------------------------------------------------
   * WHY THE BLOCK REASON IS IN THE MESSAGE
   * ---------------------------------------------------------------------------------
   * `scores but never executes` is a symptom; the operator needs the NEXT STEP. So the
   * trigger carries the dominant BLOCKED reason for each symbol — the difference between
   * "VIX is silent" (unactionable) and "VIX refused 82× on price is 0" (a lead).
   *
   * ⚠️ ONE ALERT FOR ALL SILENT SYMBOLS, not one each. The cooldown in fireAlert() is keyed
   * per TRIGGER, so per-symbol alerts would collide and only the first would survive — and
   * five single-symbol alerts is how an alert channel stops being read. One alert listing
   * them is both cheaper and more complete.
   */
  private async checkSymbolSilent(
    cfg: TriggerConfig,
  ): Promise<{ triggered: boolean; title: string; message: string; severity?: AlertSeverity } | null> {
    try {
      const minScores = cfg.threshold ?? 20;

      // Only symbols the app is actually TRYING to trade. A manual-mode bot never
      // executes by design, and alerting on it would be a false positive on day one.
      // NOTE: this selects the SYMBOLS that have an active bot. The counts below are the
      // symbol's, not the bot's — a symbol may carry up to four bots and still have one
      // shared score series.
      const bots = await this.prisma.tradingStrategy.findMany({
        where: { active: true, mode: { not: 'manual' } },
        select: { symbol: true },
      });
      const botSymbols = [...new Set(bots.map((b) => String(b.symbol || '').toUpperCase()).filter(Boolean))];
      if (botSymbols.length === 0) return { triggered: false, title: '', message: '' };

      // ⚠️ UTC_TIMESTAMP(), not NOW(). `score.timestamp` and `decision_log.timestamp` are
      // stored in UTC while the MySQL session runs in local time (BST here), so a window
      // built from NOW() is an hour out and silently reports nothing. Cost an hour of
      // misreading on 2026-09-22 before it was spotted.
      //
      // 🛑 THE `24 HOUR` PREDICATE IS NOT THE WINDOW THIS COUNT ACTUALLY SEES (#1245 follow-up,
      // measured 2026-11-18). `score` is throttled to 100 rows per (symbol, protocol), which an
      // actively-scored pair reaches in about **4.2–4.4 HOURS**. So `COUNT(*) … INTERVAL 24 HOUR`
      // returns a FOUR-HOUR count while looking like a day's, and the message then told the operator
      // "Scored 20+ times in 24h" — a claim about a window that was never measured. Measured the same
      // day: `score` held 4.4 h for the live pairs while `decision_log` held **41 days**, so the two
      // halves of this comparison were never on the same basis either.
      //
      // ⚠️ THE THRESHOLD IS UNCHANGED. Only the BASIS is now measured and stated, via
      // `coverage` below — 26 symbols were firing with the misleading wording.
      const scores = await this.prisma.$queryRawUnsafe<Array<{ sym: string; n: bigint }>>(
        `SELECT UPPER(s.ticker) sym, COUNT(*) n
           FROM score sc JOIN symbol s ON s.id = sc.symbolId
          WHERE sc.timestamp >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 24 HOUR)
          GROUP BY UPPER(s.ticker)`,
      );
      // What span did those counts really cover? This is the measurement the message needs.
      const scoreWindow = await this.prisma.$queryRawUnsafe<Array<{ from: Date | null; to: Date | null }>>(
        `SELECT MIN(timestamp) \`from\`, MAX(timestamp) \`to\` FROM score
          WHERE timestamp >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 24 HOUR)`,
      );
      const winFrom = scoreWindow[0]?.from ? new Date(scoreWindow[0].from as unknown as string).getTime() : null;
      const winTo = scoreWindow[0]?.to ? new Date(scoreWindow[0].to as unknown as string).getTime() : null;
      const scoreWindowHours = scoreWindowHoursBetween(
        winFrom === null ? null : new Date(winFrom),
        winTo === null ? null : new Date(winTo),
      );
      const executed = await this.prisma.$queryRawUnsafe<Array<{ sym: string; n: bigint }>>(
        `SELECT UPPER(symbol) sym, COUNT(*) n FROM decision_log
          WHERE decision = 'EXECUTED' AND timestamp >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 24 HOUR)
          GROUP BY UPPER(symbol)`,
      );
      const blocked = await this.prisma.$queryRawUnsafe<Array<{ sym: string; n: bigint; reason: string }>>(
        `SELECT UPPER(symbol) sym, COUNT(*) n, MIN(LEFT(reason, 120)) reason FROM decision_log
          WHERE decision = 'BLOCKED' AND timestamp >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 24 HOUR)
          GROUP BY UPPER(symbol)`,
      );
      // ── WHICH STAGE STOPPED IT (#1318, measured 2026-12-01) ────────────────────────────────────
      // `updatedAt`, not `createdAt`: a live entry keeps its original `createdAt` while every
      // re-signal refreshes `updatedAt`, so the older column answers "when did this pair first
      // signal" and would report a currently-firing symbol as silent. Measured case — EURUSD had
      // 1,410 scores and ZERO queue rows in the window, and the alert told it its path was broken.
      // Nothing was ever put on the path, so nothing could break.
      const queuedRows = await this.prisma.$queryRawUnsafe<Array<{ sym: string; n: bigint }>>(
        `SELECT UPPER(symbol) sym, COUNT(*) n FROM strategy_signal_queue
          WHERE updatedAt >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 24 HOUR)
          GROUP BY UPPER(symbol)`,
      );

      const toMap = <T extends { sym: string }>(rows: T[]) =>
        Object.fromEntries(rows.map((r) => [String(r.sym).toUpperCase(), r]));
      const S = toMap(scores);
      const E = toMap(executed);
      const B = toMap(blocked);
      const Q = toMap(queuedRows);

      // ⚠️ THE BLIND SPOT, MADE COUNTABLE (#1245 follow-up). This trigger can only judge a symbol it
      // can SEE, and the score window is ~4.4 h (the per-pair throttle). A symbol that stopped being
      // scored more than that ago has no row in `S`, so it is neither silent nor healthy — it is
      // UNASSESSED, and silence about it is indistinguishable from "fine".
      //
      // ⚠️ NO EXTRA QUERY: `S` is already in memory, so this is a count over a map.
      // ⚠️ REPORTED ONLY WHEN NON-ZERO. Measured 2026-11-18: 0 of 37 bot symbols were unassessed, so
      // printing a permanent "0 could not be assessed" would be noise on an alert already re-seen 819
      // times. It appears the moment it means something, which is the only time it is useful.
      const unassessed = botSymbols.filter((sym) => !S[sym]).length;

      const silent = botSymbols
        .map((sym) => ({
          sym,
          scores: Number(S[sym]?.n ?? 0),
          executed: Number(E[sym]?.n ?? 0),
          blocked: Number(B[sym]?.n ?? 0),
          reason: B[sym]?.reason ?? null,
          queued: Number(Q[sym]?.n ?? 0),
        }))
        .filter((x) => x.scores >= minScores && x.executed === 0)
        .sort((a, b) => b.scores - a.scores);

      if (silent.length === 0) return { triggered: false, title: '', message: '' };

      // ⚠️ THE STAGE DECIDES THE SENTENCE (#1318). "Never signalled" and "enqueued and stopped" are
      // different diagnoses; the previous wording explained BOTH as "a broken PATH", which the queue
      // count disproves for the first group. `summariseSilentSymbols()` owns the distinction.
      const summary = summariseSilentSymbols(silent);
      const detail = silent.slice(0, 6).map(silentSymbolLine).join('; ');

      return {
        triggered: true,
        // ⚠️ STABLE TITLE — `${silent.length} Symbol(s)…` fractured into separate rows for 8, 9 and
        // 10 silent symbols (all one condition). The count is in the message below.
        title: 'Symbols Scoring But Never Trading',
        message:
          // ⚠️ THE BASIS IS MEASURED, NOT ASSUMED. The counts come from `score`, which keeps ~4
          // hours; the zero-execution half comes from `decision_log`, which keeps weeks. Saying
          // "in 24h" for both was a claim about a window nobody measured.
          (scoreWindowHours > 0
            ? `Scored ${minScores}+ times within the last ${scoreWindowHours}h (all the score history there is) `
            : `Scored ${minScores}+ times `) +
          `and produced ZERO executions in 24h: ${detail}` +
          (silent.length > 6 ? `; +${silent.length - 6} more` : '') +
          (summary.conclusion ? ` ${summary.conclusion}` : '') +
          (scoreWindowHours > 0 && scoreWindowHours < 20
            ? ' ⚠️ The score window is shorter than the execution window because the score table is throttled' +
              ' per pair — a symbol that stopped scoring more than that ago cannot appear here at all.'
            : '') +
          // ⚠️ ONLY WHEN NON-ZERO, AND NEVER A TRIGGER BY ITSELF. A closed market scores nothing, so
          // "N symbols could not be assessed" would fire every weekend if it were a condition of its
          // own — the false-positive machine #1247 was about. It rides along with a finding that
          // already exists, and says what this alert could not look at.
          (unassessed > 0
            ? ` ⚠️ ${unassessed} bot symbol(s) produced no scores at all in that window and could not be assessed either way.`
            : ''),
        // `warning` only when something reached the path and stopped; `info` when every silent
        // symbol simply never cleared its bar.
        severity: summary.severity as AlertSeverity,
      };
    } catch (err) {
      // An unreadable count must NOT read as "no silent symbols" — that is the defect this
      // whole trigger exists to catch, pointed the other way. Surface it as a trigger.
      return {
        triggered: true,
        title: 'Symbol-silent check could not run',
        message: `The silent-symbol probe failed: ${(err as Error).message}. Absence of this alert cannot be taken as evidence that every symbol is trading.`,
        severity: 'high' as AlertSeverity,
      };
    }
  }

  /**
   * checkRiskCapBreach() — a risk cap has been refusing orders for a while (#1086).
   *
   * ⚠️ IT READS THE RECORDED REFUSAL, IT DOES NOT RE-DERIVE THE NUMBER.
   *
   * The alternative — recomputing the day's realised P&L, or the book's at-risk figure, inside this
   * module — would be a SECOND implementation of a money calculation. Both caps already write a
   * refusal into `decision_log` carrying the cap, the figure and the accountable positions:
   *
   *     Daily loss $178.02 exceeds risk.maxDailyLoss ($100)
   *     Portfolio at risk 18.1% exceeds risk.maxPortfolioRisk 15% — #152730169965 AMZN |entry−SL|…
   *
   * That row IS the evidence, and it is the same row an operator would grep for. Reading it means
   * the alert cannot disagree with the gate that produced it, and it needs no settings access, no
   * account read and no position fetch.
   *
   * ⚠️ WHAT THIS CANNOT SEE, STATED: it fires only when something TRIED to trade. A breached cap
   * with no signals arriving produces no rows and therefore no alert. That is the honest boundary —
   * with nothing attempting entries there is nothing being locked out — and it is why the message
   * reports a COUNT of refusals rather than claiming the cap is breached generally.
   *
   * ⚠️ UTC_TIMESTAMP(), never NOW(). `decision_log.timestamp` is UTC while the MySQL session runs in
   * local time, so a window built from NOW() is an hour out and silently reports nothing — measured
   * on 2026-09-22 in this very file (`checkSymbolSilent`), which is where this convention is from.
   */
  private async checkRiskCapBreach(
    key: 'risk-daily-loss' | 'risk-portfolio-risk',
    cfg: TriggerConfig,
  ): Promise<{ triggered: boolean; title: string; message: string; severity?: AlertSeverity }> {
    const marker = key === 'risk-daily-loss' ? 'risk.maxDailyLoss' : 'risk.maxPortfolioRisk';
    const minRefusals = cfg.threshold ?? 5;

    const counts = await this.prisma.$queryRawUnsafe<Array<{ n: bigint; symbols: bigint }>>(
      `SELECT COUNT(*) n, COUNT(DISTINCT symbol) symbols
         FROM decision_log
        WHERE decision = 'BLOCKED'
          AND reason LIKE ?
          AND timestamp >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL ${RISK_CAP_BREACH_WINDOW_MIN} MINUTE)`,
      `%${marker}%`,
    );
    const n = Number(counts[0]?.n ?? 0);
    const symbols = Number(counts[0]?.symbols ?? 0);

    // Below the bar this is a TRANSIENT — the book momentarily over its cap, or one order — and
    // reporting it would spend the attention the alert exists to win. Nothing to say yet.
    if (n < minRefusals) return { triggered: false, title: '', message: '' };

    const newest = await this.prisma.$queryRawUnsafe<Array<{ reason: string }>>(
      `SELECT LEFT(reason, 300) reason
         FROM decision_log
        WHERE decision = 'BLOCKED'
          AND reason LIKE ?
          AND timestamp >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL ${RISK_CAP_BREACH_WINDOW_MIN} MINUTE)
        ORDER BY timestamp DESC
        LIMIT 1`,
      `%${marker}%`,
    );

    const detail = newest[0]?.reason ?? '(reason not readable)';
    const isDailyLossCap = key === 'risk-daily-loss';

    return {
      triggered: true,
      // ⚠️ STABLE TITLE. The count goes in the MESSAGE, never here: a `${n} order(s)` title
      // fractures one condition into a new alert row per count. The same mistake was made and
      // corrected for `symbol-silent` (2026-09-23).
      title: isDailyLossCap ? 'Trading blocked by the daily-loss cap' : 'Trading blocked by the portfolio-risk cap',
      message:
        `${n} order(s) refused across ${symbols} symbol(s) in the last ` +
        `${RISK_CAP_BREACH_WINDOW_MIN} minutes by ${marker}. Newest: ${detail}` +
        (isDailyLossCap
          ? // ⚠️ NOT "a latch", and NOT "cannot clear until midnight" — the FIRST version of this
            // message said exactly that and it was WRONG. `dailyPnl` is recomputed from every trade
            // closed today, so a GREEN close today RAISES it back above the cap and the gate
            // reopens mid-day. What is actually true is narrower and still worth attending: it
            // cannot be cleared by trading out of it, because opening a position is the very thing
            // it blocks.
            ' ⚠️ This does NOT clear by trading out of it — opening a position is the very thing it' +
            ' blocks. It clears only when a position ALREADY OPEN closes green enough to bring the' +
            ' day back above the cap, or at local midnight. It is the cap that means "something' +
            ' went wrong today", not "the book is full".'
          : ' This CLEARS ITSELF as positions close or their stops tighten — it is a capacity' +
            ' ceiling, not a fault. No action unless the figure keeps rising.'),
      severity: cfg.severity,
    };
  }

  private fireAlert(key: string, cfg: TriggerConfig, title: string, message: string, severity: AlertSeverity) {
    const now = Date.now();
    const last = this.lastFired.get(key) || 0;
    if (now - last < cfg.cooldownSeconds * 1000) return;

    this.lastFired.set(key, now);
    // ⚠️ ARGUMENT ORDER — AlertsService.addAlert(type, title, detail, severity, ticker?, link?).
    // These four args were previously shifted by one (`severity, 'trading', title, message`),
    // so every stored alert had title='trading' and the human message landed in the
    // `severity` column — the Alert Center and the notification bell then showed useless
    // titles and could not colour by severity. Frontend expects `type` to be a CATEGORY
    // (AlertCenterPage TYPE_FALLBACKS: signal | drawdown | daily | backtest | system | trading),
    // not the trigger key. Keep 'trading' as the category, pass the message as `detail`.
    this.alerts.addAlert('trading', title, message, severity);
    this.logger.log(`ALERT [${severity}] ${title}: ${message}`);

    // ⚠️ THE IN-APP ROW IS NOT ENOUGH FOR THESE, AND THAT IS THE WHOLE POINT (Requirement (2026-09-27):
    // *"the notifications aren't attention demanding - none are integrated with windows"*). The
    // failure mode for `trade-disabled` is that nobody is looking at the app, so an alert that only
    // appears inside it cannot fire.
    //
    // ⚠️ AND IT GOES THROUGH NotificationService RATHER THAN A LOCAL POWERSHELL CALL, WHICH CORRECTS
    // A MISTAKE I MADE. I originally built a `WindowsNotifyService` here because I grepped THIS
    // module for a dispatcher, found none, and concluded none existed — without looking in
    // `modules/notifications/`, where a Windows toast channel has existed all along. That duplicate
    // was worse than redundant: it BYPASSED THE PROJECT'S PREFERENCES ENTIRELY, so a notification
    // could not be turned off, prioritised or routed. This repo's own rule is "prefer the existing
    // canonical mechanism", and a second implementation gets the next fix while the first does not.
    //
    // Fire-and-forget: a notification must never hold up or fail the trading path.
    if (this.ATTENTION_KEYS.has(key)) {
      void this.notifications
        .send({
          title,
          body: message,
          event: 'trade-disabled',
          metadata: { trigger: key, urgency: 'critical' },
        })
        .catch(() => {});
    }
  }

  private httpGet(url: string): Promise<string> {
    return new Promise((resolve, reject) => {
      http.get(url, { timeout: 5000 }, (res) => {
        let data = '';
        res.on('data', (chunk) => data += chunk);
        res.on('end', () => resolve(data));
      }).on('error', reject);
    });
  }
}
