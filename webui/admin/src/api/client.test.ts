import { afterEach, expect, it, vi } from 'vitest';
import { adminApi, getSessionToken, setSessionToken } from './client.js';

afterEach(() => {
  setSessionToken(null);
  vi.unstubAllGlobals();
});

it('combines server-limited pages without skipping keys', async () => {
  const mock = vi.fn()
    .mockResolvedValueOnce(Response.json({ items: [{ key_id: 'one' }], total: 2 }))
    .mockResolvedValueOnce(Response.json({ items: [{ key_id: 'two' }], total: 2 }));
  vi.stubGlobal('fetch', mock);
  expect((await adminApi.listVirtualKeys()).items.map(k => k.key_id)).toEqual(['one', 'two']);
  expect(mock.mock.calls[1]?.[0]).toContain('offset=1');
});

it('rejects an incomplete page instead of reporting a partial inventory', async () => {
  vi.stubGlobal('fetch', async () => Response.json({ items: [], total: 1 }));
  await expect(adminApi.listVirtualKeys()).rejects.toThrow('请刷新');
});

it('does not clear a newer session on a late unauthorized response', async () => {
  setSessionToken('first');
  vi.stubGlobal('fetch', async () => Response.json({}, { status: 401 }));
  const pending = adminApi.listProviders();
  setSessionToken('second');
  await expect(pending).rejects.toThrow();
  expect(getSessionToken()).toBe('second');
  await adminApi.probeBalance();
  expect(getSessionToken()).toBeNull();
});
