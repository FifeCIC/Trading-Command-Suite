#!/usr/bin/env node
/**
 * apply-column.cjs — add ONE column to the live database, idempotently, and nothing else.
 *
 * ── WHY THIS EXISTS ─────────────────────────────────────────────────────────────────────────────
 * `prisma db push` is BANNED here (#769): it treats `schema.prisma` as the whole truth and drops every
 * table with no model, of which there are 13 — including the trade execution queue. So every column has
 * to be applied with an explicit `ALTER TABLE`. Measured 2026-12-04: that left **two** bespoke
 * one-off scripts in this folder (`apply-threshold-column-defaults.cjs`, `fix-local-time-defaults.cjs`)
 * each re-deriving the same connection, the same "does it already exist?" probe and the same ALTER.
 * This is the promotion rule firing on its second use: one narrow tool, and the next column needs no
 * new script.
 *
 * ── DELIBERATELY NARROW ────────────────────────────────────────────────────────────────────────
 * ⚠️ **ADD COLUMN ONLY.** No DROP, no MODIFY, no CHANGE, no RENAME, no index work. A generic schema
 * mutator is the highest-severity tool that could live in this repo, and the need being served is
 * *adding a column*, so that is all this does. The keyword check refuses the rest by name.
 *
 * ⚠️ **`--apply` IS REQUIRED TO WRITE.** Without it the tool prints the exact statement it WOULD run
 * and exits 0. A mutator that acts on a bare invocation is one mistyped command from a lost column.
 *
 * ⚠️ **IDEMPOTENT BY PROBE, NOT BY `IF NOT EXISTS`.** It reads `information_schema.columns` first and
 * reports `already-present` without executing anything. MySQL's `ADD COLUMN IF NOT EXISTS` is
 * MariaDB-only syntax and this is MySQL — a silent failure would look like success.
 *
 * ── USAGE ──────────────────────────────────────────────────────────────────────────────────────
 *   node nest/scripts/apply-column.cjs --table backtesttrade --column selectionKept \
 *        --definition "TINYINT(1) NULL" [--apply] [--after runId]
 *   node nest/scripts/apply-column.cjs --self-test
 *
 * ⚠️ Run from the REPO ROOT (`nest/.env` holds DATABASE_URL). Then, ALWAYS in the same change:
 *   1. add the field to `nest/prisma/schema.prisma` (a column the model cannot see is silently
 *      unreadable — #805 shipped a P&L report counting 82 fabricated rows that way);
 *   2. `node nest/scripts/gen-schema-init.cjs` (the generated DDL is gated by `--check` in prebuild);
 *   3. `npx prisma generate` with the API STOPPED (it holds `query_engine-windows.dll.node`).
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const NEST = path.join(ROOT, 'nest');

/** DDL verbs this tool will never emit, checked by name so a careless flag cannot smuggle one in. */
const FORBIDDEN = ['drop', 'modify', 'change', 'rename', 'truncate', 'delete', 'update', 'insert'];

