#!/usr/bin/env node
/**
 * db-query.cjs — ONE read-only question against the live database, with no boilerplate.
 *
 * ── WHY THIS EXISTS ─────────────────────────────────────────────────────────────────────────────
 * Measured 2026-12-03, on a single investigation into why one backtest symbol profited so little.
 * Ten ad-hoc queries were written as ten throwaway `.cjs` files, and EVERY one began with the same
 * twelve lines: `process.chdir('nest')`, read `.env` by hand, pull `DATABASE_URL` out with a regex,
 * construct a `PrismaClient`, run `$queryRawUnsafe`, hand-serialise `BigInt`/`Date`, `$disconnect`.
 * That boilerplate is ~400 tokens per query before the question is even asked, and it was retyped
 * ten times because there was no tool for it.
 *
 * ⚠️ MOST OF THAT INVESTIGATION DID NOT NEED SQL AT ALL. Three of the four hops already existed as
 * endpoints (`GET /api/backtest/selection-history` → the test and its totals;
 * `GET /api/backtest/results/:runId` → every trade with `maxFavourablePct` / `maxAdversePct`;
 * `POST /api/backtest/stop-sweep` → the stop screen). **Reach for an endpoint first**: it is
 * bounded, it is contract-tested, and it costs one call. This tool is for the case where no
 * endpoint answers the question — a join across stores, a row count, a "is this actually stored?".
 *
 * ── DECISION (2026-12-03, primary) ──
 * WHAT:      This tool REFUSES anything that is not a read. It is not a `mysql` shell.
 * WHY:        `prisma db push` is destructive in this repo (#769) and 13 tables have no model, so a
 *             generic writer handed to an agent is the highest-severity tool that could be added
 *             here. A read-only tool answers ~every investigation question; a read-write one is one
 *             typo from dropping live data. The capability that is needed is *reading*, so that is
 *             the capability that was built.
 * INSTEAD OF: A general query runner (what "give me a query tool" usually means), or shelling out to
 *             `prisma db execute --stdin`, which happily runs a DELETE.
 * REVERSE BY: Adding an explicit `--allow-write` that requires `--i-understand-this-mutates` AND
 *             names the table — but it must stay off by default, and `validate-schema-safety` should
 *             learn about it first. Nothing today needs it.
 * REGISTER:  docs/SETTLED-DECISIONS.md row 328
 * GUARD:     scripts/db-query.cjs --self-test  (refuses every mutator; allows every read shape)
 *
 * ── USAGE ──────────────────────────────────────────────────────────────────────────────────────
 *   node scripts/db-query.cjs "SELECT ..."              compact table
 *   node scripts/db-query.cjs "SELECT ..." --json       JSON (pipes into node -e easily)
 *   node scripts/db-query.cjs "SELECT ..." --limit 20   cap printed rows (default 200)
 *   node scripts/db-query.cjs "SELECT ..." --count      just the row count
 *   node scripts/db-query.cjs --tables                  list tables with row estimates
 *   node scripts/db-query.cjs --self-test               prove the read/write guard can fail
 *
 * ⚠️ `--limit` bounds what is PRINTED, not what is READ. A query that would return 2 million rows
 * still runs; it just shows 200 and says so. Put a `LIMIT` in the SQL when the cost matters.
 * ⚠️ `DATABASE_URL` comes from `nest/.env` (or the environment). It is never printed — a credential
 * echoed into a transcript is the one leak this repo treats as irreversible.
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const NEST = path.join(ROOT, 'nest');

/** Statements that only ever read. Anything else is refused, by first keyword. */
const READ_KEYWORDS = new Set(['select', 'with', 'show', 'describe', 'desc', 'explain']);

/**
 * Mutating or side-effecting keywords. A query is refused if ANY of these appears as a keyword —
 * checked across the whole text, not just the start, because `WITH x AS (…) DELETE …` is a legal
 * mutator whose first word is `with`, and a `SELECT … INTO OUTFILE` writes a file.
 */
const WRITE_KEYWORDS = [
  'insert', 'update', 'delete', 'drop', 'alter', 'create', 'truncate', 'replace',
  'grant', 'revoke', 'call', 'rename', 'lock', 'unlock', 'analyze', 'optimize',
  'repair', 'flush', 'load', 'handler', 'do', 'set', 'commit', 'rollback', 'savepoint',
];

