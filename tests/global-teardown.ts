/**
 * Per-run temporary directory lifecycle for Vitest (main process).
 *
 * Vitest's tinypool workers may be terminated without reliably running
 * worker-level `process.once('exit')` handlers. Allocating one unique temp
 * directory per Vitest run and removing it in the returned teardown closure
 * guarantees zero leftover SQLite test files even when tests skip disposeTestDb
 * or exit abruptly, without touching parallel Vitest runs.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export default function setup(): () => void {
  const runDir = mkdtempSync(join(tmpdir(), 'typecho-test-run-'));
  const previous = process.env.TYPECHO_TEST_TMPDIR;
  process.env.TYPECHO_TEST_TMPDIR = runDir;

  return () => {
    try {
      rmSync(runDir, { recursive: true, force: true });
    } catch {
      /* ignore cleanup errors on shutdown */
    }
    if (previous === undefined) {
      delete process.env.TYPECHO_TEST_TMPDIR;
    } else {
      process.env.TYPECHO_TEST_TMPDIR = previous;
    }
  };
}
