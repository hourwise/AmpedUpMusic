/**
 * Remote PRODUCTION database migrations (AMPED-R1).
 *
 * Transport only, exactly like `src/db/staging-cli.ts` before it, and for the
 * same documented reasons:
 *
 *  - NOT `wrangler d1 migrations apply`: that keeps a `d1_migrations` ledger
 *    which knows nothing about this repository's `schema_migrations`, its
 *    per-file checksums or the compound-statement markers migration 0011
 *    depends on. It would apply every file a second time.
 *  - NOT `getPlatformProxy({ remoteBindings: true })`: proven in CF-01 to
 *    write to a local simulation instead of the remote database.
 *
 * Every decision - which migrations exist, their order, their checksums, what
 * the ledger records - stays in `src/db/migrations.ts`, via the SAME
 * `migrate()` the local scripts and the test suite use. The target database
 * is named explicitly on every call: this tool can only ever talk to the
 * `DB` binding of the `production` environment, and it refuses to run at all
 * while the production D1 id in `wrangler.jsonc` is still a TODO-OWNER
 * placeholder, so it cannot quietly point at staging or a half-created
 * resource.
 *
 * KNOWN LIMITATION - READ BEFORE FIRST PRODUCTION RUN
 * One `--command` per statement, so a batch is NOT atomic (see the long note
 * in staging-cli.ts; the same trade-off applies here). The ledger insert is
 * LAST: a failure part-way leaves the schema ahead of the ledger and never
 * the reverse, so re-running retries that migration. For the release-1
 * bootstrap - an EMPTY, brand-new D1 with no traffic and no data - the
 * documented remedy for a partial failure is `wrangler d1 delete` + recreate
 * + re-run. This tool must never be pointed at a production database that
 * holds real orders.
 *
 * Requires an authenticated wrangler (`npx wrangler login`) and the real
 * production database_id pasted into wrangler.jsonc.
 * Docs: Docs/AMPED-V1-PROMO-DEPLOY.md.
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, copyFileSync, readdirSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PROJECT_ROOT, listTables } from './local.ts';
import { loadMigrations, migrate, readAppliedMigrations } from './migrations.ts';

/** The only database this tool will ever write to. No override exists. */
const PRODUCTION_BINDING = 'DB';
const PRODUCTION_ENV = 'production';
const MIGRATIONS_DIR = join(PROJECT_ROOT, 'migrations');
const WRANGLER_BIN = join(PROJECT_ROOT, 'node_modules', 'wrangler', 'bin', 'wrangler.js');

interface D1Row {
  [key: string]: unknown;
}

/**
 * Fail fast if the config still contains a TODO-OWNER placeholder id.
 * Deliberately dumb (string scan of the config we ship) rather than a JSONC
 * parser: its whole job is to make "deploy/migrate before the resource
 * exists" impossible to do by accident.
 */
function assertRealDatabaseConfigured(): void {
  const config = readFileSync(join(PROJECT_ROOT, 'wrangler.jsonc'), 'utf8');
  if (config.includes('TODO-OWNER')) {
    throw new Error(
      'wrangler.jsonc still contains a TODO-OWNER placeholder. Create the production D1 ' +
        '(npx wrangler d1 create ampedup-production), paste its database_id into the ' +
        'env.production block, then re-run. Nothing was sent to Cloudflare.',
    );
  }
}

/** Run one wrangler invocation against the named remote database. */
function execute(args: string[]): D1Row[] {
  // Wrangler's JS entry directly, not `npx`: the same reasoning as
  // staging-cli.ts (no shell, no .cmd shims, SQL never quoted on a command line).
  let output: string;
  try {
    output = execFileSync(
      process.execPath,
      [
        WRANGLER_BIN, 'd1', 'execute', PRODUCTION_BINDING,
        '--env', PRODUCTION_ENV, '--remote', '--json', ...args,
      ],
      { cwd: PROJECT_ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] },
    );
  } catch (error) {
    const detail = (error as { stderr?: string; stdout?: string });
    throw new Error(
      `wrangler d1 execute failed
${detail.stderr ?? ''}
${detail.stdout ?? ''}`.trim(),
    );
  }
  // Wrangler prints a banner before the JSON; take from the first bracket.
  const start = output.indexOf('[');
  if (start === -1) return [];
  const parsed = JSON.parse(output.slice(start)) as Array<{ results?: D1Row[] }>;
  return parsed.flatMap((entry) => entry.results ?? []);
}

/** SQLite string literal. Only ever used for values the runner generates. */
function quote(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'number') return String(value);
  return `'${String(value).replaceAll("'", "''")}'`;
}

/** Substitute anonymous `?` placeholders in order. */
function inline(sql: string, params: readonly unknown[]): string {
  if (params.length === 0) return sql;
  let index = 0;
  return sql.replace(/\?/g, () => quote(params[index++]));
}

