import { describe, it, expect } from 'vitest';
import {
  applyLookupChoices,
  captureLookupSources,
  findUnmatchedLookups,
  lookupOptions,
  parseLookupChoices,
} from './lookup-choices.js';
import type { TransformedTestCase } from '../types/transform.js';
import type { TemplateMetadata } from '../types/spira.js';

function tc(row: number, priority?: string, status?: string): TransformedTestCase {
  return {
    sourceRowIndex: row,
    name: `TC${row}`,
    testSteps: [],
    customProperties: [],
    _zephyrMeta: { key: `K-${row}`, priority, status },
  } as unknown as TransformedTestCase;
}

const metadata = {
  priorities: [
    { priorityId: 141, name: '1 - Critical', active: true, score: 1 },
    { priorityId: 142, name: '2 - High', active: true, score: 2 },
    { priorityId: 199, name: 'Old', active: false, score: 9 },
  ],
  statuses: [{ testCaseStatusId: 5, name: 'Approved', active: true }],
} as unknown as TemplateMetadata;

/** Simulates resolveZephyrMetadata: "High" resolves, everything else doesn't. */
function resolve(tcs: TransformedTestCase[]) {
  for (const t of tcs) {
    const m = (t as any)._zephyrMeta;
    if (m.priority === 'High') t.testCasePriorityId = 142;
    delete (t as any)._zephyrMeta;
  }
}

describe('lookup choices', () => {
  it('lists unmatched priority/status values with counts', () => {
    const tcs = [tc(1, 'Must Have'), tc(2, 'High'), tc(3, 'Must Have', 'Draft'), tc(4)];
    const sources = captureLookupSources(tcs);
    resolve(tcs);
    expect(findUnmatchedLookups(tcs, sources)).toEqual({
      priority: [{ source: 'Must Have', count: 2 }],
      status: [{ source: 'Draft', count: 1 }],
    });
  });

  it('applies the chosen ID only to unmatched test cases, without mutating the input', () => {
    const tcs = [tc(1, 'Must Have'), tc(2, 'High')];
    const sources = captureLookupSources(tcs);
    resolve(tcs);
    const { testCases, applied } = applyLookupChoices(tcs, sources, { priority: { 'Must Have': 141, High: 141 } }, metadata);
    expect(applied).toBe(1);
    expect(testCases[0].testCasePriorityId).toBe(141);
    expect(testCases[1].testCasePriorityId).toBe(142); // already resolved: unchanged
    expect(tcs[0].testCasePriorityId).toBeUndefined();
  });

  it('ignores IDs that are not active values in the template', () => {
    const tcs = [tc(1, 'Must Have')];
    const sources = captureLookupSources(tcs);
    resolve(tcs);
    expect(applyLookupChoices(tcs, sources, { priority: { 'Must Have': 199 } }, metadata).applied).toBe(0);
    expect(applyLookupChoices(tcs, sources, { priority: { 'Must Have': 9999 } }, metadata).applied).toBe(0);
  });

  it('leaves values blank when no choice is made', () => {
    const tcs = [tc(1, 'Must Have')];
    const sources = captureLookupSources(tcs);
    resolve(tcs);
    const { testCases } = applyLookupChoices(tcs, sources, {}, metadata);
    expect(testCases[0].testCasePriorityId).toBeUndefined();
  });

  it('offers only active template values', () => {
    expect(lookupOptions(metadata).priority.map(o => o.id)).toEqual([141, 142]);
  });

  it('parses the query parameter defensively', () => {
    expect(parseLookupChoices(JSON.stringify({ priority: { 'Must Have': 141, X: 'a', Y: 0 } })))
      .toEqual({ priority: { 'Must Have': 141 } });
    expect(parseLookupChoices('not json')).toEqual({});
    expect(parseLookupChoices(undefined)).toEqual({});
  });
});
