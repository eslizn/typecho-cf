import { createClient } from '@libsql/client/node';
import { drizzle } from 'drizzle-orm/libsql/node';
import * as schema from '@/db/schema';
import { generateCreateSQL } from '@/lib/schema-sql';
import { hashPassword, generateAuthToken } from '@/lib/auth';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, rmSync } from 'node:fs';

const dbPaths = new WeakMap<object, string>();
const trackedDbs = new Map<string, { close: () => void }>();
let templateDbPath: string | null = null;
let templateDbReady: Promise<string> | null = null;
let cachedAdminPasswordHash: Promise<string> | null = null;
let exitHookRegistered = false;

function getTestTmpDir(): string {
  const runDir = process.env.TYPECHO_TEST_TMPDIR;
  if (runDir) {
    mkdirSync(runDir, { recursive: true });
    return runDir;
  }
  return tmpdir();
}

function removeDbFiles(dbPath: string): void {
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      rmSync(`${dbPath}${suffix}`, { force: true });
    } catch {
      /* already removed */
    }
  }
}

function cleanupTrackedTestDbs(): void {
  for (const [dbPath, client] of trackedDbs) {
    try { client.close(); } catch { /* already closed */ }
    removeDbFiles(dbPath);
  }
  trackedDbs.clear();
  if (templateDbPath) {
    removeDbFiles(templateDbPath);
    templateDbPath = null;
    templateDbReady = null;
  }
}

function ensureExitHook(): void {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.once('exit', cleanupTrackedTestDbs);
}

async function ensureTemplateDb(): Promise<string> {
  if (templateDbReady) return templateDbReady;
  ensureExitHook();
  templateDbReady = (async () => {
    const path = join(getTestTmpDir(), `typecho-test-template-${randomUUID()}.db`);
    const client = createClient({ url: `file:${path}` });
    try {
      await client.batch(generateCreateSQL(), 'write');
    } finally {
      try { client.close(); } catch { /* already closed */ }
    }
    templateDbPath = path;
    return path;
  })();
  try {
    return await templateDbReady;
  } catch (error) {
    templateDbReady = null;
    if (templateDbPath) {
      removeDbFiles(templateDbPath);
      templateDbPath = null;
    }
    throw error;
  }
}

/**
 * Create an ephemeral file-based SQLite database with all Typecho tables
 * generated from the canonical Drizzle schema definitions.
 *
 * Uses a temp file instead of :memory: because @libsql/client's transaction()
 * invalidates the internal DB handle (sets #db = null), and for :memory:
 * databases the lazily-created replacement connection would point to a
 * brand-new empty database, losing all previously created tables.
 */
export async function createTestDb() {
  ensureExitHook();
  const basePath = await ensureTemplateDb();
  const dbPath = join(getTestTmpDir(), `typecho-test-${randomUUID()}.db`);
  copyFileSync(basePath, dbPath);
  const client = createClient({ url: `file:${dbPath}` });
  const db = drizzle({ client, schema });
  dbPaths.set(db, dbPath);
  trackedDbs.set(dbPath, client);
  return db;
}

/**
 * Close the database and delete the backing temp file (including WAL/SHM sidecars).
 * Call in afterAll / afterEach to avoid accumulation in CI or watch mode.
 */
export async function disposeTestDb(db: Awaited<ReturnType<typeof createTestDb>>) {
  const dbPath = dbPaths.get(db);
  if (dbPath) {
    const client = trackedDbs.get(dbPath) ?? (db as { $client?: { close: () => void } }).$client;
    try { client?.close(); } catch { /* already closed */ }
    trackedDbs.delete(dbPath);
    removeDbFiles(dbPath);
    dbPaths.delete(db);
  }
}

/** D1-shaped adapter over the SQLite test client, including atomic batches. */
export function createD1TestDouble(
  db: Awaited<ReturnType<typeof createTestDb>>,
  options: { failBatchAt?: number; failBatchCall?: number } = {},
) {
  const client = (db as typeof db & { $client: ReturnType<typeof createClient> }).$client;
  let batchCalls = 0;
  return {
    prepare(query: string) {
      let args: unknown[] = [];
      const statement = {
        bind(...values: unknown[]) {
          // D1 permits 100 bound parameters per statement; SQLite itself
          // accepts more, which would otherwise hide production failures.
          if (values.length > 100) throw new Error('D1_ERROR: too many SQL variables');
          args = values;
          return statement;
        },
        async run() {
          const result = await client.execute({ sql: query, args: args as never[] });
          return { meta: { changes: result.rowsAffected } };
        },
        query,
        get params() { return args; },
      };
      return statement;
    },
    async batch(statements: Array<{ query: string; params?: unknown[] }>) {
      batchCalls += 1;
      const failureIndex = options.failBatchAt === -1 ? statements.length - 1 : options.failBatchAt;
      const batch = statements.map((statement, index) => ({
        sql: failureIndex === index && (options.failBatchCall ?? 1) === batchCalls
          ? 'THIS IS AN INJECTED D1 BATCH FAILURE'
          : statement.query,
        args: (statement.params ?? []) as never[],
      }));
      return client.batch(batch, 'write');
    },
  };
}

// ---- shared seed helpers ----------------------------------------------------

export interface SeedAdminOptions {
  secret: string;
  authCode: string;
  group?: string;
}

function getDefaultAdminPasswordHash(): Promise<string> {
  if (!cachedAdminPasswordHash) {
    cachedAdminPasswordHash = hashPassword('admin123');
  }
  return cachedAdminPasswordHash;
}

/**
 * Seed admin user and secret option. Returns the created user row.
 */
export async function seedAdmin(
  db: TestDatabase,
  { secret, authCode, group = 'administrator' }: SeedAdminOptions,
) {
  await db.insert(schema.options).values({ name: 'secret', user: 0, value: secret });
  await db.insert(schema.users).values({
    name: 'admin',
    password: await getDefaultAdminPasswordHash(),
    mail: 'admin@example.com',
    group,
    authCode,
  });
  return (await db.query.users.findFirst())!;
}

/**
 * Generate the auth cookie header for a seeded user.
 */
export async function makeAuthCookie(
  db: TestDatabase,
  uid: number,
  authCode: string,
  secret: string,
) {
  const token = await generateAuthToken(uid, authCode, secret);
  const [uidPart, hash] = token.split(':');
  return `__typecho_uid=${uidPart}; __typecho_authCode=${hash}`;
}

export type TestDatabase = Awaited<ReturnType<typeof createTestDb>>;