class RemoteStatement {
  // Plain fields, not parameter properties: `node src/db/*.ts` runs under
  // Node's strip-only TypeScript, which rejects those.
  readonly sql: string;
  readonly params: readonly unknown[];

  constructor(sql: string, params: readonly unknown[] = []) {
    this.sql = sql;
    this.params = params;
  }

  bind(...params: unknown[]): RemoteStatement {
    return new RemoteStatement(this.sql, params);
  }

  text(): string {
    return inline(this.sql, this.params);
  }

  async run(): Promise<{ success: true }> {
    execute(['--command', this.text()]);
    return { success: true };
  }

  async all<T = D1Row>(): Promise<{ results: T[]; success: true }> {
    return { results: execute(['--command', this.text()]) as T[], success: true };
  }

  async first<T = D1Row>(): Promise<T | null> {
    const rows = execute(['--command', this.text()]);
    return (rows[0] as T) ?? null;
  }
}

/** The narrow slice of `D1Database` the accepted migration runner needs. */
function remoteProductionDatabase(): D1Database {
  return {
    prepare: (sql: string) => new RemoteStatement(sql),
    async batch(statements: RemoteStatement[]) {
      // ONE `--command` PER STATEMENT. Same reasoning as staging-cli.ts:
      // `--file` splits on semicolons and mangles migration 0011's trigger
      // body. Order is preserved and the ledger insert is last.
      for (const statement of statements) execute(['--command', statement.text()]);
      return statements.map(() => ({ success: true }));
    },
  } as unknown as D1Database;
}

/** A directory holding migrations 0001..`upTo` only, for a staged run. */
function migrationsUpTo(upTo: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'amped-production-migrations-'));
  for (const name of readdirSync(MIGRATIONS_DIR).filter((n) => n.endsWith('.sql')).sort()) {
    if (name.slice(0, 4) > upTo) continue;
    copyFileSync(join(MIGRATIONS_DIR, name), join(dir, name));
  }
  return dir;
}

async function runMigrate(upTo?: string): Promise<void> {
  assertRealDatabaseConfigured();
  const db = remoteProductionDatabase();
  const dir = upTo ? migrationsUpTo(upTo) : MIGRATIONS_DIR;
  try {
    const result = await migrate(db, { dir });
    for (const migration of result.applied) {
      console.log(`applied  ${migration.name} (${migration.statements.length} statements)`);
    }
    console.log(
      `production migrate: ${result.applied.length} applied, ${result.alreadyApplied.length} already present`,
    );
  } finally {
    if (upTo) rmSync(dir, { recursive: true, force: true });
  }
}

/** Read-only: ledger rows, checksum match against this checkout, table list. */
async function runInspect(): Promise<void> {
  assertRealDatabaseConfigured();
  const db = remoteProductionDatabase();
  const applied = await readAppliedMigrations(db);
  const expected = loadMigrations();
  console.log(`ledger rows: ${applied.length}`);
  for (const row of applied) {
    console.log(`  ${row.id}  ${row.name}  ${String(row.checksum).slice(0, 12)}...`);
  }
  const tables = await listTables(db);
  console.log(`tables (${tables.length}): ${tables.join(', ')}`);

  const recorded = new Map(applied.map((row) => [row.id, row]));
  const expectedIds = new Set(expected.map((migration) => migration.id));
  const problems = expected.flatMap((migration) => {
    const row = recorded.get(migration.id);
    if (!row) return [`missing ${migration.name}`];
    if (row.name !== migration.name || row.checksum !== migration.checksum) {
      return [`mismatch ${migration.name}`];
    }
    return [];
  });
  for (const row of applied) {
    if (!expectedIds.has(row.id)) problems.push(`unexpected ${row.name}`);
  }
  if (problems.length > 0) {
    throw new Error(`ledger does not match local migrations: ${problems.join(', ')}`);
  }
  console.log(`ledger verified: ${expected.length} local migration files match remote checksums`);
}

const [command, argument] = process.argv.slice(2);

const USAGE = `
Amped Up PRODUCTION database (remote, "${PRODUCTION_BINDING}" in ${PRODUCTION_ENV} only)

  node src/db/production-cli.ts migrate [0011]   apply migrations, optionally up to a prefix
  node src/db/production-cli.ts inspect          verify ledger checksums and list tables

Requires \`npx wrangler login\` and the real production database_id in wrangler.jsonc.
Refuses to run while any TODO-OWNER placeholder remains in the config.
`.trim();

try {
  if (command === 'migrate') await runMigrate(argument);
  else if (command === 'inspect') await runInspect();
  else {
    console.log(USAGE);
    process.exitCode = command ? 1 : 0;
  }
} catch (error) {
  console.error(`production: failed - ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
