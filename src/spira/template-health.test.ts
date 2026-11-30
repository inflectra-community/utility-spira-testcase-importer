/**
 * Tests for the template health check — a broken custom field makes every test
 * case in the product unopenable, so imports must refuse to run.
 */

import { describe, it, expect, vi } from 'vitest';
import { checkTemplateHealth, describeTemplateProblems, findTemplateProblems } from './template-health.js';
import type { SpiraApiClient } from './client.js';

describe('findTemplateProblems', () => {
  it('passes a healthy template (raw API records)', () => {
    expect(findTemplateProblems([
      { CustomPropertyId: 1, Name: 'Transaction Code', PropertyNumber: 1, CustomPropertyTypeId: 6, CustomList: { CustomPropertyListId: 79 } },
      { CustomPropertyId: 2, Name: 'Notes', PropertyNumber: 2, CustomPropertyTypeId: 1, CustomList: null },
      { CustomPropertyId: 3, Name: 'Country', PropertyNumber: 30, CustomPropertyTypeId: 7, CustomList: { CustomPropertyListId: 80 } },
    ])).toEqual([]);
  });

  it('flags the exact record that broke product 74: slot 0, list field with no list', () => {
    const problems = findTemplateProblems([
      { CustomPropertyId: 195, Name: 'Transaction Code', PropertyNumber: 0, CustomPropertyTypeId: 6, CustomList: null },
    ]);
    expect(problems).toHaveLength(2);
    expect(problems.map(p => p.problem).join(' | ')).toMatch(/field number is 0.*\|.*no custom list/);
    expect(problems[0].customPropertyId).toBe(195);
  });

  it('flags slots outside 1–30 and missing slots', () => {
    const problems = findTemplateProblems([
      { Name: 'A', PropertyNumber: 31, CustomPropertyTypeId: 1 },
      { Name: 'B', CustomPropertyTypeId: 1 },
    ]);
    expect(problems.map(p => p.name)).toEqual(['A', 'B']);
  });

  it('accepts normalised definitions too (customListId / propertyNumber)', () => {
    expect(findTemplateProblems([
      { name: 'X', propertyNumber: 3, customPropertyTypeId: 6, customListId: 12 },
    ])).toEqual([]);
    expect(findTemplateProblems([
      { name: 'Y', propertyNumber: 3, customPropertyTypeId: 7 },
    ])).toHaveLength(1);
  });

  it('ignores deleted definitions', () => {
    expect(findTemplateProblems([{ Name: 'Old', PropertyNumber: 0, CustomPropertyTypeId: 6, IsDeleted: true }])).toEqual([]);
  });
});

describe('checkTemplateHealth', () => {
  it('fetches Test Case custom properties fresh and checks them', async () => {
    const client = {
      getCustomProperties: vi.fn().mockResolvedValue([{ Name: 'Bad', PropertyNumber: 0, CustomPropertyTypeId: 1 }]),
    } as unknown as SpiraApiClient;
    const problems = await checkTemplateHealth(client);
    expect(client.getCustomProperties).toHaveBeenCalledWith('TestCase');
    expect(problems).toHaveLength(1);
  });
});

describe('describeTemplateProblems', () => {
  it('names the field and says why the import is blocked', () => {
    const msg = describeTemplateProblems(
      [{ customPropertyId: 195, name: 'Transaction Code', problem: 'field number is 0 (must be 1–30)' }],
      32,
    );
    expect(msg).toMatch(/Import blocked/);
    expect(msg).toMatch(/#32/);
    expect(msg).toMatch(/"Transaction Code" \(id 195\): field number is 0/);
  });
});
