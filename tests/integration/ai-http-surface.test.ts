// End-to-end coverage for the AI plugin HTTP surface: middleware dispatch,
// bearer auth, and the capability behind it.
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { createTestDb, type TestDatabase } from '../helpers';
import { resetIsolateBoot, RUNTIME_SCHEMA_VERSION } from '@/lib/isolate-boot';

let testDb: TestDatabase;

function createD1Stub() {
  return {
    prepare: (sql: string) => ({
      first: () => Promise.resolve(
        sql.includes('runtimeSchemaVersion')
          ? { value: RUNTIME_SCHEMA_VERSION }
          : ({ name: 'typecho_options' } as any),
      ),
      all: () => Promise.resolve({ results: [] }),
      run: () => Promise.resolve({}),
      bind() { return this; },
    }),
    batch: () => Promise.resolve([]),
    dump: () => Promise.resolve([]),
    exec: () => Promise.resolve({}),
  };
}

let d1Stub = createD1Stub();

vi.mock('@/db', async () => {
  const actual = await vi.importActual<typeof import('@/db')>('@/db');
  return { ...actual, getDb: () => testDb, getPrimaryDb: () => testDb, schema: actual.schema };
});

vi.mock('cloudflare:workers', () => ({
  env: {
    get DB() { return d1Stub; },
    BUCKET: { get: vi.fn(), put: vi.fn(), delete: vi.fn(), list: vi.fn() },
  },
  caches: { default: { match: vi.fn(), put: vi.fn(), delete: vi.fn() } },
}));

import { schema } from '@/db';
import { eq } from 'drizzle-orm';
import { resetCacheVersionMemo } from '@/lib/cache';
import { resetOptionsSnapshot } from '@/lib/options';
import { advanceOptionsSnapshotGeneration } from '@/lib/options-snapshot-generation';
import { onRequest } from '@/middleware';

const SITE = 'http://localhost:4321';
const ACCESS_TOKEN = 'access-secret-token-1234';
const AI_CONFIG = {
  providers: [{
    name: 'example',
    baseUrl: 'https://provider.example.com/v1',
    apiKey: 'upstream-secret',
    models: [{
      model: 'gpt-upstream',
      alias: 'chat',
      enabled: true,
      capabilities: ['ai.chat.generate'],
      modalities: ['text'],
    }],
  }],
  http: { enabled: 'true', basePath: '/ai', tokens: [{ id: 't1', token: ACCESS_TOKEN }] },
};

function makeCtx(path: string, init: RequestInit = {}) {
  const request = new Request(SITE + path, init);
  return {
    request,
    url: new URL(request.url),
    locals: {},
    redirect: (p: string) => new Response(null, { status: 302, headers: { Location: p } }),
    rewrite: (p: string) => new Response(null, { status: 302, headers: { Location: p } }),
  } as any;
}

async function call(path: string, init: RequestInit = {}): Promise<Response> {
  const next = vi.fn(async () => new Response('core fallback', { status: 404 }));
  return await onRequest(makeCtx(path, init), next) as Response;
}

describe('AI plugin HTTP surface', () => {
  beforeAll(async () => {
    testDb = await createTestDb();
    d1Stub = createD1Stub();
    resetIsolateBoot();
    resetCacheVersionMemo();
    await testDb.insert(schema.options).values([
      { name: 'siteUrl', user: 0, value: SITE },
      { name: 'installed', user: 0, value: '1' },
      { name: 'secret', user: 0, value: 'test-secret-32-chars-long!!!!!' },
      { name: 'title', user: 0, value: 'Test Blog' },
      { name: 'theme', user: 0, value: 'typecho-theme-minimal' },
      { name: 'activatedPlugins', user: 0, value: JSON.stringify(['typecho-plugin-ai']) },
      { name: 'plugin:typecho-plugin-ai', user: 0, value: JSON.stringify(AI_CONFIG) },
    ]);
    advanceOptionsSnapshotGeneration();
    resetOptionsSnapshot();
  });

  it('rejects a request without a bearer token', async () => {
    const response = await call('/ai/v1/models');

    expect(response.status).toBe(401);
    expect(response.headers.get('WWW-Authenticate')).toBe('Bearer');
  });

  it('lists the published models for an authenticated caller', async () => {
    const response = await call('/ai/v1/models', {
      headers: { authorization: `Bearer ${ACCESS_TOKEN}` },
    });

    expect(response.status).toBe(200);
    const body = await response.json() as { data: Array<{ id: string }> };
    expect(body.data.map(entry => entry.id)).toEqual(['chat']);
  });

  it('rejects a revoked bearer token despite a warm options snapshot', async () => {
    const nextConfig = {
      ...AI_CONFIG,
      http: { ...AI_CONFIG.http, tokens: [{ id: 'replacement', token: 'replacement-token-1234' }] },
    };
    await testDb.update(schema.options)
      .set({ value: JSON.stringify(nextConfig) })
      .where(eq(schema.options.name, 'plugin:typecho-plugin-ai'));

    try {
      const rejected = await call('/ai/v1/models', {
        headers: { authorization: `Bearer ${ACCESS_TOKEN}` },
      });
      expect(rejected.status).toBe(401);

      const accepted = await call('/ai/v1/models', {
        headers: { authorization: 'Bearer replacement-token-1234' },
      });
      expect(accepted.status).toBe(200);
    } finally {
      await testDb.update(schema.options)
        .set({ value: JSON.stringify(AI_CONFIG) })
        .where(eq(schema.options.name, 'plugin:typecho-plugin-ai'));
    }
  });

  it('stops an authenticated plugin route when the plugin is disabled in D1', async () => {
    await testDb.update(schema.options)
      .set({ value: '[]' })
      .where(eq(schema.options.name, 'activatedPlugins'));
    try {
      const response = await call('/ai/v1/models', {
        headers: { authorization: `Bearer ${ACCESS_TOKEN}` },
      });
      expect(response.status).not.toBe(200);
    } finally {
      await testDb.update(schema.options)
        .set({ value: JSON.stringify(['typecho-plugin-ai']) })
        .where(eq(schema.options.name, 'activatedPlugins'));
    }
  });

  it('proxies a chat completion through the capability', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      id: 'completion-1',
      model: 'gpt-upstream',
      choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'hello' } }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);

    try {
      const response = await call('/ai/v1/chat/completions', {
        method: 'POST',
        headers: { authorization: `Bearer ${ACCESS_TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'chat', messages: [{ role: 'user', content: 'hi' }] }),
      });

      expect(response.status).toBe(200);
      const body = await response.json() as { choices: Array<{ message: { content: string } }> };
      expect(body.choices[0]?.message.content).toBe('hello');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('lets the AI plugin own unknown paths under the base path', async () => {
    const response = await call('/ai/other', {
      headers: { authorization: `Bearer ${ACCESS_TOKEN}` },
    });

    expect(response.status).toBe(404);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(await response.json()).toEqual({
      error: {
        message: 'The requested endpoint was not found.',
        type: 'invalid_request_error',
        param: null,
        code: 'endpoint_not_found',
      },
    });
  });

  it('lets the AI plugin own the base path itself', async () => {
    const response = await call('/ai', {
      headers: { authorization: `Bearer ${ACCESS_TOKEN}` },
    });

    expect(response.status).toBe(404);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect((await response.json() as { error: { code: string } }).error.code).toBe('endpoint_not_found');
  });
});