function resolveDatabaseUrl() {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  const envPath = path.join(NEST, '.env');
  if (!fs.existsSync(envPath)) return null;
  const m = fs.readFileSync(envPath, 'utf8').match(/^\s*DATABASE_URL\s*=\s*(.+)$/m);
  return m ? m[1].trim().replace(/^["']|["']$/g, '') : null;
}

/**
 * Judge the requested addition. PURE, so `--self-test` can exercise it without a database.
 *
 * @returns {{ok: boolean, reason: string|null, sql?: string}}
 */
function buildStatement({ table, column, definition, after }) {
  if (!table || !/^[A-Za-z0-9_]+$/.test(table)) return { ok: false, reason: 'a table name is required (letters, digits, underscore)' };
  if (!column || !/^[A-Za-z0-9_]+$/.test(column)) return { ok: false, reason: 'a column name is required (letters, digits, underscore)' };
  if (!definition) return { ok: false, reason: 'a definition is required, e.g. "TINYINT(1) NULL"' };

  const def = String(definition).trim();
  const lower = def.toLowerCase();
  // The definition is raw DDL, so it is where a mutator would hide. A trailing `, DROP COLUMN x`
  // inside a definition is a legal multi-clause ALTER, so the check has to run over the whole text.
  for (const verb of FORBIDDEN) {
    if (new RegExp(`\\b${verb}\\b`, 'i').test(lower)) {
      return { ok: false, reason: `the definition contains "${verb.toUpperCase()}" — this tool only ADDs columns` };
    }
  }
  if (!/^(tinyint|smallint|mediumint|int|bigint|varchar|char|text|mediumtext|longtext|double|float|decimal|numeric|date|datetime|timestamp|time|boolean|bool|json|blob)\b/i.test(lower)) {
    return { ok: false, reason: `"${def.slice(0, 30)}" does not start with a recognised column type` };
  }
  if (after && !/^[A-Za-z0-9_]+$/.test(after)) return { ok: false, reason: '`--after` must be a column name' };

  const sql =
    `ALTER TABLE \`${table}\` ADD COLUMN \`${column}\` ${def}` + (after ? ` AFTER \`${after}\`` : '');
  return { ok: true, reason: null, sql };
}

function parseArgs(argv) {
  const out = { apply: false, selfTest: false };
  const need = { '--table': 'table', '--column': 'column', '--definition': 'definition', '--after': 'after' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') out.apply = true;
    else if (a === '--self-test') out.selfTest = true;
    else if (need[a]) out[need[a]] = argv[++i];
    else if (a !== '--help') return { error: `unknown flag "${a}"` };
  }
  return out;
}

async function selfTest() {
  const cases = [
    // [label, input, shouldAllow]
    ['a plain nullable column', { table: 'backtesttrade', column: 'selectionKept', definition: 'TINYINT(1) NULL' }, true],
    ['a varchar with a comment', { table: 't', column: 'c', definition: "VARCHAR(12) NULL COMMENT 'a b c'" }, true],
    ['an AFTER placement', { table: 't', column: 'c', definition: 'INT NULL', after: 'runId' }, true],
    ['a definition hiding a DROP in a second clause', { table: 't', column: 'c', definition: 'INT NULL, DROP COLUMN `other`' }, false],
    ['a MODIFY', { table: 't', column: 'c', definition: 'MODIFY COLUMN `x` INT' }, false],
    ['a nonsense type', { table: 't', column: 'c', definition: 'NOTACOLUMN thing' }, false],
    ['a missing column name', { table: 't', definition: 'INT NULL' }, false],
    ['a missing table', { column: 'c', definition: 'INT NULL' }, false],
    ['an injection through the table name', { table: 't; DROP TABLE x', column: 'c', definition: 'INT NULL' }, false],
    ['an injection through --after', { table: 't', column: 'c', definition: 'INT NULL', after: 'runId; DROP TABLE x' }, false],
    ['a missing definition', { table: 't', column: 'c' }, false],
  ];
  let pass = 0;
  const fails = [];
  for (const [label, input, allow] of cases) {
    const r = buildStatement(input);
    if (r.ok === allow) pass++;
    else fails.push(`  ✗ ${label} — expected ${allow ? 'ALLOW' : 'REFUSE'}, got ${r.ok ? 'ALLOW' : `REFUSE (${r.reason})`}`);
  }
  console.log(`\n[apply-column] --self-test ${pass}/${cases.length} passed`);
  for (const f of fails) console.log(f);

  // The statement must be an ADD and nothing else — asserted on the generated text, not on intent.
  const ok = buildStatement({ table: 't', column: 'c', definition: 'INT NULL' });
  if (!/^ALTER TABLE `t` ADD COLUMN `c` INT NULL$/.test(ok.sql || '')) {
    console.log(`  ✗ the emitted statement is not the documented shape: ${ok.sql}`);
    return 1;
  }
  console.log('  ✓ the emitted statement is exactly one ADD COLUMN');
  return fails.length ? 1 : 0;
}

async function main(argv) {
  const args = parseArgs(argv);
  if (args.error) {
    console.error(`[apply-column] ✖ ${args.error}`);
    return 2;
  }
  if (args.selfTest) return selfTest();
  if (!args.table && !args.column) {
    console.log('usage: node nest/scripts/apply-column.cjs --table T --column C --definition "TYPE NULL" [--apply] [--after COL]');
    console.log('       node nest/scripts/apply-column.cjs --self-test');
    return 2;
  }

  const verdict = buildStatement(args);
  if (!verdict.ok) {
    console.error(`[apply-column] ✖ REFUSED — ${verdict.reason}`);
    return 1;
  }

  const url = resolveDatabaseUrl();
  if (!url) {
    console.error('[apply-column] SKIPPED — no DATABASE_URL (checked the environment and nest/.env)');
    return 2;
  }

  const { PrismaClient } = require(path.join(NEST, 'node_modules', '@prisma', 'client'));
  const prisma = new PrismaClient();
  try {
    const existing = await prisma.$queryRawUnsafe(
      'SELECT COLUMN_NAME, COLUMN_TYPE FROM information_schema.columns ' +
        'WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?',
      args.table,
      args.column,
    );
    if (existing.length) {
      console.log(`[apply-column] ✅ already-present — \`${args.table}\`.\`${args.column}\` is ${existing[0].COLUMN_TYPE}. Nothing executed.`);
      return 0;
    }
    if (!args.apply) {
      console.log('[apply-column] DRY RUN — would execute:');
      console.log(`  ${verdict.sql}`);
      console.log('[apply-column] re-run with --apply to write it.');
      return 0;
    }
    await prisma.$executeRawUnsafe(verdict.sql);
    // Read it back: a statement reporting success is a claim, and the column's existence is the evidence.
    const after = await prisma.$queryRawUnsafe(
      'SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE FROM information_schema.columns ' +
        'WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?',
      args.table,
      args.column,
    );
    if (!after.length) {
      console.error(`[apply-column] ✖ FAILED — the statement ran but \`${args.column}\` is not there.`);
      return 1;
    }
    console.log(`[apply-column] ✅ added \`${args.table}\`.\`${args.column}\` ${after[0].COLUMN_TYPE} (nullable: ${after[0].IS_NULLABLE})`);
    console.log('[apply-column] ⚠️ now, in the SAME change: schema.prisma, gen-schema-init.cjs, prisma generate (API stopped).');
    return 0;
  } catch (err) {
    console.error(`[apply-column] ✖ ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  main(process.argv.slice(2))
    .then((c) => process.exit(c))
    .catch((e) => {
      console.error('[apply-column] ✖', e instanceof Error ? e.message : e);
      process.exit(1);
    });
}

module.exports = { buildStatement, parseArgs };
