import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OPS_COMMANDS, formatHelp, resolveOpsCommand } from '../../scripts/ops.mjs';
import { getQueueBuildConfigPath } from '../../scripts/queue-deployment.mjs';
import { listExistingQueueNames } from '../../scripts/ensure-queues.mjs';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('ops command dispatcher', () => {
  it('resolves grouped commands and forwards remaining arguments', () => {
    expect(resolveOpsCommand(['db', 'migrate', '--target', 'cloudflare', '--dry-run'])).toEqual({
      kind: 'command',
      key: 'db migrate',
      args: ['--target', 'cloudflare', '--dry-run'],
    });
    expect(resolveOpsCommand(['user', 'reset-password', '--user', 'admin'])).toEqual({
      kind: 'command',
      key: 'user reset-password',
      args: ['--user', 'admin'],
    });
  });

  it('accepts a leading -- separator from pnpm', () => {
    expect(resolveOpsCommand(['--', 'db', 'generate'])).toEqual({
      kind: 'command',
      key: 'db generate',
      args: [],
    });
  });

  it('shows help when invoked without a command or with --help', () => {
    expect(resolveOpsCommand([])).toEqual({ kind: 'help' });
    expect(resolveOpsCommand(['--help'])).toEqual({ kind: 'help' });
    expect(formatHelp()).toContain('pnpm run ops db migrate');
  });

  it('rejects unknown commands', () => {
    expect(() => resolveOpsCommand(['db', 'drop'])).toThrow(/Unknown ops command/);
  });

  it('only exposes commands that need human judgment', () => {
    expect(Object.keys(OPS_COMMANDS)).toEqual([
      'db generate',
      'db studio',
      'db migrate',
      'user reset-password',
    ]);
    expect(OPS_COMMANDS['db generate'].args).toEqual(['exec', 'drizzle-kit', 'generate']);
    expect(OPS_COMMANDS['db studio'].args).toEqual(['exec', 'drizzle-kit', 'studio']);
    expect(OPS_COMMANDS['db migrate'].args).toEqual(['exec', 'tsx', 'scripts/migrate.ts']);
    expect(OPS_COMMANDS['user reset-password'].args).toEqual([
      'exec',
      'tsx',
      'scripts/reset-password.ts',
    ]);
  });
});

describe('queue deployment scripts', () => {
  it('removes only the task cron (* * * * *) in no-queue mode while keeping unrelated crons', () => {
    const dir = mkdtempSync(join(tmpdir(), 'typecho-queue-cron-'));
    tempDirs.push(dir);
    writeFileSync(join(dir, 'wrangler.jsonc'), JSON.stringify({
      name: 'demo',
      main: './src/worker.ts',
      triggers: { crons: ['* * * * *', '0 3 * * *'] },
      queues: {
        producers: [{ binding: 'QUEUE', queue: 'tasks' }],
        consumers: [{ queue: 'tasks' }],
      },
      env: {
        staging: {
          triggers: { crons: ['* * * * *'] },
        },
      },
    }));

    const outPath = getQueueBuildConfigPath(dir, 'no-queue');
    const derived = JSON.parse(readFileSync(outPath!, 'utf8'));
    expect(derived.queues).toBeUndefined();
    expect(derived.triggers.crons).toEqual(['0 3 * * *']);
    expect(derived.env.staging.triggers.crons).toEqual([]);
  });

  it('stops early when wrangler queues list repeats the same non-empty page', async () => {
    const repeatedTable = [
      '│ id │ name             │',
      '│ 1  │ typecho-cf-tasks │',
    ].join('\n');
    const runner = vi.fn(async () => ({
      status: 0,
      signal: null,
      error: undefined,
      stdout: repeatedTable,
      stderr: '',
    }));

    await expect(listExistingQueueNames({
      runner,
      cwd: process.cwd(),
      globalArgs: [],
    })).rejects.toThrow(/repeated page/i);
    expect(runner).toHaveBeenCalledTimes(2);
  });
});
