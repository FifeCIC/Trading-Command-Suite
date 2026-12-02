/**
 * bot-rules.ts — WHAT A BOT IS, declared once.
 *
 * ═══════════════════════════════════════════════════════════════════════════════════════════════
 * 🧭 ROADMAP NOTE FOR WHICHEVER AGENT PICKS THIS UP NEXT (added 2026-11-19, requirement)
 * ═══════════════════════════════════════════════════════════════════════════════════════════════
 *
 * The project's sequencing for the movers strategy, so a future agent does not re-derive it or, worse,
 * work out of order:
 *
 *   1. ✅ Protocols + bots registered (movers-v1-long/short, two inactive manual bots).
 *   2. ✅ Every rule that BLOCKS the strategy is a `protocol_change_suggestion` row with
 *         `scope='bot'`, `kind='bot-rule'`, `targetKey=<a column declared below>` — visible on the
 *         strategy's own panel and on the Strategies page together with the protocol changes.
 *   3. ✅ **Non-fixed symbol scope** — a bot defined by a DAILY LIST rather than `trading_strategy.symbol`.
 *         Issue #1314, landed 2026-11-19. `scopeMode='feed'` + `feedList` declare it, and
 *         `feed-scope.ts` is the ONE authority that decides whether a scored symbol may reach a bot.
 *         The two movers bots still carry a placeholder ticker — that is now legal and IGNORED, not
 *         a blocker — but they stay inactive on purpose until 4 exists.
 *   4. ⏭ Backtesting a daily-list strategy — blocked on knowing which symbols the strategy would have
 *         chosen on each day. #1314 supplies the FORWARD decision; the backtest needs the same
 *         question answered for a past date, which the movers feed cannot retro-answer. That is the
 *         remaining design question.
 *
 * ⚠️ **THE QUEUE IS THE SPEC.** If a rule below is `display-only` and the strategy needs it, the
 * correct move is NOT to quietly implement it here — it is to accept the queued row, make the field
 * live, and record the A/B. That is what keeps an agent's work auditable and reversible.
 *
 * ⚠️ **AND DO NOT MAKE A BLOCKED RULE `live` BY TICKING A BOX.** Changing `enforcement` here is a
 * claim that the value can now change a trade; `validate-bot-rules.cjs` can prove the declaration
 * exists and that `enforcedBy` references the field, but only the live path proves the claim.
 *
 * ═══════════════════════════════════════════════════════════════════════════════════════════════
 *
 * ─────────────────────────────────────────────────────────────────────────────────────────────
 * WHY THIS FILE EXISTS (2026-09-17)
 * ─────────────────────────────────────────────────────────────────────────────────────────────
 *
 * A bot is a row in `trading_strategy`: 29 behavioural columns interpreted by straight-line `if`
 * chains in `automation-loop.service.ts`, plus a SECOND set of the same rules in the retired
 * `TradingStrategyService.execute()` legacy path. Measured that day:
 *
 *   - **7 rules are implemented 2–4 times** in different files and disagree (max positions ×3,
 *     entry threshold ×3, cooldown ×4, duplicate guard ×2, daily loss ×2, session window ×2,
 *     trailing stop ×2).
 *   - **8 of the columns are enforced NOWHERE** on the live path, yet the create form still offers
 *     them (`hotStock*` ×4 on two tables, `minRarityBand`, `maxSize`, `useRaritySizing`,
 *     `maxDailyLoss`, per-bot `maxPositions`).
 *   - `strategy_protocol.role` was not even SELECTed by the routing query, so a `role: 'short'`
 *     bot received long signals. `requireDirection` was likewise unread.
 *
 * The create form therefore made promises the engine did not keep, and **nothing failed** when
 * they diverged. That is the same defect class as the time-stop parsing a comment format nothing
 * emits, and `trade.scoringStrategyId` holding a bot id: **plausible configuration, no error, wrong
 * behaviour underneath.**
 *
 * ─────────────────────────────────────────────────────────────────────────────────────────────
 * THE RULE THIS FILE ESTABLISHES
 * ─────────────────────────────────────────────────────────────────────────────────────────────
 *
 * > **Every behavioural column on `trading_strategy` must be declared here, with its enforcement
 * > status.** A column with no declaration fails the build.
 *
 * Enforced by `nest/scripts/validate-bot-rules.cjs` (runs in `prebuild`). Adding a column to
 * `schema.prisma` without declaring it here is now a build error that NAMES the column — so
 * "declared but not enforced" becomes a visible, reviewable decision instead of an accident.
 *
 * ⚠️ **What the build check can and cannot prove.** It proves every column has a declaration and
 * that each `enforcedBy` file exists and references the field. It does NOT prove the field is
 * *reachable at runtime* — read `enforcement` and the `caveat` before trusting a rule. A static
 * check is a floor, not a guarantee.
 *
 * ─────────────────────────────────────────────────────────────────────────────────────────────
 * THE AXIS THAT MATTERS: ENFORCEMENT, NOT EXISTENCE
 * ─────────────────────────────────────────────────────────────────────────────────────────────
 *
 * The question is never "does this field exist". It is "can this field change a trade?":
 *
 *   | enforcement     | meaning                                                          |
 *   |-----------------|------------------------------------------------------------------|
 *   | `live`          | can block or shape a trade on the live queue path                 |
 *   | `legacy-only`   | enforced, but ONLY on `POST /strategies/:id/execute` — the two    |
 *   |                 | paths DISAGREE, so a UI action can behave differently to the loop |
 *   | `display-only`  | read and returned/serialised, but cannot affect a trade           |
 *   | `none`          | no reader anywhere                                                |
 *
 * `display-only` is the subtle one and the reason this file exists: `timeframe` and
 * `shortProtocolId` ARE read — for readiness display and protocol-page filtering — but neither can
 * stop a trade. Treating "it is read" as "it is applied" is how a config surface starts lying.
 */

