/**
 * G6-4 reserved-path tests against the real middleware predicate.
 */
import { describe, it, expect, vi } from 'vitest';

vi.mock('cloudflare:workers', () => ({
  env: { DB: {}, BUCKET: {} },
  caches: { default: { match: vi.fn(), put: vi.fn(), delete: vi.fn() } },
}));

import { isReservedCorePath } from '@/middleware';
import {
  clearPluginAdminPaths,
  isReservedPluginAdminPath,
  registerPluginAdminPath,
} from '@/lib/plugin';

describe('reserved core paths (G6-4)', () => {
  it.each([
    '/install',
    '/api/install',
    '/admin',
    '/admin/',
    '/admin/login',
    '/admin/register',
    '/admin/reset-password',
    '/admin/manage-posts',
    '/api/admin',
    '/api/admin/options',
    '/api/users/login',
    '/api/users/logout',
    '/api/users/register',
    '/api/users/reset-password',
    '//admin/login',
    '/%61dmin/login',
    '/api/users/%6cogin',
    '/api//admin/options',
  ])('%s is reserved', (p) => {
    expect(isReservedCorePath(p)).toBe(true);
  });

  it.each([
    '/',
    '/post/1',
    '/api/comment',
    '/dav',
    '/feedback',
    '/admins',          // not /admin/
    '/api/admin-extra', // not /api/admin/
    '/api/users/me',    // not auth endpoint
  ])('%s is plugin-claimable', (p) => {
    expect(isReservedCorePath(p)).toBe(false);
  });

  it('allows registered plugin admin paths while keeping hard-reserved shells blocked', () => {
    const pluginId = 'reserved-paths-test';
    registerPluginAdminPath(pluginId, '/api/admin/custom-tool');
    registerPluginAdminPath(pluginId, '/admin/login');
    try {
      expect(isReservedPluginAdminPath('/admin/login/')).toBe(true);
      expect(isReservedCorePath('/api/admin/custom-tool', { activatedPlugins: new Set([pluginId]) })).toBe(false);
      expect(isReservedCorePath('/admin/login', { activatedPlugins: new Set([pluginId]) })).toBe(true);
    } finally {
      clearPluginAdminPaths(pluginId);
    }
  });
});
