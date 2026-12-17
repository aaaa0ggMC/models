import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { createAdminRouter, type AdminRouterDeps } from '../admin/routes.js';

async function dispatch(body: string, audit = false) {
  const refresh = vi.fn(async () => ({}));
  const listAudit = vi.fn(async () => ({ items: [], total: 0 }));
  const router = createAdminRouter({
    auth: { authenticate: async () => ({ id: 'fixture', name: 'fixture' }) },
    service: { refreshRoutingTelemetry: refresh, listAudit },
  } as unknown as AdminRouterDeps);
  const req = Object.assign(Readable.from([Buffer.from(body)]), {
    method: audit ? 'GET' : 'POST', headers: { authorization: 'Bearer fixture' },
  });
  const writeHead = vi.fn();
  const end = vi.fn();
  const path = audit ? 'audit?limit=-4&offset=-1' : 'routing-telemetry/refresh';
  await router(req as unknown as IncomingMessage, { writeHead, end } as unknown as ServerResponse,
    new URL(`/admin/api/${path}`, 'http://fixture.invalid'));
  expect(end).toHaveBeenCalledTimes(1);
  return { refresh, listAudit, status: writeHead.mock.calls[0]?.[0], text: String(end.mock.calls[0]?.[0]) };
}

it.each(['{"fixture-marker":', 'null', '[]', 'false', '{"provider":42}'])('rejects invalid refresh %s', async body => {
  const result = await dispatch(body);
  expect(result.status).toBe(400);
  expect(result.text).not.toContain('fixture-marker');
  expect(result.refresh).not.toHaveBeenCalled();
});

it('stops on oversized bodies and keeps valid refresh semantics', async () => {
  const result = await dispatch('x'.repeat(300_000));
  expect(result.status).toBe(413);
  expect(result.refresh).not.toHaveBeenCalled();
  expect((await dispatch('')).refresh).toHaveBeenCalledWith(undefined);
  expect((await dispatch('{"provider":" p "}')).refresh).toHaveBeenCalledWith('p');
});

it('normalizes audit pagination before slicing', async () => {
  expect((await dispatch('', true)).listAudit).toHaveBeenCalledWith(1, 0);
});