/** Where in a trade's life a rule acts. A rule that cannot name its stage cannot be reasoned about. */
export type RuleStage =
  | 'identity'
  | 'scope'
  | 'routing'
  | 'entry'
  | 'sizing'
  | 'exit'
  | 'risk';

/** See the table in the file header. This is the field that decides whether a rule is real. */
export type Enforcement = 'live' | 'legacy-only' | 'display-only' | 'none';

export interface BotRule {
  /** The `trading_strategy` column this rule is driven by. */
  field: string;
  label: string;
  stage: RuleStage;
  enforcement: Enforcement;
  /**
   * Where the rule is applied. `null` when `enforcement` is `none`.
   * Checked by the validator: the file must exist AND reference `field`.
   */
  enforcedBy: string | null;
  /** One line: what the field does, when it works. */
  summary: string;
  /** ⚠️ What a reader must know — especially when enforcement is not `live`. */
  caveat?: string;
}

/**
 * Columns that are NOT behavioural — structure and bookkeeping only.
 * Anything not in this list AND not in `BOT_RULES` fails the build.
 */
// A/B pair lineage (2026-09-22): `duplicatedFromId` names the bot this one was copied from,
// written by POST /api/trading/strategies/:id/duplicate. Identity metadata — no trade path
// reads it, so it cannot shape a trade.
// ⚠️ Keep this array on ONE line, quoted, with no comments inside: validate-bot-rules.cjs reads
// it with a regex and splits on commas — prose in here parses as a column name and the gate
// then fails claiming the real column is undeclared.
/**
 * `magic` is NON-BEHAVIOURAL (#1018), and the distinction is the point: it ATTRIBUTES a position to
 * the bot that opened it, it does not SHAPE one. Nothing reads it to size, gate, time or stop
 * anything, and the broker never interprets it. So it belongs here rather than as a rule.
 *
 * ⚠️ THIS ARRAY MUST STAY A SIMPLE COMMA-SEPARATED LIST OF QUOTED STRINGS. `validate-bot-rules.cjs`
 * parses it with `.split(',').replace(/['"]/g, '')`, so a comma or an apostrophe anywhere inside —
 * including in a comment — silently produces garbage entries instead of the names. Measured
 * 2026-09-28: an explanatory comment placed INSIDE the brackets made `magic` parse as part of a
 * comment fragment, and the build failed with `columns=40 declared=35` even though the name was
 * visibly present. The reasoning lives out here for that reason, not for style.
 *
 * ⚠️ And `magic` was added because the guard FAILED the build the moment the column existed — which
 * is the guard working correctly: a new column cannot arrive undeclared, and the choice between "a
 * real rule someone must own" and "not behavioural" has to be made deliberately, not by omission.
 *
 * `slug` (2026-11-05) is NON-BEHAVIOURAL for the same reason as `magic`, and the guard failed the
 * build the moment it existed — again correctly. It is the stable, machine-readable handle for a bot
 * (`gold-swing-1h-bot`): derived from `name` by `botSlug()`, used for references and URLs, and read
 * by NO trade path. A rename therefore changes attribution text but can never change a trade.
 */
export const NON_BEHAVIOURAL_COLUMNS = ['id', 'createdAt', 'updatedAt', 'duplicatedFromId', 'magic', 'slug'] as const;

