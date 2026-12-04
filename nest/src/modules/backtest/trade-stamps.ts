/**
 * trade-stamps.ts — record, per trade, WHICH FILTERS ADMITTED IT (#1365).
 *
 * ── THE DEFECT THIS CLOSES ────────────────────────────────────────────────────────────────────
 * A selection run reports a FILTERED population; its stored `backtesttrade` rows are the ENGINE's.
 * Measured 2026-12-04: a portfolio selection reporting **15** trades had runs holding **125**, and
 * both admission arms stored the **identical 2,289** across 15 days. So a stored selection could not be
 * reopened — `GET /api/backtest/results/:runId` always answered with the engine's population — and
 * the realised-vs-marked split (#1345) could not be computed for a filtered subset at all.
 *
 * ── WHY THE KEY IS `entryDate`, NOT A ROW ID ──────────────────────────────────────────────────
 * The engine persists with `createMany()`, which returns a COUNT, not ids, and the run response's trade
 * objects carry no id. So individual rows cannot be addressed by primary key.
 * ⚠️ `(runId, entryDate)` is safe **because the engine opens at most one trade per bar** — so within a
 * run an entry instant identifies exactly one trade. That assumption is the one thing this design
 * rests on, so it is asserted in `trade-stamps.spec.ts` against a duplicate-entry fixture: a run whose
 * entries are not unique is reported rather than stamped wrongly.
 *
 * ── THE PLAN IS ORDERED, AND THE ORDER IS THE CORRECTNESS ────────────────────────────────────
 * "Every trade of this run" then "the kept ones" then "the admitted ones" — each step narrows. A single
 * pass computing a status per trade would need the row ids this design does not have.
 */

export interface StampTrade {
  entryDate: string;
}

/** One `updateMany` the caller should run. `entryDates` of `null` means "every trade of the run". */
export interface StampUpdate {
  /** Human label, used in logs and tests — never parsed. */
  label: string;
  selectionKept?: 0 | 1;
  admissionStatus?: 'admitted' | 'cap' | 'cooldown';
  entryDates: string[] | null;
}

export interface StampPlanInput {
  /** Every trade the engine produced for this run — the population that was persisted. */
  allTrades: ReadonlyArray<StampTrade>;
  /** Trades the day/cutoff selection filter kept. */
  kept: ReadonlyArray<StampTrade>;
  /** `portfolio` only: the refused trades and why. Empty/absent in `independent` mode. */
  refused?: ReadonlyArray<{ entryDate: string; code: 'cap' | 'cooldown' }>;
  /** Which filters were evaluated. `independent` evaluates the selection filter only. */
  mode: 'independent' | 'portfolio';
}

/**
 * Build the ordered update list for one symbol's run.
 *
 * ⚠️ AN EMPTY INPUT PRODUCES NO UPDATES, not a useless "stamp nothing" call — a run with no trades has
 * no rows to stamp, and issuing `IN ()` would be a pointless round trip (and an error on some drivers).
 */
export function buildStampPlan(input: StampPlanInput): StampUpdate[] {
  const { allTrades, kept, refused, mode } = input;
  if (!allTrades.length) return [];

  const plan: StampUpdate[] = [
    // 1. Everything starts as NOT kept. Unconditional over the run, so a trade the filter dropped needs
    //    no id in any list to be marked — the default is the answer for it.
    { label: 'selection: all → dropped', selectionKept: 0, entryDates: null },
  ];
  if (kept.length) {
    // 2. Then the survivors are lifted to kept. `kept` is always a subset of `allTrades`.
    plan.push({ label: `selection: ${kept.length} kept`, selectionKept: 1, entryDates: kept.map((t) => t.entryDate) });
  }
  if (mode === 'portfolio') {
    /**
     * 3. Everything the SELECTION kept is admitted until a refusal says otherwise.
     *
     * ⚠️ NOT THE WHOLE RUN. The first version used `entryDates: null` here and measured 93 admitted
     * where the row reported 15: the blanket also covered the 78 trades the selection filter had
     * already dropped, so `admitted + refused` summed to the ENGINE's population. Admission only ever
     * evaluated the kept trades (`admitTrades(keptTrades)`), so a dropped trade's verdict is NULL —
     * not evaluated — and stamping it `admitted` would claim a filter looked at it and said yes.
     */
    if (kept.length) {
      plan.push({ label: 'admission: kept → admitted', admissionStatus: 'admitted', entryDates: kept.map((t) => t.entryDate) });
    }
    const byCode = new Map<'cap' | 'cooldown', string[]>();
    for (const r of refused ?? []) {
      const list = byCode.get(r.code) ?? [];
      list.push(r.entryDate);
      byCode.set(r.code, list);
    }
    // 4. …then each refusal overwrites its own trades with the reason.
    for (const [code, dates] of byCode) {
      if (dates.length) plan.push({ label: `admission: ${dates.length} refused (${code})`, admissionStatus: code, entryDates: dates });
    }
  }
  return plan;
}

/**
 * Trades whose entry instant is not unique within the run.
 *
 * ⚠️ REPORTED, NEVER SILENTLY STAMPED. The stamping key is `entryDate`, so a duplicate would apply one
 * trade's verdict to another. The caller counts this and says so; today the engine cannot produce one
 * (one trade per bar), which is exactly why the check must exist — an invariant nobody tests is the one
 * that breaks.
 */
export function duplicateEntries(trades: ReadonlyArray<StampTrade>): string[] {
  const seen = new Set<string>();
  const dupes = new Set<string>();
  for (const t of trades) {
    if (seen.has(t.entryDate)) dupes.add(t.entryDate);
    else seen.add(t.entryDate);
  }
  return [...dupes];
}
