import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { SpiraApiClient } from '../spira/client.js';
import type { Logger } from '../logger/index.js';
import type { TemplateMetadata } from '../types/spira.js';
import type { ZephyrGapAnalysis } from '../pipeline-zephyr.js';

// Never touch the real data/ folder: capture redirects in memory.
const store: { saved: Record<string, string>[]; current: Record<string, string> } = { saved: [], current: {} };
vi.mock('../importer/field-redirects.js', async importOriginal => {
  const orig = await importOriginal<typeof import('../importer/field-redirects.js')>();
  return {
    ...orig,
    loadFieldRedirects: vi.fn(() => store.current),
    saveFieldRedirects: vi.fn((_id: number, r: Record<string, string>) => { store.saved.push(r); store.current = r; }),
  };
});

import {
  runZephyrProvisioning, hasProvisioningWork, planProvisioning, provisioningFailures,
  manualFieldsLines, sharedTemplateRefusalLines, planLines, resultLines, customPropertyAdminUrl,
} from './zephyr-provision.js';

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as Logger;

function mockClient(over: Record<string, unknown> = {}): SpiraApiClient {
  return {
    getTemplateId: vi.fn().mockReturnValue(23),
    getCustomProperties: vi.fn().mockResolvedValue([]),
    getProductsUsingTemplate: vi.fn().mockResolvedValue([{ productId: 7, name: 'Mine' }]),
    getCustomLists: vi.fn().mockResolvedValue([]),
    getCustomListValues: vi.fn().mockResolvedValue([]),
    addCustomListValues: vi.fn().mockResolvedValue([]),
    createCustomList: vi.fn().mockResolvedValue({ customListId: 501 }),
    createCustomProperty: vi.fn().mockResolvedValue({}),
    createComponent: vi.fn().mockResolvedValue({}),
    ...over,
  } as unknown as SpiraApiClient;
}

const metadata = { customProperties: [], customLists: new Map() } as unknown as TemplateMetadata;

function gaps(partial: Partial<ZephyrGapAnalysis> = {}): ZephyrGapAnalysis {
  return {
    sourceFields: [], duplicates: [], newProperties: [], missingListValues: [],
    missingComponents: [], unprovisionableLookups: [], ...partial,
  };
}

const region = { name: 'Region', uniqueValues: ['EMEA', 'APAC'], rowCount: 10, multiValued: false };
const notes = { name: 'Notes', uniqueValues: ['a', 'b', 'c'], rowCount: 3, multiValued: false };
const base = { productId: 7, baseUrl: 'https://spira.example.com/' };

function writes(c: SpiraApiClient) {
  const m = c as unknown as Record<string, ReturnType<typeof vi.fn>>;
  return ['addCustomListValues', 'createCustomList', 'createCustomProperty', 'createComponent']
    .reduce((n, k) => n + m[k].mock.calls.length, 0);
}

beforeEach(() => { store.saved = []; store.current = {}; });

describe('hasProvisioningWork', () => {
  it('is false when nothing is missing', () => {
    expect(hasProvisioningWork(gaps())).toBe(false);
  });
  it('is true for components, and for a type change on an existing field', () => {
    expect(hasProvisioningWork(gaps({ missingComponents: ['FI'] }))).toBe(true);
    const sf = { sourceName: 'Country', spira: { id: 1, name: 'Country', typeId: 1, typeName: 'Text' }, redirected: false, uniqueValues: [], rowCount: 1, multiValuedInData: false };
    expect(hasProvisioningWork(gaps({ sourceFields: [sf] }), { Country: 'list' })).toBe(true);
    expect(hasProvisioningWork(gaps({ sourceFields: [sf] }), { Country: 'text' })).toBe(false);
  });
});

