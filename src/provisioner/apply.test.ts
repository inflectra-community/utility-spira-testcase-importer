/**
 * Tests for applyProvisioning — the direct-to-Spira provisioner.
 */

import { describe, it, expect, vi } from 'vitest';
import { applyProvisioning } from './apply.js';
import type { SpiraApiClient } from '../spira/client.js';
import type { Logger } from '../logger/index.js';
import type { TemplateMetadata } from '../types/spira.js';
import type { ZephyrGapAnalysis } from '../pipeline-zephyr.js';

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as Logger;

function mockClient(overrides?: Partial<SpiraApiClient>): SpiraApiClient {
  return {
    addCustomListValues: vi.fn().mockResolvedValue([]),
    createCustomList: vi.fn().mockResolvedValue({ customListId: 999 }),
    createCustomProperty: vi.fn().mockResolvedValue({}),
    createComponent: vi.fn().mockResolvedValue({ componentId: 1, name: 'c', active: true }),
    getCustomLists: vi.fn().mockResolvedValue([]),
    getCustomListValues: vi.fn().mockResolvedValue([]),
    ...overrides,
  } as unknown as SpiraApiClient;
}

function metadata(): TemplateMetadata {
  return {
    projectId: 1,
    templateId: 1,
    priorities: [],
    statuses: [],
    types: [],
    components: [],
    customProperties: [
      {
        customPropertyId: 1, propertyNumber: 1, name: 'Country',
        artifactTypeName: 'TestCase', customPropertyTypeId: 6, customPropertyTypeName: 'List',
        customListId: 44, isRequired: false,
      },
    ],
    customLists: new Map(),
    users: [],
    existingFolders: [],
  } as unknown as TemplateMetadata;
}

function gaps(partial: Partial<ZephyrGapAnalysis>): ZephyrGapAnalysis {
  return {
    sourceFields: [],
    duplicates: [],
    newProperties: [],
    missingListValues: [],
    missingComponents: [],
    unprovisionableLookups: [],
    ...partial,
  };
}