export const BOT_RULES: BotRule[] = [
  // ── identity ───────────────────────────────────────────────────────────────────────────────
  { field: 'name', label: 'Name', stage: 'identity', enforcement: 'display-only', enforcedBy: null,
    summary: 'Display label, and the MT5 order comment body (`TCS <name>`).' },
  { field: 'description', label: 'Description', stage: 'identity', enforcement: 'display-only', enforcedBy: null,
    summary: 'Free text for humans.' },
  { field: 'version', label: 'Version', stage: 'identity', enforcement: 'display-only', enforcedBy: null,
    summary: 'Semver tag used by the A/B snapshot machinery (#295).' },
  // #1189 — the narrative half of a complete strategy. ⚠️ `display-only` and NOT `none`: `none` would
  // say "nothing reads it", which is false — the bot page renders it, and an operator reads it before
  // deciding whether to trust the bot. What is TRUE is that no scoring, gating, sizing or dispatch
  // path branches on either field. Do not promote these to `live` without a caller that branches on
  // them; a rule claiming enforcement it does not have is the defect this registry exists to catch.
  { field: 'theory', label: 'Theory', stage: 'identity', enforcement: 'display-only', enforcedBy: null,
    summary: 'Prose: what this strategy is FOR, what a good day looks like, its known weakness. Seeded (conditional), rendered on the bot page.', },
  { field: 'theoryKind', label: 'Theory kind', stage: 'identity', enforcement: 'display-only', enforcedBy: null,
    summary: 'asymmetry | participation | regime | control — what TYPE of claim the theory makes. `control` means it predicts nothing, deliberately.', },

  // ── scope ──────────────────────────────────────────────────────────────────────────────────
  { field: 'symbol', label: 'Symbol', stage: 'scope', enforcement: 'live',
    enforcedBy: 'nest/src/modules/trading/feed-scope.ts',
    summary: 'Scopes the bot: routing only writes a queue entry whose symbol matches.',
    // ⚠️ #1314 — this field is no longer the whole story. When `scopeMode = 'feed'` it is a
    // PLACEHOLDER and `feedList` is the authority. A reader who assumes this column pins the
    // instrument will conclude a feed-scoped bot trades `AAPL`, which it does not.
    caveat: 'IGNORED when scopeMode = feed — read feedList and today\'s movers list instead.' },
  { field: 'scopeMode', label: 'Symbol scope', stage: 'scope', enforcement: 'live',
    enforcedBy: 'nest/src/modules/trading/feed-scope.ts',
    summary: '`fixed` (default) = trade `symbol`. `feed` = trade whatever is on today\'s movers list named by `feedList`; `symbol` is then a placeholder.',
    // WHY a discriminant rather than a nullable symbol: `symbol` is NOT NULL and seven readers
    // assume it names an instrument. One fact, one column. #1314.
    caveat: 'An unrecognised value REFUSES (scope-mode-unknown) — never treated as fixed or feed. Canary: feed-scope.spec.ts.' },
  { field: 'feedList', label: 'Movers list', stage: 'scope', enforcement: 'live',
    enforcedBy: 'nest/src/modules/trading/feed-scope.ts',
    summary: 'Which list a feed-scoped bot draws from: `winners` or `losers`. NULL for a fixed-scope bot.',
    // ⚠️ Deliberately not defaulted to 'winners'. A default would turn "the author forgot" into a
    // decision nobody made, and the bot would trade a list it never declared.
    caveat: 'NULL on a feed-scoped bot REFUSES that bot every run (feed-list-unspecified).' },
  { field: 'brokerId', label: 'Broker', stage: 'scope', enforcement: 'live',
    enforcedBy: 'nest/src/modules/automation/automation-loop.service.ts',
    summary: 'Chooses the adapter the order is dispatched to.' },
  { field: 'timeframe', label: 'Timeframe', stage: 'scope', enforcement: 'display-only',
    enforcedBy: 'nest/src/modules/trading/trading-strategy.service.ts',
    summary: 'Surfaced on the bot list.',
    // ⚠️ CORRECTED 2026-10-02 (#917). This caveat said data readiness "compares the PROTOCOL
    // declared timeframe", which is WRONG and understates the gap: it derives the cadence from
    // `selectBaseTimeframe(protocol.recommendedTimeframe)` (#908), and `recommendedTimeframe` is
    // FREE TEXT that is usually a RANGE. So the cadence actually used can be a THIRD value matching
    // neither the bot nor the protocol string — `5s–30s` resolves to `1m`.
    caveat:
      '⚠️ NOT used for gating, and this VALUE is never read as a cadence. Data readiness derives ' +
      'the cadence from the protocol via `selectBaseTimeframe(protocol.recommendedTimeframe)` ' +
      '(#908) — measured: `5s–30s` resolves to `1m`, so a bot declaring `5m` on that protocol runs ' +
      'on neither 5m nor 5s–30s. MEASURED 2026-10-02: of 39 active bots 21 matched their protocol ' +
      'string, 18 did not, 1 protocol declares none; the bulk of the 18 is the RANGE-vs-single-value ' +
      'artefact rather than 18 defects, which is why the fix is to MAKE THE CADENCE VISIBLE and not ' +
      'to gate on it — gating would halt 18 of 39 live bots on a rule nobody has validated (#917).' },

  // ── routing ─────────────────────────────────────────────────────────────────────────────────
  { field: 'protocolId', label: 'Protocol', stage: 'routing', enforcement: 'live',
    enforcedBy: 'nest/src/modules/automation/automation-loop.service.ts',
    summary: 'The bot\'s protocol: it seeds the subscription, labels the bot, and GATES trading.',
    caveat:
      '⚠️ RECLASSIFIED 2026-11-21 — this said `display-only`, and that was wrong. Read at ' +
      '`automation-loop.service.ts:1618`: a NULL sets `dataStatus = "blocked"` ("No protocol linked") and ' +
      'gate 3 then skips the bot every tick, and a non-NULL one selects the required bar count and the ' +
      'cadence. A column that can stop a bot trading is not display-only. ⚠️ The routing SUBSCRIPTION ' +
      'still lives in `strategy_protocol` (until 2026-10-06 this column was a second source for ' +
      '"participating bots" in `signal-envelope.service.ts`); the two are separate reads of one concept ' +
      'and the subscription is the one that decides WHICH signals arrive. Canary: ' +
      '`signal-envelope-gate-reconciliation.spec.ts` covers the subscription side.' },
  { field: 'shortProtocolId', label: 'Short protocol', stage: 'routing', enforcement: 'display-only',
    enforcedBy: 'nest/src/modules/scoring/protocols.controller.ts',
    summary: 'Legacy second link; the protocol list and symbol pages filter on it.',
    caveat:
      '⚠️ Read for DISPLAY and filtering, never for routing. Signal routing uses `strategy_protocol` ' +
      'subscriptions. A bot with shortProtocolId set but no matching subscription trades nothing — ' +
      'silently.' },
  { field: 'scoringStrategyId', label: 'Scoring strategy link', stage: 'routing', enforcement: 'display-only',
    enforcedBy: 'nest/src/modules/scoring/metastack-versioning.service.ts',
    summary: 'Soft link to `scoring_strategy` for snapshots and performance attribution.',
    caveat:
      "⚠️ Not the same thing as `trade.scoringStrategyId`, which is a BOT id (measured 0/31 matches " +
      'against `scoring_strategy.id`). See the handoff for #777.' },
  { field: 'active', label: 'Active', stage: 'routing', enforcement: 'live',
    enforcedBy: 'nest/src/modules/signals/signal-queue.service.ts',
    summary: 'Kill switch: routing joins `WHERE ts.active = 1`, so an inactive bot gets no queue entries.' },
  { field: 'mode', label: 'Mode', stage: 'routing', enforcement: 'live',
    enforcedBy: 'nest/src/modules/automation/automation-loop.service.ts',
    summary: "Gate 2 — only `auto` bots dispatch automatically; manual/semi-auto wait for the UI." },
  { field: 'requireDirection', label: 'Direction', stage: 'routing', enforcement: 'live',
    enforcedBy: 'nest/src/common/utils/signal-direction.ts',
    summary: "Bot-level direction permission, used when the subscription's `role` is silent.",
    caveat:
      '⚠️ `role` on `strategy_protocol` takes precedence. It was unread until 2026-09-17, when a ' +
      'SHORT_ONLY VIX bot had no direction constraint on the live path at all.' },

  // ── entry ──────────────────────────────────────────────────────────────────────────────────
  { field: 'minComposite', label: 'Entry bar', stage: 'entry', enforcement: 'live',
    enforcedBy: 'nest/src/modules/automation/automation-loop.service.ts',
    summary: 'Gate 4 — a queued signal below this composite is skipped.',
    caveat:
      '⚠️ Must equal `BOT_BAR_DEFAULT`. A default of 65 survived the ADR-011 rescale and produced ' +
      'bots that could never fire (#839).' },
  { field: 'minRarityBand', label: 'Minimum rarity band', stage: 'entry', enforcement: 'legacy-only',
    enforcedBy: 'nest/src/modules/trading/trading-strategy.service.ts',
    summary: 'Rejects signals below a rarity band.',
    caveat:
      '⚠️ Enforced only on the legacy `execute()` path. The live queue path does NOT apply it, so ' +
      'this field cannot stop a live trade despite being offered in the create form.' },
  { field: 'cooldownMinutes', label: 'Cooldown', stage: 'entry', enforcement: 'live',
    enforcedBy: 'nest/src/modules/automation/automation-loop.service.ts',
    summary: 'Gate 5 — minimum minutes between this bot taking signals.',
    caveat: '⚠️ One of FOUR cooldowns (bot, global pacing, dispatch 3s, dispatch 60s/symbol).' },
  { field: 'sessionWindow', label: 'Session window', stage: 'entry', enforcement: 'live',
    enforcedBy: 'nest/src/modules/trading/session-window.ts',
    summary: 'Gate 4.5 — tags (asian/london/us) the bot may act in. `\'all-hours\'` = declared bypass; NULL = UNFILLED (#982).',
    caveat:
      '⚠️ NULL used to be ambiguous by design — measured live 2026-10-06: of the four city-news pairs ' +
      'in forex-session-v1-long, ONE twin was gated and the other was not (Tokyo USDJPY=asian vs EURJPY=NULL; ' +
      'Sydney AUDUSD=asian vs AUDJPY=NULL; Wellington NZDUSD=asian vs NZDJPY=NULL; Zurich USDCHF=london ' +
      'vs EURCHF=NULL). RESOLVED AS A CLASS (#982, 2026-10-08): NULL now reads as UNFILLED ' +
      '(`sessionSlotKind()`, surfaced on GET /api/automation/status) while the deliberate case is the ' +
      'positive literal `\'all-hours\'`; the seed no longer permits null and the build gate ' +
      '`strategy-seed-session-declared.spec.ts` fails on an unfilled slot. GATE BEHAVIOUR IS ' +
      'UNCHANGED — every no-tag form still passes. ⚠️ The TWIN DISAGREEMENT ITSELF IS STILL OPEN: the ' +
      'NULL twins kept all-hours (behaviour-preserving); which of a twin pair is right is the project\'s ' +
      'call on the name-vs-news reading — do NOT re-gate on a name alone.' },
  { field: 'maxPyramidTiers', label: 'Max pyramid tiers', stage: 'entry', enforcement: 'live',
    enforcedBy: 'nest/src/modules/trading/pyramid-policy.service.ts',
    summary: 'Scale-in cap: extra entries allowed when price is favourable. 1 = never add.',
    caveat:
      '⚠️ PYRAMID IS AN OPTIONAL MECHANISM, and it is one of the things that makes a bot distinct — ' +
      'a scalper that never adds is a different strategy from one that presses a winner. Values > 1 ' +
      'are only reached when the extra entries pass the scale-in conditions (profit locked in at ' +
      'breakeven-or-better by a real broker SL, and the tier budget not yet used). ' +
      'MEASURED 2026-11-04: this policy is ALSO what lets a bot hold a symbol another bot already ' +
      'holds. Until then the open-position filter matched symbol + account only, so Bot B was ' +
      'blocked by Bot A\'s position. That is correct on a NETTING account (a second order MERGES ' +
      'into the existing position — it would silently rewrite size and price) and wrong on a ' +
      'HEDGING account (the broker opens a separate position). The policy now scopes positions by ' +
      'the trading bot\'s own `magic` when the account reports `hedging`, and falls back to the ' +
      'symbol-wide rule when the model or the magic is unknown. So on a hedging account several ' +
      'bots may share a symbol; on a netting account they still may not.' },

  // ── sizing ─────────────────────────────────────────────────────────────────────────────────
  { field: 'baseSize', label: 'Base size', stage: 'sizing', enforcement: 'live',
    enforcedBy: 'nest/src/modules/automation/automation-loop.service.ts',
    summary: 'Order volume before any risk cap is applied. Also the volume sent unchanged when no sizing model is selected.' },
  { field: 'sizingModel', label: 'Sizing model', stage: 'sizing', enforcement: 'live',
    enforcedBy: 'nest/src/modules/automation/automation-loop.service.ts',
    summary: 'Which model computes the order volume: fixedLot (NULL, the pre-#843 behaviour) | fixedPercent | atrEqualRisk | kellyFull | kellyHalf. Sized models run through the shared maths in trading/position-sizing.ts.',
    caveat:
      '⚠️ A sized model REQUIRES bridge-reported constraints (volumeStep + tickValue/tickSize) and '
      + 'the account equity. Anything missing refuses the dispatch visibly (TCS-TRADE-023) rather '
      + 'than sending a size it cannot validate. NULL is the default for every existing bot.' },
  { field: 'sizingRiskPct', label: 'Risk per trade (%)', stage: 'sizing', enforcement: 'live',
    enforcedBy: 'nest/src/modules/automation/automation-loop.service.ts',
    summary: 'Risk per trade as % of EQUITY for the fixedPercent / atrEqualRisk models.',
    caveat:
      '⚠️ NULL = not configured, and a sized model with no riskPct refuses visibly. There is no '
      + 'default on purpose: a guessed risk fraction would be a number nobody chose.' },
  { field: 'useRaritySizing', label: 'Rarity sizing', stage: 'sizing', enforcement: 'legacy-only',
    enforcedBy: 'nest/src/modules/trading/trading-strategy.service.ts',
    summary: 'Scales size by signal rarity.',
    caveat: '⚠️ Legacy path only — the live queue path sizes from `baseSize` without a rarity scalar.' },
  { field: 'maxSize', label: 'Max size', stage: 'sizing', enforcement: 'legacy-only',
    enforcedBy: 'nest/src/modules/trading/trading-strategy.service.ts',
    summary: 'Caps the sized volume.',
    caveat:
      '⚠️ Legacy path only. The live cap is the GLOBAL `risk.maxPositionSize` setting, so a per-bot ' +
      'maxSize is not applied to live trades.' },

  // ── risk ───────────────────────────────────────────────────────────────────────────────────
  { field: 'maxPositions', label: 'Max positions', stage: 'risk', enforcement: 'legacy-only',
    enforcedBy: 'nest/src/modules/trading/trading-strategy.service.ts',
    summary: 'Per-bot concurrent position cap.',
    caveat:
      '⚠️ Legacy path only. The live cap is the GLOBAL `risk.maxOpenPositions` (default 5, ' +
      'broker-wide). This rule therefore exists in THREE places and only one is live.' },
  { field: 'maxDailyLoss', label: 'Max daily loss', stage: 'risk', enforcement: 'none',
    enforcedBy: null,
    summary: 'Per-bot realised-loss stop for the trading day — NOT IMPLEMENTED on either path.',
    caveat:
      '⚠️ RECLASSIFIED 2026-11-21 — this said `legacy-only`, which implies a legacy path applies it. ' +
      'Nothing does. Measured by searching every non-spec `.ts` under `nest/src` for a read of ' +
      '`strategy.maxDailyLoss`: the only hits are DTO mapping (`trading-strategy.service.ts:795/915/1276`), ' +
      'the treatment hash (`strategy-derivation.service.ts:683`) and the GLOBAL `risk.maxDailyLoss` ' +
      'setting (`settings-registry.ts:303`, alerts, `mt5-connection-manager.service.ts:71`). ' +
      'So a bot form offering a per-bot daily loss is advertising a limit the live path never reads — ' +
      'the day is actually cut by the global setting. Either wire it or stop offering it.' },

  // #1257 (2026-11-12) — THE MONEY-AT-RISK CEILING, and the first per-bot risk cap that is LIVE.
  { field: 'maxTradeRiskPct', label: 'Max risk per trade (% of equity)', stage: 'risk', enforcement: 'live',
    enforcedBy: 'nest/src/modules/trading/trading-strategy.service.ts',
    summary:
      'Refuses any order whose money at risk — stop distance × volume × contract size, converted to ' +
      'the ACCOUNT currency — exceeds this PERCENT of account equity. Applies to every sizing model, ' +
      'including fixedLot. NULL inherits the global `risk.maxTradeRiskCeilingPct` (already a PERCENT).',
    caveat:
      '⚠️ WHY IT EXISTS. `risk.maxPerTradeRisk` was declared and configurable but read by exactly one ' +
      'thing: the position-size CALCULATOR (`RiskService.calculatePositionSize`), a preview. No order ' +
      'ever met it. Measured live 2026-11-12: XAUUSD 0.01 lot risked £78 (13.3% of a £589.16 ' +
      'account) and NZDJPY 0.1 lot £37 (6.3%) — both passed every gate, because `maxPortfolioRisk` ' +
      'and `maxPerSymbol` are measured as MARGIN, and at 1:100 margin is trivial next to what a stop ' +
      'can lose. ' +
      '⚠️ NOT `sizingRiskPct`. That is what a sized model aims AT (an input, ignored by fixedLot); ' +
      'this is what NO order may exceed (a gate, read for every bot). A bot may aim at 2% and cap at 5%. ' +
      '⚠️ The stop distance used is `slPct` of the REFERENCE price at dispatch — the same price the ' +
      'order is built from, so the cap and the stop it will actually carry cannot drift apart. ' +
      '⚠️ The GLOBAL default is `risk.maxTradeRiskCeilingPct` = 20%, not 2%, and that is measured: ' +
      'the MT5 volume floor is 0.01 lots, so the smallest possible gold position on the £589 account ' +
      'risks 13.3% — a 2% ceiling would refuse every gold order forever. Tighten it PER BOT where a ' +
      'strategy should be more cautious than the book. ' +
      '⚠️ Cap 0/NaN REFUSES everything; it never reads as "no limit". ' +
      'REGISTER: docs/SETTLED-DECISIONS.md row 171 · ISSUE: #1257' },

  { field: 'allocationAmount', label: 'Capital allocation', stage: 'risk', enforcement: 'display-only',
    enforcedBy: 'nest/src/modules/trading/bot-performance.service.ts',
    summary:
      'Capital this bot may use, in account currency — the denominator for its realised return ' +
      'and drawdown percentages.',
    caveat:
      '⚠️ It cannot shape a trade today. It is read by the RATING gate (#894), which is what makes ' +
      'a drawdown PERCENTAGE computable at all: with no allocation the risk condition has no base ' +
      'and the rating is withheld as `allocation_not_set`. There is deliberately NO default — a ' +
      'guessed amount would rate every bot against a fiction. The rating is meant to UNLOCK risk ' +
      '(#773); when it does, this becomes trade-shaping and that change needs an A/B copy, not an ' +
      'edit (maths-change-requires-ab).' },

  // ── exit ───────────────────────────────────────────────────────────────────────────────────
  { field: 'slPct', label: 'Stop loss %', stage: 'exit', enforcement: 'live',
    enforcedBy: 'nest/src/modules/automation/automation-loop.service.ts',
    summary: 'Initial stop, computed and sent to the broker with the order.',
    caveat:
      '⚠️ Measured 2026-10-06: the % is applied to the REFERENCE 5m close at dispatch ' +
      '(automation-loop `getClose()`), not to the fill — the broker stop can sit a close-to-fill ' +
      'gap away from the executed price (observed ≤0.13% of price on one live bot). The guardian ' +
      'later re-anchors: trail distance = max(3×ATR(5m), slPct × ENTRY), tighten-only (#927).' },
  { field: 'tpPct', label: 'Take profit %', stage: 'exit', enforcement: 'live',
    enforcedBy: 'nest/src/modules/automation/automation-loop.service.ts',
    summary: 'Initial target, sent to the broker with the order.',
    caveat:
      '⚠️ EXPLAINED 2026-10-06 — the earlier "winners exit at +0.02–0.15% against a tpPct of 1.0, ' +
      'unexplained" note named the wrong suspect: nothing closes a winner EARLY. Measured on ' +
      'forex-session-v1-long (bot "Tokyo EURJPY Session", 18 closed trades): 0 exits at TP, 9 on ' +
      '`system:time-stop` (maxHoldHours 12) and 6 at the broker (stop/trail) — peak profit before a ' +
      'time-stop close was +0.44%. A 1% target needs a 1%+ run inside 12h; the 12h stop and the ' +
      'guardian trail (≥ slPct from ENTRY) simply own the exit. TP is reachable but rarely reached.' },
  { field: 'maxHoldHours', label: 'Max hold (time stop)', stage: 'exit', enforcement: 'live',
    enforcedBy: 'nest/src/modules/automation/position-time-stop.service.ts',
    summary: 'Closes a position held longer than this. NULL = no limit (opt-in).',
    caveat:
      '⚠️ Was inert until 2026-09-17: it parsed an order-comment format nothing emits (0 of 76) and ' +
      'defaulted to dry-run. ARMED AND FIRING, measured 2026-10-06: 9 closes on forex-session-v1-long\'s ' +
      'EURJPY bot with `closeReason = system:time-stop` recorded (#949). ⚠️ Hold AT CLOSE was ' +
      '12.1–52h against the 12h limit because the 5-minute sweep runs only while the API is up and ' +
      'the dev machine is off overnight — closes land on the first sweeps after boot (2026-10-06: ' +
      'no log activity 00:00–13:00 UTC, position closed 13:20). 12h is a floor enforced-or-pending, ' +
      'not a promise of the close time.' },

  // ── #928 — the EXIT-SIDE SESSION GATE ───────────────────────────────────────────────────────
  // `sessionWindow` above is `stage: 'entry'` and was the ONLY session gate, so a bot could be told
  // when it may OPEN but not when it must HOLD. Measured 2026-09-21: bots gated to `asian` still
  // held positions at 12:40 UTC, and "be flat over the boundary" was not expressible at all.
  //
  // ⚠️ `enforcement: 'live'` IS EARNED, NOT ASSERTED. `position-time-stop.service.ts` calls
  // `checkExitBoundary(attribution.exitBeforeUtc)` on every position tick and closes on `due` with
  // `closeReason = system:session-exit`. The declaration was added only AFTER that path existed —
  // declaring a behavioural column before its reader does is the defect class #870/#966 exist to
  // prevent.
  { field: 'exitBeforeUtc', label: 'Exit before (UTC)', stage: 'exit', enforcement: 'live',
    enforcedBy: 'nest/src/modules/automation/position-time-stop.service.ts',
    summary:
      'Gate 7 (exit side, #928) — `HH:MM` in UTC: past this time the bot must not HOLD, so it ' +
      'closes flat. NULL / empty = no boundary, so every existing bot is unchanged.',
    caveat:
      '⚠️ OPT-IN, AND THE MEASUREMENT DID NOT SUPPORT A BLANKET RULE. Counterfactual replay over ' +
      '228 real trades measured 13:30 as ordinary: +0.045pp mean while CUTTING 23 winners and ' +
      'turning 11 green trades red; 13:00 measured better and 20:00 was negative. So this is a ' +
      'per-bot POLICY an operator may choose, NOT a fix for a measured effect. ⚠️ An unreadable ' +
      'value triggers NO close (a typo must never flatten a position) and is reported in ' +
      '`lastSummary.boundaryInvalid` instead of being silently ignored.' },

  // ── the DECISION MOMENT (#936, R20=A 2026-09-24 — COMPLETED 2026-12-02) ─────────────────────
  // ⚠️ THESE ARE `live` NOW, AND `display-only` WOULD BE THE WRONG WORD FOR A DIFFERENT REASON THAN
  // IT WAS THE RIGHT ONE BEFORE. Until `simTslAction` existed these fields reached a reader and
  // nothing else, so `display-only` was honest. They now decide whether a REAL broker stop moves —
  // but only in combination with the action, which is why each caveat names that dependency rather
  // than claiming the threshold alone is a live control.
  // `validate-rule-enforcement.cjs` requires this file and the guardian's own mechanism list to use
  // the same word for the same field; it caught the disagreement created by promoting only one side.
  { field: 'simTslEnabled', label: 'Simulated TSL', stage: 'exit', enforcement: 'live',
    enforcedBy: 'nest/src/modules/automation/stop-guardian.service.ts',
    summary:
      'Arms a second, TIGHTER threshold on the broker stop. Touching it is a DECISION MOMENT — ' +
      'recorded in `sim_tsl_event` — and what else happens is chosen by `simTslAction`.',
    caveat:
      '⚠️ Default OFF, and on its own this switch only OBSERVES. It moves a stop only when ' +
      '`simTslAction` is `tighten`.' },
  { field: 'simTslActivationPct', label: 'Sim-TSL activation %', stage: 'exit', enforcement: 'live',
    enforcedBy: 'nest/src/modules/automation/stop-guardian.service.ts',
    summary: 'Profit % at which the simulated threshold arms. NULL = not configured.',
    caveat: '⚠️ Arms nothing unless `simTslEnabled` is on AND this is set AND the action is `tighten`.' },
  { field: 'simTslDistancePct', label: 'Sim-TSL trail distance %', stage: 'exit', enforcement: 'live',
    enforcedBy: 'nest/src/modules/automation/stop-guardian.service.ts',
    summary: 'The tighter trail distance, measured back from the best price reached. NULL = not configured.',
    caveat: '⚠️ Sent to the broker only when the action is `tighten`; otherwise the declared stop is the only real risk.' },

  // ── #936 COMPLETED (2026-12-02): WHAT A DECISION POINT MAY DO ────────────────────────────────
  // `live` and NOT `display-only`, for the same reason `takeProfitAmount` is: an action of `tighten`
  // writes to a REAL broker stop. The two values, and the one it must never do:
  //   · `record`  — the incumbent. Nothing moves. This is why the column ships without an A/B copy:
  //                 the default reproduces the old behaviour exactly on all 79 stored bots.
  //   · `tighten` — the broker stop moves to the trigger, only ever in the improving direction
  //                 (`simTslActionFor()` refuses a loosening write, an unlocked stop, and an
  //                 unarmed or untouched moment).
  //   · anything else — reads as `record`. Failing CLOSED matters on a field that moves money.
  { field: 'simTslAction', label: 'Sim-TSL action', stage: 'exit', enforcement: 'live',
    enforcedBy: 'nest/src/modules/automation/stop-guardian.service.ts',
    summary:
      'What a touched decision point does: `record` (default) records it and moves nothing; ' +
      '`tighten` moves the BROKER stop to the trigger.',
    caveat:
      '⚠️ `tighten` changes how a real position is managed, so it is per-bot and defaults to ' +
      '`record`. It never loosens a stop, never acts on a position with no stop, and never acts ' +
      'before the activation threshold is reached. An unrecognised value reads as `record`.' },

  // ── money take-profit (2026-11-06) ─────────────────────────────────────────────────────────
  // `live` and NOT `display-only`: this one CLOSES the position. That is the difference from the
  // sim-TSL above, which records a decision point and does nothing.
  { field: 'takeProfitAmount', label: 'Take-profit target (account currency)', stage: 'exit', enforcement: 'live',
    enforcedBy: 'nest/src/modules/automation/stop-guardian.service.ts',
    summary:
      'Close the position once its unrealised P&L reaches this amount, in the ACCOUNT CURRENCY of the ' +
      'bridge holding it. NULL = never act, which is the default.',
    caveat:
      '⚠️ WHY MONEY RATHER THAN tpPct: a percentage target is a fixed DISTANCE, so the money it captures ' +
      'drifts with the price level — 0.23% on GER40 at 25,701 is 59 points = GBP 4.93, but at 30,000 the ' +
      'same 0.23% is 69 points = GBP 5.75. A target that must stay GBP 5 cannot be expressed as a ' +
      'percentage. Checked on the same 10 s guardian pass, BEFORE the bar load, so a degraded feed cannot ' +
      'stop a position sitting above its target from closing. Every unknown REFUSES and names the missing ' +
      'input: an unreadable P&L never closes anything, and a broker-refused close is retried at most once a ' +
      'minute. The close is stamped `system:take-profit` on the trade row and `TCS:take-profit` on the ' +
      'broker deal, which are separate from `broker:tp` (a PRICE order) on purpose: a replay must be able ' +
      'to tell whether the money target earned its place or the price target happened to fill.' },

  // #995 — the UP-move exhaustion OBSERVER. `display-only` for the same reason as `simTslEnabled`
  // above: the guardian READS it every tick, so it is not `none` — but it places no order and moves
  // no stop, so it is not `live` either. It records that a move was decelerating, which is what
  // makes the theory (`upside-exhaustion-predicts-giveback`, status `testing`) falsifiable.
  { field: 'exhaustionObserveEnabled', label: 'Exhaustion observer', stage: 'exit', enforcement: 'display-only',
    enforcedBy: 'nest/src/modules/automation/stop-guardian.service.ts',
    summary:
      'Watches an OPEN position for a move DECELERATING into a new extreme — price still at the ' +
      'window high, but advancing less over the last bars than over the bars before them. Firings ' +
      'are recorded in `exhaustion_event`.',
    caveat:
      '⚠️ Default OFF, and it only OBSERVES — no order and no stop move from this path. ⚠️ It is the ' +
      'mirror of the direction the app lacked: both existing exhaustion directives are `bullish` ' +
      'ENTRY signals ("the down-move is exhausting"). ⚠️ It needs BARS, so unlike sim-TSL it cannot ' +
      'run before the bar load and is SILENT while the feed is short.' },
  { field: 'exhaustionDecelPct', label: 'Exhaustion deceleration %', stage: 'exit', enforcement: 'display-only',
    enforcedBy: 'nest/src/modules/automation/stop-guardian.service.ts',
    summary:
      'How far recent progress must fall below prior progress before the move counts as ' +
      'decelerating. NULL = not configured.',
    caveat:
      '⚠️ Deliberately NO default: a guessed threshold would record firings against a number nobody ' +
      'chose, which is evidence for a fiction. Arms nothing unless `exhaustionObserveEnabled` is on ' +
      'AND this is set.' },

  // ── hot-stock detection: TWO of four now have a reader, two still do not ────────────────
  // 2026-11-15 (#1281). `hotStockEnabled` and `hotStockDetectionMode` feed the candidate
  // computation in `scoring/movers-treatment.service.ts` (`hotCandidates()`), which is what
  // `GET /api/scoring/movers-treatment` and the Movers & Treatment page read. That makes the mode
  // REAL for the first time — discovered symbols are surfaced, and nothing is traded on them.
  //
  // ⚠️ STILL NOT ENFORCED, and the distinction matters: detection is a DISPLAY decision, not a
  // money-path one. `hotStockAllocation` and `hotStockMaxHoldHours` have no reader, so a hot-stock
  // position is sized by the bot's normal sizing and held by its normal time-stop. Saying
  // "hot-stock mode works" would be a capability claim this code cannot support.
  { field: 'hotStockEnabled', label: 'Hot stock enabled', stage: 'sizing', enforcement: 'display-only',
    enforcedBy: 'nest/src/modules/scoring/movers-treatment.service.ts',
    summary: 'Marks the bot as one that wants discovered movers. Read by the movers-treatment view.',
    caveat:
      '⚠️ DISPLAY ONLY — it selects which symbols are SHOWN as candidates for this bot and places ' +
      'no order. Turning it on does not make the bot trade anything it was not already trading.' },
  { field: 'hotStockDetectionMode', label: 'Hot stock detection mode', stage: 'sizing', enforcement: 'display-only',
    enforcedBy: 'nest/src/modules/scoring/movers-treatment.service.ts',
    summary: 'top-scoring | volume-spike | all — which qualifying symbols count as candidates.',
    caveat:
      '⚠️ An unrecognised or NULL mode selects NOTHING (deliberately: a typo must not behave like ' +
      '"all"). Canaried in movers-treatment.spec.ts.' },
  { field: 'hotStockAllocation', label: 'Hot stock allocation', stage: 'sizing', enforcement: 'none', enforcedBy: null,
    summary: 'Declared: a separate allocation % for hot-stock trades.',
    caveat: '⚠️ STILL NO READER ANYWHERE. A discovered symbol is sized by the bot\'s normal sizing.' },
  { field: 'hotStockMaxHoldHours', label: 'Hot stock max hold', stage: 'exit', enforcement: 'none', enforcedBy: null,
    summary: 'Declared: a shorter hold limit for hot-stock positions.',
    caveat:
      '⚠️ STILL NO READER ANYWHERE — and notably the time-stop reads `maxHoldHours` only, so this ' +
      'does NOT shorten anything.' },
];

/** Rules that can actually stop or shape a live trade. */
export const LIVE_RULES = BOT_RULES.filter((r) => r.enforcement === 'live');

/** Rules a reader might reasonably assume are applied, but are not. */
export const NOT_LIVE_RULES = BOT_RULES.filter((r) => r.enforcement !== 'live');

/**
 * Counts for a UI badge or a log line, served by `GET /api/trading/strategies/bot-rules`.
 *
 * ⚠️ CORRECTED 2026-10-01. This comment used to name `GET /api/trading/bots/rules`, which **404s**
 * — measured, not assumed. The frontend (`useBotRules()`) already called the right one, so nothing
 * was broken at runtime and nothing ever failed; the only cost was to whoever trusted the comment.
 * A documented endpoint that does not exist is the same defect as a documented field with no
 * reader: it reads as a capability and is not one.
 */
export function ruleEnforcementCounts() {
  return BOT_RULES.reduce<Record<string, number>>((acc, r) => {
    acc[r.enforcement] = (acc[r.enforcement] ?? 0) + 1;
    return acc;
  }, {});
}