describe('runZephyrProvisioning', () => {
  it('refuses a shared template and changes nothing', async () => {
    const client = mockClient({
      getProductsUsingTemplate: vi.fn().mockResolvedValue([{ productId: 7, name: 'Mine' }, { productId: 12, name: 'Other' }]),
    });
    const out = await runZephyrProvisioning(client, { ...base, gaps: gaps({ newProperties: [notes] }), metadata, fieldTypes: { Notes: 'text' } }, logger);
    expect(out.kind).toBe('needs-shared-confirm');
    if (out.kind !== 'needs-shared-confirm') return;
    expect(out.products).toEqual([{ productId: 12, name: 'Other' }]);
    expect(out.templateId).toBe(23);
    expect(writes(client)).toBe(0);
    const text = sharedTemplateRefusalLines(7, 23, out.products).join('\n');
    expect(text).toContain('Other (product 12)');
    expect(text).toContain('--confirm-shared');
  });

  it('goes ahead on a shared template once confirmed', async () => {
    const client = mockClient({
      getProductsUsingTemplate: vi.fn().mockResolvedValue([{ productId: 7, name: 'Mine' }, { productId: 12, name: 'Other' }]),
    });
    const out = await runZephyrProvisioning(client, { ...base, gaps: gaps({ newProperties: [notes] }), metadata, fieldTypes: { Notes: 'text' }, confirmShared: true }, logger);
    expect(out.kind).toBe('applied');
    expect(client.createCustomProperty).toHaveBeenCalledTimes(1);
  });

  it('stops on an already broken template', async () => {
    const client = mockClient({
      getCustomProperties: vi.fn().mockResolvedValue([{ Name: 'Bad', CustomPropertyId: 3, PropertyNumber: 0, CustomPropertyTypeId: 1 }]),
    });
    const out = await runZephyrProvisioning(client, { ...base, gaps: gaps({ missingComponents: ['FI'] }), metadata }, logger);
    expect(out.kind).toBe('template-broken');
    expect(writes(client)).toBe(0);
  });

  it('creates a text field, a list and a component, and reports the manual Select field', async () => {
    const client = mockClient();
    const out = await runZephyrProvisioning(client, {
      ...base, gaps: gaps({ newProperties: [region, notes], missingComponents: ['FI'] }), metadata,
      fieldTypes: { Region: 'list', Notes: 'text' },
    }, logger);
    expect(out.kind).toBe('applied');
    if (out.kind !== 'applied') return;
    expect(client.createCustomProperty).toHaveBeenCalledTimes(1); // Notes only; Region is manual
    expect(client.createCustomList).toHaveBeenCalledWith('Region', ['APAC', 'EMEA']);
    expect(client.createComponent).toHaveBeenCalledWith('FI');
    expect(out.result.manualFields).toHaveLength(1);
    expect(out.adminUrl).toBe('https://spira.example.com/pt/23/Administration/CustomProperties.aspx?artifactTypeId=2');
    const text = manualFieldsLines(out.result, out.adminUrl!).join('\n');
    expect(text).toContain('"Region"');
    expect(text).toContain('Select');
    expect(text).toContain('"Region" (id 501');
    expect(text).toContain('created by this run');
    expect(text).toContain(out.adminUrl!);
    expect(text).toContain('run the same command again');
    expect(provisioningFailures(out.result)).toEqual([]);
  });

  it('is idempotent: a re-run reuses the list and creates nothing twice', async () => {
    const client = mockClient({
      getCustomLists: vi.fn().mockResolvedValue([{ customListId: 501, name: 'Region' }]),
      getCustomListValues: vi.fn().mockResolvedValue({ Name: 'Region', Values: [{ Name: 'EMEA', Active: true }, { Name: 'APAC', Active: true }] }),
    });
    // Second run: Notes now exists in the template, so only Region is still a gap.
    const out = await runZephyrProvisioning(client, {
      ...base, gaps: gaps({ newProperties: [region] }), metadata, fieldTypes: { Region: 'list' },
    }, logger);
    expect(out.kind).toBe('applied');
    if (out.kind !== 'applied') return;
    expect(writes(client)).toBe(0);
    expect(out.result.listsPrepared).toEqual([{ name: 'Region', id: 501, created: false }]);
    expect(out.result.manualFields[0].listId).toBe(501);
    expect(manualFieldsLines(out.result, out.adminUrl!).join('\n')).toContain('already existed, reused');
  });

  it('dry run reads but writes nothing, and returns the plan', async () => {
    const client = mockClient();
    const sf = { sourceName: 'Country', spira: { id: 1, name: 'Country', typeId: 1, typeName: 'Text' }, redirected: false, uniqueValues: ['DE'], rowCount: 1, multiValuedInData: false };
    const out = await runZephyrProvisioning(client, {
      ...base, dryRun: true,
      gaps: gaps({
        sourceFields: [sf], newProperties: [region, notes], missingComponents: ['FI'],
        missingListValues: [{ propertyName: 'Mode', existingValues: [], missingValues: ['x', 'y'], multiValued: false }],
      }),
      metadata, fieldTypes: { Region: 'multilist', Country: 'list' },
    }, logger);
    expect(out.kind).toBe('dry-run');
    expect(writes(client)).toBe(0);
    expect(store.saved).toEqual([]);
    if (out.kind !== 'dry-run') return;
    expect(out.plan.newFields).toEqual([
      { name: 'Region', type: 'multilist', valueCount: 2 },
      { name: 'Notes', type: 'text', valueCount: 3 },
    ]);
    expect(out.plan.replacementFields).toEqual([{ sourceName: 'Country', replaces: 'Country', name: 'Country (Select)', type: 'list' }]);
    expect(out.plan.listValues).toEqual([{ property: 'Mode', missingCount: 2 }]);
    expect(out.plan.components).toEqual(['FI']);
    const text = planLines(out.plan, [], false).join('\n');
    expect(text).toContain('nothing was written to Spira');
    expect(text).toContain('Region');
  });

  it('dry run on a shared template says a real run would refuse', async () => {
    const client = mockClient({
      getProductsUsingTemplate: vi.fn().mockResolvedValue([{ productId: 7, name: 'Mine' }, { productId: 12, name: 'Other' }]),
    });
    const out = await runZephyrProvisioning(client, { ...base, dryRun: true, gaps: gaps({ missingComponents: ['FI'] }), metadata }, logger);
    expect(out.kind).toBe('dry-run');
    if (out.kind !== 'dry-run') return;
    expect(planLines(out.plan, out.otherProducts, false).join('\n')).toContain('--confirm-shared');
  });

  it('persists replacement-field redirects, merged with the existing ones', async () => {
    store.current = { Old: 'Old (Text)' };
    const sf = { sourceName: 'Code', spira: { id: 2, name: 'Code', typeId: 6, typeName: 'List', customListId: 9 }, redirected: false, uniqueValues: ['A'], rowCount: 1, multiValuedInData: false };
    const client = mockClient();
    const out = await runZephyrProvisioning(client, { ...base, gaps: gaps({ sourceFields: [sf] }), metadata, fieldTypes: { Code: 'text' } }, logger);
    expect(out.kind).toBe('applied');
    expect(client.createCustomProperty).toHaveBeenCalledWith({ name: 'Code (Text)', customPropertyTypeId: 1 });
    expect(store.saved).toEqual([{ Old: 'Old (Text)', Code: 'Code (Text)' }]);
    if (out.kind === 'applied') expect(resultLines(out.result).join('\n')).toContain('two fields with that name');
  });

  it('flags a Spira error as a named failed step', async () => {
    const client = mockClient({ createComponent: vi.fn().mockRejectedValue(new Error('HTTP 500')) });
    const out = await runZephyrProvisioning(client, { ...base, gaps: gaps({ missingComponents: ['FI'] }), metadata }, logger);
    expect(out.kind).toBe('applied');
    if (out.kind !== 'applied') return;
    expect(provisioningFailures(out.result)).toEqual(['Could not create component "FI": HTTP 500']);
  });
});

describe('planProvisioning / customPropertyAdminUrl', () => {
  it('defaults new fields to auto inference', () => {
    expect(planProvisioning(gaps({ newProperties: [notes] })).newFields[0].type).toBe('text');
  });
  it('builds the admin URL without a double slash', () => {
    expect(customPropertyAdminUrl('https://h/', 5)).toBe('https://h/pt/5/Administration/CustomProperties.aspx?artifactTypeId=2');
  });
});