/**
 * Judge a statement as read-only or not. PURE — so `--self-test` can exercise it without a database.
 *
 * @param {string} sql
 * @returns {{ok: boolean, reason: string|null}}
 */
function classify(sql) {
  const raw = String(sql ?? '').trim();
  if (!raw) return { ok: false, reason: 'the query is empty' };

  // Comments can hide a keyword from a naive scan and can hide a statement from a naive splitter.
  // Refusing them outright is narrower than trying to parse them, and no investigation needs them.
  if (/(^|\s)(--|#)/.test(raw) || /\/\*/.test(raw)) {
    return { ok: false, reason: 'SQL comments are not accepted — they can hide a second statement' };
  }

  // One statement only. A trailing semicolon is fine; an inner one means two statements.
  const body = raw.replace(/;\s*$/, '');
  if (body.includes(';')) {
    return { ok: false, reason: 'only ONE statement per call — a second statement could be a mutator' };
  }

  // String literals are stripped before the keyword scan, so `WHERE note = 'create the user'` is not
  // read as a CREATE. Doing it the other way round refuses legitimate queries and teaches the reader
  // to work around the guard, which is worse than a slightly wider scan.
  const bare = body.replace(/'(?:[^'\\]|\\.)*'/g, "''").replace(/"(?:[^"\\]|\\.)*"/g, '""').toLowerCase();

  for (const kw of WRITE_KEYWORDS) {
    if (new RegExp(`\\b${kw}\\b`).test(bare)) {
      return {
        ok: false,
        reason:
          `"${kw.toUpperCase()}" is not a read — this tool is read-only by design ` +
          '(see the DECISION block at the top of scripts/db-query.cjs)',
      };
    }
  }

  // `SELECT … INTO OUTFILE` / `INTO DUMPFILE` write to disk even though the first word is SELECT.
  if (/\binto\s+(outfile|dumpfile)\b/.test(bare)) {
    return { ok: false, reason: 'SELECT … INTO OUTFILE/DUMPFILE writes a file — refused' };
  }

  const first = (bare.match(/^[\s(]*([a-z]+)/) || [])[1] || '';
  if (!READ_KEYWORDS.has(first)) {
    return { ok: false, reason: `a query must start with ${[...READ_KEYWORDS].join('/')} — got "${first || 'nothing'}"` };
  }
  return { ok: true, reason: null };
}

/** Connect using the same `.env` the API uses, so there is no second source of truth for the URL. */
function resolveDatabaseUrl() {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  const envPath = path.join(NEST, '.env');
  if (!fs.existsSync(envPath)) return null;
  const m = fs.readFileSync(envPath, 'utf8').match(/^\s*DATABASE_URL\s*=\s*(.+)$/m);
  return m ? m[1].trim().replace(/^["']|["']$/g, '') : null;
}

/** Prisma returns BigInt for COUNT(*) and Date for timestamps; both need flattening for JSON/table. */
function flatten(value) {
  if (typeof value === 'bigint') return Number(value);
  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value)) return `<${value.length} bytes>`;
  if (value && typeof value === 'object' && !Array.isArray(value)) return JSON.stringify(value);
  return value;
}

function printTable(rows, limit) {
  if (!rows.length) {
    /**
     * ⚠️ A ZERO-ROW RESULT IS THE MOMENT AN AGENT DECIDES TO BUILD SOMETHING (2026-12-03).
     * "The table has nothing" is read as "the app cannot answer this", and the next step is a new
     * endpoint or a bigger script. So the reminder goes here, where the decision is made — not in a
     * document that is read at a different time. An empty result from the WRONG question looks
     * exactly like an empty result from a question nobody has answered.
     */
    console.log('(0 rows)');
    console.error(
      '[db-query] 0 rows. Before concluding the app cannot answer this, check it is not already served:\n' +
        '  node scripts/validate-api-routes.cjs --find <words>   ·   node scripts/tools-index.cjs --find <words>',
    );
    return;
  }
  const cols = Object.keys(rows[0]);
  const shown = rows.slice(0, limit).map((r) => cols.map((c) => flatten(r[c])));
  const widths = cols.map((c, i) => Math.min(48, Math.max(c.length, ...shown.map((r) => String(r[i] ?? '').length))));
  console.log(cols.map((c, i) => c.padEnd(widths[i])).join('  '));
  console.log(widths.map((w) => '-'.repeat(w)).join('  '));
  for (const r of shown) {
    console.log(r.map((v, i) => String(v ?? '').slice(0, 48).padEnd(widths[i])).join('  '));
  }
  if (rows.length > limit) console.log(`\n… ${rows.length - limit} more row(s) not shown (--limit ${limit})`);
  console.log(`\n${rows.length} row(s)`);
}

// ── the self-test: prove the guard can fail, in BOTH directions ─────────────────────────────────
function selfTest() {
  const cases = [
    // [sql, shouldBeAllowed, why]
    ['SELECT 1', true, 'the simplest read'],
    ['  select * from `symbol` limit 5  ', true, 'lowercase and whitespace are fine'],
    ['WITH x AS (SELECT 1) SELECT * FROM x', true, 'a CTE read'],
    ["SELECT * FROM note WHERE body = 'create the user'", true, 'a WRITE KEYWORD inside a string literal is not one'],
    ['SELECT * FROM note WHERE body = "delete me"', true, 'same, double-quoted (and no SET)'],
    ['SELECT COUNT(*) FROM backtesttrade', true, 'an aggregate'],
    ['SELECT * FROM t WHERE a = 1;', true, 'one trailing semicolon is fine'],
    ['DESCRIBE backtesttrade', true, 'DESCRIBE is a read'],
    ['EXPLAIN SELECT 1', true, 'EXPLAIN is a read'],

    ['DELETE FROM backtesttrade', false, 'DELETE is the whole reason this guard exists'],
    ['UPDATE t SET a = 1', false, 'UPDATE'],
    ['DROP TABLE backtesttrade', false, 'DROP — the #769 shape'],
    ['INSERT INTO t VALUES (1)', false, 'INSERT'],
    ['CREATE TABLE t (a int)', false, 'CREATE'],
    ['TRUNCATE t', false, 'TRUNCATE'],
    ['REPLACE INTO t VALUES (1)', false, 'REPLACE is an upsert'],
    ['WITH x AS (SELECT 1) DELETE FROM t', false, 'a mutator whose FIRST word is WITH'],
    ['SELECT 1; DELETE FROM t', false, 'two statements, the second a mutator'],
    ['SELECT * INTO OUTFILE "/tmp/x" FROM t', false, 'SELECT that writes to disk'],
    ['SELECT 1 -- harmless', false, 'a comment could hide a second statement'],
    ['SELECT 1 /* x */', false, 'a block comment'],
    ["SELECT 'unclosed", true, 'an unterminated literal is left to the database to reject, not guessed at'],
    ['', false, 'empty'],
    ['   ', false, 'whitespace only'],
    ['CALL p()', false, 'CALL runs a procedure, which can write'],
    ['SET @a = 1', false, 'SET is session mutation'],
    ['GRANT ALL ON *.* TO x', false, 'GRANT'],
    /**
     * ⚠️ NOT a case: `describe_symbol` was originally listed here as expected-REFUSE, and it fails —
     * because this guard judges READ vs WRITE, not SQL grammar, and `describe_symbol` starts with a
     * read keyword. It is then rejected by the DATABASE, which is the right place for a syntax error.
     * The case was replaced with a bare identifier that genuinely is not a statement, so the boundary
     * under test is the one this tool actually owns. (Same shape as the repo's other canary
     * corrections: the guard was correct and the test was wrong.)
     */
    ['backtesttrade', false, 'a bare identifier does not start with a read keyword'],
  ];

  let pass = 0;
  const failures = [];
  for (const [sql, expectAllowed, why] of cases) {
    const r = classify(sql);
    if (r.ok === expectAllowed) {
      pass++;
    } else {
      failures.push(
        `  ✗ ${JSON.stringify(sql).slice(0, 52)} — expected ${expectAllowed ? 'ALLOW' : 'REFUSE'}, got ` +
          `${r.ok ? 'ALLOW' : 'REFUSE'} (${r.reason})  [${why}]`,
      );
    }
  }
  console.log(`\n[db-query] --self-test ${pass}/${cases.length} passed`);
  for (const f of failures) console.log(f);

  // The guard must also be observed to fail on a REAL mutator it was not shown above, so the case
  // list cannot be "everything I already thought of" and nothing else.
  const canary = classify('DELETE FROM backtest_best WHERE id = 1');
  if (canary.ok) {
    console.log('\n  ✗ CANARY FAILED — a plain DELETE was allowed. The guard is not working.');
    return 1;
  }
  console.log(`  ✓ canary: a plain DELETE is refused — "${canary.reason}"`);
  return failures.length ? 1 : 0;
}

function usage() {
  console.log(`db-query.cjs — one read-only question against the live database.

  node scripts/db-query.cjs "SELECT ..."                compact table
  node scripts/db-query.cjs "SELECT ..." --json         JSON output
  node scripts/db-query.cjs "SELECT ..." --limit 20     cap printed rows (default 200)
  node scripts/db-query.cjs "SELECT ..." --count        row count only
  node scripts/db-query.cjs --tables                    tables with row estimates
  node scripts/db-query.cjs --self-test                 prove the read/write guard can fail

⚠️ READ-ONLY. INSERT/UPDATE/DELETE/DROP/ALTER/CREATE/TRUNCATE/CALL/SET and comments are refused.
⚠️ LOOK UP FIRST — an endpoint or a tool may already answer this:
     node scripts/validate-api-routes.cjs --find <what you are asking>   (searches ~695 endpoints by purpose)
     node scripts/tools-index.cjs --find <capability>                    (searches 223 tools by purpose)
   Measured 2026-12-03: seven throwaway scripts were written for data
   GET /api/backtest/results/:runId already returned. Reach for this tool THIRD.
⚠️ Run it from the repo root; DATABASE_URL is read from nest/.env, never printed.`);
}

async function main(argv) {
  const args = argv.slice(2);
  if (!args.length || args.includes('--help') || args.includes('-h')) {
    usage();
    return args.length ? 0 : 2;
  }
  if (args.includes('--self-test')) return selfTest();

  const asJson = args.includes('--json');
  const asCount = args.includes('--count');
  const limIdx = args.indexOf('--limit');
  const limit = limIdx >= 0 ? Number(args[limIdx + 1]) : 200;
  if (!Number.isFinite(limit) || limit <= 0) {
    console.error('[db-query] --limit must be a positive number');
    return 2;
  }
  const sql = args.find((a, i) => !a.startsWith('--') && (limIdx < 0 || i !== limIdx + 1));

  if (args.includes('--tables')) {
    const url = resolveDatabaseUrl();
    if (!url) {
      console.error('[db-query] SKIPPED — no DATABASE_URL (checked the environment and nest/.env)');
      return 2;
    }
    const { PrismaClient } = require(path.join(NEST, 'node_modules', '@prisma', 'client'));
    const p = new PrismaClient();
    try {
      const rows = await p.$queryRawUnsafe(
        'SELECT table_name AS `table`, table_rows AS `~rows` FROM information_schema.tables ' +
          'WHERE table_schema = DATABASE() ORDER BY table_name',
      );
      printTable(rows, limit);
      return 0;
    } finally {
      await p.$disconnect();
    }
  }

  if (!sql) {
    console.error('[db-query] no query given\n');
    usage();
    return 2;
  }

  const verdict = classify(sql);
  if (!verdict.ok) {
    // A refusal is exit 1, never 0 — "cannot judge" and "refused" must not look like success.
    console.error(`[db-query] ✖ REFUSED — ${verdict.reason}`);
    return 1;
  }

  const url = resolveDatabaseUrl();
  if (!url) {
    console.error('[db-query] SKIPPED — no DATABASE_URL (checked the environment and nest/.env)');
    return 2;
  }

  const { PrismaClient } = require(path.join(NEST, 'node_modules', '@prisma', 'client'));
  const p = new PrismaClient();
  const started = Date.now();
  try {
    const rows = await p.$queryRawUnsafe(sql);
    const ms = Date.now() - started;
    if (asCount) {
      console.log(Array.isArray(rows) ? rows.length : 1);
    } else if (asJson) {
      console.log(JSON.stringify(rows, (k, v) => (typeof v === 'bigint' ? Number(v) : v), 1));
    } else {
      printTable(Array.isArray(rows) ? rows : [rows], limit);
    }
    if (process.env.DB_QUERY_TIMING) console.error(`[db-query] ${ms} ms`);
    return 0;
  } catch (err) {
    // The database's own message is the useful part; a generic "query failed" hides the column typo.
    console.error(`[db-query] ✖ QUERY FAILED — ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  } finally {
    await p.$disconnect();
  }
}

if (require.main === module) {
  main(process.argv)
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error('[db-query] ✖', err instanceof Error ? err.message : err);
      process.exit(1);
    });
}

module.exports = { classify, resolveDatabaseUrl, flatten };
