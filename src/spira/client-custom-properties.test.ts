/**
 * Tests for creating custom properties through Spira's API.
 *
 * Two real failures drive these:
 *  - Omitting PropertyNumber made Spira store slot 0 ("Custom_00").
 *  - Spira's API accepts a list binding on create (and echoes it back) but never
 *    stores it. A list field without its list breaks every test case in the
 *    template, so list fields must not be created through the API at all.
 * So: non-list types only, a chosen slot, and verification by a FRESH read —
 * with the field deleted again if Spira stored it wrong.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { createSpiraClient } from './client.js';
import type { Logger } from '../logger/index.js';

const logger: Logger = {
  info() {}, warn() {}, error() {}, apiRequest() {}, async persist() {},
};
const config = { baseUrl: 'https://spira.example.com', username: 'u', apiKey: 'k', projectId: 5 };

type Call = { method: string; url: string; body?: any };

/**
 * A fake Spira holding the template's stored custom properties.
 * `storeAs` lets a test make Spira store something other than what was sent.
 */
function fakeSpira(opts: {
  slots?: number[];
  storeAs?: (sent: any) => any;
  deleteFails?: boolean;
  projects?: Array<{ ProjectId: number; Name: string; ProjectTemplateId: number }>;
  lists?: Array<{ CustomPropertyListId: number; Name: string }>;
} = {}) {
  const stored: any[] = (opts.slots ?? []).map((n, i) => ({ CustomPropertyId: 100 + i, PropertyNumber: n, Name: `F${n}`, CustomPropertyTypeId: 1 }));
  const calls: Call[] = [];
  let nextId = 500;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url, body });
    const ok = (payload: unknown) => new Response(JSON.stringify(payload), { status: 200 });

    if (method === 'GET' && url.endsWith('/projects/5')) return ok({ ProjectId: 5, Name: 'P', ProjectTemplateId: 9 });
    if (method === 'GET' && url.endsWith('/projects')) return ok(opts.projects ?? []);
    if (method === 'GET' && url.endsWith('/custom-lists')) return ok(opts.lists ?? []);
    if (method === 'GET' && url.includes('/custom-properties/TestCase')) return ok(stored);
    if (method === 'POST' && url.endsWith('/custom-properties')) {
      const id = nextId++;
      const record = opts.storeAs ? opts.storeAs({ ...body }) : { ...body };
      stored.push({ ...record, CustomPropertyId: id });
      // The reply always echoes what was sent — that's what fooled the old check.
      return ok({ ...body, CustomPropertyId: id });
    }
    if (method === 'DELETE' && url.includes('/custom-properties/')) {
      if (opts.deleteFails) return new Response('nope', { status: 500 });
      const id = Number(url.split('/').pop());
      const i = stored.findIndex(p => p.CustomPropertyId === id);
      if (i >= 0) stored.splice(i, 1);
      return ok({});
    }
    return ok({});
  }));
  return { calls, stored };
}

async function connected() {
  const client = createSpiraClient(config, logger);
  await client.authenticate();
  return client;
}

afterEach(() => vi.unstubAllGlobals());

describe('createCustomProperty', () => {
  it('sends the first free slot, no list binding, and returns what Spira stored', async () => {
    const { calls } = fakeSpira({ slots: [1, 2, 4] });
    const client = await connected();
    const created = await client.createCustomProperty({ name: 'Notes', customPropertyTypeId: 1 });

    const post = calls.find(c => c.method === 'POST')!;
    expect(post.url).toContain('/project-templates/9/custom-properties');
    expect(post.body.PropertyNumber).toBe(3);
    expect(post.body.CustomList).toBeUndefined();
    expect(created.propertyNumber).toBe(3);
    expect(created.customPropertyId).toBe(500);
  });

  it('uses slot 1 on an empty template (never 0)', async () => {
    const { calls } = fakeSpira();
    const client = await connected();
    await client.createCustomProperty({ name: 'Notes', customPropertyTypeId: 1 });
    expect(calls.find(c => c.method === 'POST')!.body.PropertyNumber).toBe(1);
  });

  it.each([6, 7])('refuses list type %i without making any write', async (typeId) => {
    const { calls } = fakeSpira();
    const client = await connected();
    await expect(client.createCustomProperty({ name: 'Country', customPropertyTypeId: typeId, customListId: 80 }))
      .rejects.toThrow(/Can't create list field "Country" through the API/);
    expect(calls.some(c => c.method === 'POST' || c.method === 'DELETE')).toBe(false);
  });

  it('checks a fresh read, not the reply: deletes a field stored with slot 0 and says so', async () => {
    const { calls, stored } = fakeSpira({ storeAs: sent => ({ ...sent, PropertyNumber: 0 }) });
    const client = await connected();
    await expect(client.createCustomProperty({ name: 'Notes', customPropertyTypeId: 1 }))
      .rejects.toThrow(/stored custom property "Notes" incorrectly.*has been deleted again/);
    expect(calls.some(c => c.method === 'DELETE' && c.url.endsWith('/custom-properties/500'))).toBe(true);
    expect(stored).toHaveLength(0);
  });

  it('deletes a field stored with the wrong type', async () => {
    const { stored } = fakeSpira({ storeAs: sent => ({ ...sent, CustomPropertyTypeId: 2 }) });
    const client = await connected();
    await expect(client.createCustomProperty({ name: 'Notes', customPropertyTypeId: 1 })).rejects.toThrow(/deleted again/);
    expect(stored).toHaveLength(0);
  });

  it('says plainly when a bad field could NOT be deleted', async () => {
    fakeSpira({ storeAs: sent => ({ ...sent, PropertyNumber: 0 }), deleteFails: true });
    const client = await connected();
    await expect(client.createCustomProperty({ name: 'Notes', customPropertyTypeId: 1 }))
      .rejects.toThrow(/could NOT be deleted — remove field 500/);
  });

  it('fails clearly when all 30 slots are taken (no POST)', async () => {
    const { calls } = fakeSpira({ slots: Array.from({ length: 30 }, (_, i) => i + 1) });
    const client = await connected();
    await expect(client.createCustomProperty({ name: 'X', customPropertyTypeId: 1 })).rejects.toThrow(/No free custom property slot/);
    expect(calls.some(c => c.method === 'POST')).toBe(false);
  });
});

describe('getCustomLists / getProductsUsingTemplate', () => {
  it('maps the template lists', async () => {
    fakeSpira({ lists: [{ CustomPropertyListId: 81, Name: 'Transaction Code' }] });
    const client = await connected();
    expect(await client.getCustomLists()).toEqual([{ customListId: 81, name: 'Transaction Code' }]);
  });

  it('returns only the products on this product\'s template', async () => {
    fakeSpira({
      projects: [
        { ProjectId: 5, Name: 'This', ProjectTemplateId: 9 },
        { ProjectId: 6, Name: 'Shares it', ProjectTemplateId: 9 },
        { ProjectId: 7, Name: 'Other', ProjectTemplateId: 2 },
      ],
    });
    const client = await connected();
    expect(await client.getProductsUsingTemplate()).toEqual([
      { productId: 5, name: 'This' },
      { productId: 6, name: 'Shares it' },
    ]);
  });
});