describe('applyProvisioning', () => {
  it('adds missing values to an existing list property', async () => {
    const client = mockClient();
    const res = await applyProvisioning(client, {
      metadata: metadata(),
      gaps: gaps({ missingListValues: [{ propertyName: 'Country', existingValues: ['DE'], missingValues: ['HU', 'CH'], multiValued: true }] }),
    }, logger);

    expect(client.addCustomListValues).toHaveBeenCalledWith(44, ['HU', 'CH']);
    expect(res.totals.valuesAdded).toBe(2);
    expect(res.valuesAdded[0]).toEqual({ property: 'Country', values: ['HU', 'CH'] });
  });

  it('warns and skips when an existing property has no backing list', async () => {
    const md = metadata();
    md.customProperties[0].customListId = undefined;
    const client = mockClient();
    const res = await applyProvisioning(client, {
      metadata: md,
      gaps: gaps({ missingListValues: [{ propertyName: 'Country', existingValues: [], missingValues: ['HU'], multiValued: false }] }),
    }, logger);

    expect(client.addCustomListValues).not.toHaveBeenCalled();
    expect(res.totals.valuesAdded).toBe(0);
    expect(res.warnings[0]).toMatch(/no backing custom list/i);
  });

  it('creates a new list-backed property, honouring the multi-select override', async () => {
    const client = mockClient();
    const res = await applyProvisioning(client, {
      metadata: metadata(),
      gaps: gaps({ newProperties: [{ name: 'Region', uniqueValues: ['EMEA', 'APAC'], rowCount: 20, multiValued: false }] }),
      multiSelect: ['Region'], // force multilist despite multiValued=false
    }, logger);

    // The list is created; the list FIELD is a manual step (the API can't attach lists).
    expect(client.createCustomList).toHaveBeenCalledWith('Region', ['APAC', 'EMEA']);
    expect(client.createCustomProperty).not.toHaveBeenCalled();
    expect(res.propertiesCreated).toEqual([]);
    expect(res.manualFields).toEqual([
      { fieldName: 'Region', type: 'multilist', listName: 'Region', listId: 999, valueCount: 2, sourceName: 'Region', replaces: undefined },
    ]);
  });

  it('reuses an existing list when Spira returns the raw list object (the real response shape)', async () => {
    const client = mockClient({
      getCustomLists: vi.fn().mockResolvedValue([{ customListId: 89, name: 'Country Code' }]),
      // What GET /custom-lists/{id} actually returns: the list object, not an array.
      getCustomListValues: vi.fn().mockResolvedValue({
        CustomPropertyListId: 89, Name: 'Country Code', Values: [{ CustomPropertyValueId: 1, Name: 'DE', Active: true }],
      } as any),
    });
    const res = await applyProvisioning(client, {
      metadata: metadata(),
      gaps: gaps({ newProperties: [{ name: 'Country Code', uniqueValues: ['DE', 'HU', 'CH'], rowCount: 6, multiValued: true }] }),
      fieldTypes: { 'Country Code': 'multilist' },
    }, logger);

    expect(res.warnings).toEqual([]);
    expect(client.createCustomList).not.toHaveBeenCalled();
    expect(client.addCustomListValues).toHaveBeenCalledWith(89, ['CH', 'HU']);
    expect(res.manualFields[0]).toMatchObject({ fieldName: 'Country Code', type: 'multilist', listId: 89 });
  });

  it('reuses an existing list with the same name instead of creating a second one', async () => {
    const client = mockClient({
      getCustomLists: vi.fn().mockResolvedValue([{ customListId: 70, name: 'region' }]),
      getCustomListValues: vi.fn().mockResolvedValue([{ customPropertyValueId: 1, name: 'EMEA', active: true }]),
    });
    const res = await applyProvisioning(client, {
      metadata: metadata(),
      gaps: gaps({ newProperties: [{ name: 'Region', uniqueValues: ['EMEA', 'APAC'], rowCount: 20, multiValued: false }] }),
      fieldTypes: { Region: 'list' },
    }, logger);

    expect(client.createCustomList).not.toHaveBeenCalled();
    expect(client.addCustomListValues).toHaveBeenCalledWith(70, ['APAC']);
    expect(res.manualFields[0]).toMatchObject({ fieldName: 'Region', type: 'list', listId: 70 });
  });

  describe('per-field type switch (fieldTypes)', () => {
    const codes = Array.from({ length: 40 }, (_, i) => `ZTX${String(i).padStart(3, '0')}/ALT_${i * 7}`);
    const txGap = { name: 'Transaction Code', uniqueValues: codes, rowCount: 60, multiValued: true };

    it('Free text: creates a plain text property and no list, even for multi-valued data', async () => {
      const client = mockClient();
      const res = await applyProvisioning(client, {
        metadata: metadata(),
        gaps: gaps({ newProperties: [txGap] }),
        fieldTypes: { 'Transaction Code': 'text' },
      }, logger);

      expect(client.createCustomList).not.toHaveBeenCalled();
      expect(client.createCustomProperty).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'Transaction Code', customPropertyTypeId: 1 }),
      );
      expect(res.propertiesCreated[0].type).toBe('text');
    });

    it('Select list: creates a single-select list seeded with every distinct value', async () => {
      const client = mockClient();
      const res = await applyProvisioning(client, {
        metadata: metadata(),
        gaps: gaps({ newProperties: [txGap] }),
        fieldTypes: { 'Transaction Code': 'list' },
      }, logger);

      expect(client.createCustomList).toHaveBeenCalledWith('Transaction Code', [...codes].sort());
      expect(client.createCustomProperty).not.toHaveBeenCalled();
      expect(res.manualFields[0]).toMatchObject({ fieldName: 'Transaction Code', type: 'list', listId: 999, valueCount: 40 });
    });

    it('Multi-select list: prepares the list and asks for a Multi-select field by hand', async () => {
      const client = mockClient();
      const res = await applyProvisioning(client, {
        metadata: metadata(),
        gaps: gaps({ newProperties: [txGap] }),
        fieldTypes: { 'Transaction Code': 'multilist' },
      }, logger);

      expect(client.createCustomProperty).not.toHaveBeenCalled();
      expect(res.manualFields[0]).toMatchObject({ fieldName: 'Transaction Code', type: 'multilist' });
      expect(res.totals.manualFields).toBe(1);
    });

    it('Auto (or no choice) keeps the inferred type — high-cardinality codes become text', async () => {
      const client = mockClient();
      const res = await applyProvisioning(client, {
        metadata: metadata(),
        gaps: gaps({ newProperties: [txGap] }),
      }, logger);

      expect(res.propertiesCreated[0].type).toBe('text');
      expect(client.createCustomList).not.toHaveBeenCalled();
    });

    it('does not apply to existing fields: their type is never changed', async () => {
      const client = mockClient();
      const res = await applyProvisioning(client, {
        metadata: metadata(), // "Country" exists as a single-select list
        gaps: gaps({ missingListValues: [{ propertyName: 'Country', existingValues: ['DE'], missingValues: ['HU'], multiValued: false }] }),
        fieldTypes: { Country: 'text' }, // ignored: Country already exists
      }, logger);

      expect(client.createCustomProperty).not.toHaveBeenCalled();
      expect(client.addCustomListValues).toHaveBeenCalledWith(44, ['HU']);
      expect(res.propertiesCreated).toEqual([]);
    });
  });

  describe('replacement fields (existing field, different type chosen)', () => {
    // "Country" exists as a single-select list (type 6, list 44) in metadata().
    const countrySource = {
      sourceName: 'Country Code',
      spira: { id: 1, name: 'Country', typeId: 6, typeName: 'List', customListId: 44 },
      redirected: false,
      uniqueValues: ['DE', 'HU', 'CH'],
      rowCount: 6,
      multiValuedInData: true,
    };

    it('creates "<field> (Multi-Select)" seeded with the source values, and redirects to it', async () => {
      const client = mockClient();
      const res = await applyProvisioning(client, {
        metadata: metadata(),
        gaps: gaps({
          sourceFields: [countrySource],
          missingListValues: [{ propertyName: 'Country', existingValues: ['DE'], missingValues: ['HU', 'CH'], multiValued: true }],
        }),
        fieldTypes: { 'Country Code': 'multilist' },
      }, logger);

      expect(client.createCustomList).toHaveBeenCalledWith('Country (Multi-Select)', ['CH', 'DE', 'HU']);
      expect(client.createCustomProperty).not.toHaveBeenCalled();
      expect(res.manualFields[0]).toMatchObject({
        fieldName: 'Country (Multi-Select)', type: 'multilist', listId: 999, sourceName: 'Country Code', replaces: 'Country',
      });
      expect(res.redirects).toEqual({ 'Country Code': 'Country (Multi-Select)' });
      expect(res.replacementFields[0]).toMatchObject({
        sourceName: 'Country Code', replaces: 'Country', type: 'multilist', reused: false, pending: true,
      });
      expect(res.totals.replacementFields).toBe(1);
      // The old field's list is NOT topped up any more: its values go to the new field.
      expect(client.addCustomListValues).not.toHaveBeenCalled();
      // And no "convert manually" advice for a field we've replaced.
      expect(res.manualConversions).toEqual([]);
    });

    it('creates a plain text replacement with no list', async () => {
      const client = mockClient();
      const res = await applyProvisioning(client, {
        metadata: metadata(),
        gaps: gaps({ sourceFields: [countrySource] }),
        fieldTypes: { 'Country Code': 'text' },
      }, logger);

      expect(client.createCustomList).not.toHaveBeenCalled();
      expect(client.createCustomProperty).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'Country (Text)', customPropertyTypeId: 1 }),
      );
      expect(res.redirects).toEqual({ 'Country Code': 'Country (Text)' });
    });

    it('keeps the existing field when the choice is Keep, or the same type', async () => {
      for (const choice of [undefined, 'auto', 'list'] as const) {
        const client = mockClient();
        const res = await applyProvisioning(client, {
          metadata: metadata(),
          gaps: gaps({ sourceFields: [countrySource] }),
          fieldTypes: choice ? { 'Country Code': choice } : undefined,
        }, logger);
        expect(client.createCustomProperty).not.toHaveBeenCalled();
        expect(res.redirects).toEqual({});
      }
    });

    it('reuses an existing replacement field of the right type and tops up its list', async () => {
      const md = metadata();
      md.customProperties.push({
        customPropertyId: 2, propertyNumber: 2, name: 'Country (Multi-Select)', artifactTypeName: 'TestCase',
        customPropertyTypeId: 7, customPropertyTypeName: 'MultiList', customListId: 55, isRequired: false,
      });
      md.customLists.set(55, [{ customPropertyValueId: 1, name: 'DE', active: true }]);
      const client = mockClient();
      const res = await applyProvisioning(client, {
        metadata: md,
        gaps: gaps({ sourceFields: [countrySource] }),
        fieldTypes: { 'Country Code': 'multilist' },
      }, logger);

      expect(client.createCustomProperty).not.toHaveBeenCalled();
      expect(client.addCustomListValues).toHaveBeenCalledWith(55, ['CH', 'HU']);
      expect(res.replacementFields[0].reused).toBe(true);
      expect(res.redirects).toEqual({ 'Country Code': 'Country (Multi-Select)' });
    });

    it('refuses when a field with the replacement name exists with a different type', async () => {
      const md = metadata();
      md.customProperties.push({
        customPropertyId: 2, propertyNumber: 2, name: 'Country (Text)', artifactTypeName: 'TestCase',
        customPropertyTypeId: 2, customPropertyTypeName: 'Integer', isRequired: false,
      });
      const client = mockClient();
      const res = await applyProvisioning(client, {
        metadata: md,
        gaps: gaps({ sourceFields: [countrySource] }),
        fieldTypes: { 'Country Code': 'text' },
      }, logger);

      expect(client.createCustomProperty).not.toHaveBeenCalled();
      expect(res.redirects).toEqual({});
      expect(res.warnings[0]).toMatch(/already exists with a different type/);
    });

    it('does nothing for a field that is already redirected', async () => {
      const client = mockClient();
      const res = await applyProvisioning(client, {
        metadata: metadata(),
        gaps: gaps({ sourceFields: [{ ...countrySource, redirected: true }] }),
        fieldTypes: { 'Country Code': 'text' },
      }, logger);
      expect(client.createCustomProperty).not.toHaveBeenCalled();
      expect(res.redirects).toEqual({});
    });
  });

  it('creates a free-text property without a backing list', async () => {
    const client = mockClient();
    // Many unique, long-ish values → inferred as text, no list created.
    const uniqueValues = Array.from({ length: 40 }, (_, i) => `free text note number ${i} with detail`);
    const res = await applyProvisioning(client, {
      metadata: metadata(),
      gaps: gaps({ newProperties: [{ name: 'Notes', uniqueValues, rowCount: 40, multiValued: false }] }),
    }, logger);

    expect(client.createCustomList).not.toHaveBeenCalled();
    expect(client.createCustomProperty).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Notes', customPropertyTypeId: 1 }),
    );
    expect(res.propertiesCreated[0].type).toBe('text');
  });

  it('flags an existing single-select field for manual conversion when multi-select is wanted, but still adds values', async () => {
    const client = mockClient();
    // metadata()'s "Country" is type 6 (single-select List), backed by list 44.
    const md = metadata();
    md.customProperties[0].customListId = 44;
    const res = await applyProvisioning(client, {
      metadata: md,
      gaps: gaps({ missingListValues: [{ propertyName: 'Country', existingValues: ['DE'], missingValues: ['HU'], multiValued: true }] }),
      multiSelect: ['Country'],
    }, logger);

    // Values are still added…
    expect(client.addCustomListValues).toHaveBeenCalledWith(44, ['HU']);
    expect(res.totals.valuesAdded).toBe(1);
    // …but the type change is reported, not attempted.
    expect(res.manualConversions).toEqual(['Country']);
  });

  it('does NOT flag manual conversion when the user does not want multi-select', async () => {
    const client = mockClient();
    const md = metadata();
    md.customProperties[0].customListId = 44;
    const res = await applyProvisioning(client, {
      metadata: md,
      gaps: gaps({ missingListValues: [{ propertyName: 'Country', existingValues: [], missingValues: ['HU'], multiValued: false }] }),
      multiSelect: [], // nothing ticked
    }, logger);
    expect(res.manualConversions).toEqual([]);
  });

  it('creates missing components in the project', async () => {
    const client = mockClient();
    const res = await applyProvisioning(client, {
      metadata: metadata(),
      gaps: gaps({ missingComponents: ['CO', 'PM'] }),
    }, logger);

    expect(client.createComponent).toHaveBeenCalledWith('CO');
    expect(client.createComponent).toHaveBeenCalledWith('PM');
    expect(res.componentsCreated).toEqual(['CO', 'PM']);
    expect(res.totals.componentsCreated).toBe(2);
  });

  it('captures a component-create error as a warning', async () => {
    const client = mockClient({ createComponent: vi.fn().mockRejectedValue(new Error('nope')) });
    const res = await applyProvisioning(client, {
      metadata: metadata(),
      gaps: gaps({ missingComponents: ['CO'] }),
    }, logger);

    expect(res.totals.componentsCreated).toBe(0);
    expect(res.warnings[0]).toMatch(/Could not create component "CO".*nope/);
  });

  it('captures a Spira error as a warning instead of throwing', async () => {
    const client = mockClient({ addCustomListValues: vi.fn().mockRejectedValue(new Error('duplicate value')) });
    const res = await applyProvisioning(client, {
      metadata: metadata(),
      gaps: gaps({ missingListValues: [{ propertyName: 'Country', existingValues: [], missingValues: ['HU'], multiValued: false }] }),
    }, logger);

    expect(res.totals.valuesAdded).toBe(0);
    expect(res.warnings[0]).toMatch(/duplicate value/);
  });
});
