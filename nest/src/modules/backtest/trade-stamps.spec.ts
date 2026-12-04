/**
 * trade-stamps.spec.ts — the stamp plan decides what a stored selection can prove.
 *
 * Two properties carry the design:
 *   · the ORDER narrows (all → kept → admitted → refused-by-code), because individual rows have no id
 *     to address and the filter is therefore expressed as successive `updateMany`s over entry instants;
 *   · a duplicate entry instant inside one run is REPORTED, never stamped — the key would otherwise
 *     apply one trade's verdict to another.
 */
import { buildStampPlan, duplicateEntries } from './trade-stamps';

const t = (entryDate: string) => ({ entryDate });

describe('buildStampPlan', () => {
  it('independent mode stamps the selection filter only — admission stays NULL', () => {
    const plan = buildStampPlan({
      allTrades: [t('a'), t('b'), t('c')],
      kept: [t('a'), t('c')],
      mode: 'independent',
    });
    expect(plan.map((u) => u.label)).toEqual(['selection: all → dropped', 'selection: 2 kept']);
    // No update touches admissionStatus: NULL must mean "not evaluated", never "dropped".
    expect(plan.some((u) => u.admissionStatus !== undefined)).toBe(false);
  });

  it('portfolio mode narrows all → kept → admitted → refused', () => {
    const plan = buildStampPlan({
      allTrades: [t('a'), t('b'), t('c'), t('d')],
      kept: [t('a'), t('b'), t('c')],
      refused: [{ entryDate: 'b', code: 'cooldown' }],
      mode: 'portfolio',
    });
    expect(plan.map((u) => u.label)).toEqual([
      'selection: all → dropped',
      'selection: 3 kept',
      'admission: kept → admitted',
      'admission: 1 refused (cooldown)',
    ]);
    // the refusal writes LAST, so it wins over the blanket "admitted"
    expect(plan[plan.length - 1]).toMatchObject({ admissionStatus: 'cooldown', entryDates: ['b'] });
  });

  it('⚠️ CANARY — the admission blanket must NOT touch a trade the selection dropped', () => {
    /**
     * Measured 2026-12-04 against the real database: the blanket covered the whole run, so a selection
     * reporting 15 admitted showed **93** stored as admitted, and `admitted + refused` summed to the
     * ENGINE's 125 instead of the kept 47. Admission never evaluated a dropped trade, so its verdict
     * must be NULL — "not evaluated" — not `admitted`.
     */
    const plan = buildStampPlan({
      allTrades: [t('kept1'), t('kept2'), t('dropped1'), t('dropped2')],
      kept: [t('kept1'), t('kept2')],
      refused: [],
      mode: 'portfolio',
    });
    const admissionBlanket = plan.find((u) => u.admissionStatus === 'admitted');
    expect(admissionBlanket?.entryDates).toEqual(['kept1', 'kept2']);
    expect(admissionBlanket?.entryDates).not.toBeNull();
    // and no step may name a dropped trade at all
    for (const u of plan) expect(u.entryDates ?? []).not.toContain('dropped1');
  });

  it('groups refusals by code rather than one update per trade', () => {
    const plan = buildStampPlan({
      allTrades: [t('a'), t('b'), t('c'), t('d'), t('e')],
      kept: [t('a'), t('b'), t('c'), t('d'), t('e')],
      refused: [
        { entryDate: 'a', code: 'cap' },
        { entryDate: 'b', code: 'cap' },
        { entryDate: 'c', code: 'cooldown' },
      ],
      mode: 'portfolio',
    });
    const refusalUpdates = plan.filter((u) => u.admissionStatus === 'cap' || u.admissionStatus === 'cooldown');
    expect(refusalUpdates).toHaveLength(2);
    expect(refusalUpdates[0].entryDates).toEqual(['a', 'b']);
    expect(refusalUpdates[1].entryDates).toEqual(['c']);
  });

  it('produces no updates at all for a run with no trades', () => {
    // A run with nothing to stamp must not issue `IN ()`, which some drivers reject outright.
    expect(buildStampPlan({ allTrades: [], kept: [], mode: 'portfolio' })).toEqual([]);
  });

  it('skips the kept step when the filter kept nothing, still marking the run dropped', () => {
    const plan = buildStampPlan({ allTrades: [t('a')], kept: [], mode: 'independent' });
    expect(plan).toHaveLength(1);
    expect(plan[0]).toMatchObject({ selectionKept: 0, entryDates: null });
  });

  it('the first step is ALWAYS the whole run, so a dropped trade needs no id anywhere', () => {
    const plan = buildStampPlan({ allTrades: [t('a')], kept: [t('a')], mode: 'portfolio' });
    expect(plan[0].entryDates).toBeNull();
  });
});

describe('duplicateEntries', () => {
  it('reports an entry instant used twice in one run', () => {
    expect(duplicateEntries([t('a'), t('b'), t('a')])).toEqual(['a']);
  });

  it('is silent when every entry is unique — the engine opens one trade per bar', () => {
    expect(duplicateEntries([t('a'), t('b'), t('c')])).toEqual([]);
  });
});
