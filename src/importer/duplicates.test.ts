import { describe, it, expect, vi } from 'vitest';
import {
  partitionTestCases, partitionTestSets, planDuplicates, buildKeyToTestCaseId, invertKeyMap,
  loadExistingState, skippedMessage, skippedListLines, nothingToDoMessage, summariseDuplicates,
} from './duplicates.js';
import { importTestSet } from './test-set-importer.js';
import type { TransformedTestCase } from '../types/transform.js';
import type { ZephyrTestSet } from '../parser/zephyr-bundle.js';
import type { SpiraApiClient } from '../spira/client.js';
import type { Logger } from '../logger/index.js';

const tc = (row: number, name = `TC ${row}`): TransformedTestCase =>
  ({ sourceRowIndex: row, name, testCaseStatusId: 1, customProperties: [], testSteps: [] }) as TransformedTestCase;
const set = (name: string, memberKeys: string[]): ZephyrTestSet => ({ key: 'C1', name, memberKeys });
const keys = new Map([['P-T1', 1], ['P-T2', 2], ['P-T3', 3]]);

describe('partitionTestCases', () => {
  it('skips test cases whose source key already exists and records the existing id', () => {
    const r = partitionTestCases([tc(1), tc(2), tc(3)], invertKeyMap(keys), new Map([['P-T2', [40, 41]]]));
    expect(r.toImport.map(t => t.sourceRowIndex)).toEqual([1, 3]);
    expect(r.skipped).toEqual([{ key: 'P-T2', name: 'TC 2', existingId: 40 }]);
    expect(r.existingIdByKey.get('P-T2')).toBe(40);
  });

  it('imports everything when the product is empty', () => {
    const r = partitionTestCases([tc(1), tc(2)], invertKeyMap(keys), new Map());
    expect(r.toImport).toHaveLength(2);
    expect(r.skipped).toEqual([]);
  });

  it('imports a test case that has no known key', () => {
    const r = partitionTestCases([tc(9)], invertKeyMap(keys), new Map([['P-T1', [5]]]));
    expect(r.toImport).toHaveLength(1);
  });
});

describe('partitionTestSets', () => {
  it('matches names case- and space-insensitively', () => {
    const r = partitionTestSets([set('Cycle  One', []), set('Cycle Two', [])], new Set(['cycle one']));
    expect(r.skipped).toEqual(['Cycle  One']);
    expect(r.toCreate.map(s => s.name)).toEqual(['Cycle Two']);
  });
});

describe('planDuplicates', () => {
  const existing = (src: [string, number[]][], sets: string[] = []) =>
    ({ sourceKeys: new Map(src), testSetNames: new Set(sets) });

  it('reports nothing to do when every test case and test set exists', () => {
    const p = planDuplicates({
      testCases: [tc(1), tc(2)], keyToRowIndex: keys, testSets: [set('cycle one', ['P-T1'])],
      existing: existing([['P-T1', [10]], ['P-T2', [11]]], ['cycle one']),
    });
    expect(p.allTestCasesExist).toBe(true);
    expect(p.nothingToDo).toBe(true);
  });

  it('still creates a missing test set when all test cases exist', () => {
    const p = planDuplicates({
      testCases: [tc(1)], keyToRowIndex: keys, testSets: [set('cycle one', ['P-T1'])],
      existing: existing([['P-T1', [10]]]),
    });
    expect(p.allTestCasesExist).toBe(true);
    expect(p.nothingToDo).toBe(false);
    expect(p.testSetsToCreate).toHaveLength(1);
  });

  it('is not "all exist" for an empty bundle', () => {
    const p = planDuplicates({ testCases: [], keyToRowIndex: new Map(), testSets: [], existing: existing([]) });
    expect(p.allTestCasesExist).toBe(false);
  });
});

describe('buildKeyToTestCaseId', () => {
  it('uses existing ids for skipped cases and created ids for the rest', () => {
    const m = buildKeyToTestCaseId({
      keyToRowIndex: keys,
      createdByRow: new Map([[1, 101], [3, 103]]),
      existingIdByKey: new Map([['P-T2', 40]]),
      dryRun: false,
    });
    expect([...m]).toEqual([['P-T1', 101], ['P-T2', 40], ['P-T3', 103]]);
  });

  it('omits test cases that failed to import', () => {
    const m = buildKeyToTestCaseId({ keyToRowIndex: keys, createdByRow: new Map(), existingIdByKey: new Map(), dryRun: false });
    expect(m.size).toBe(0);
  });

  it('uses row placeholders in a dry run but still prefers existing ids', () => {
    const m = buildKeyToTestCaseId({
      keyToRowIndex: keys, createdByRow: new Map(), existingIdByKey: new Map([['P-T2', 40]]), dryRun: true,
    });
    expect(m.get('P-T1')).toBe(1);
    expect(m.get('P-T2')).toBe(40);
  });

  it('links a created test set to the EXISTING id of a skipped member', async () => {
    const added: number[] = [];
    const client = {
      createTestSet: vi.fn().mockResolvedValue({ TestSetId: 61 }),
      addTestCaseToSet: vi.fn(async (_s: number, id: number) => { added.push(id); }),
      getTestCaseMappings: vi.fn().mockResolvedValue([]),
      getTestSetFolders: vi.fn().mockResolvedValue([]),
    } as unknown as SpiraApiClient;
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), apiRequest: vi.fn(), persist: vi.fn() } as unknown as Logger;
    const map = buildKeyToTestCaseId({
      keyToRowIndex: keys, createdByRow: new Map([[1, 101]]), existingIdByKey: new Map([['P-T2', 40]]), dryRun: false,
    });
    const r = await importTestSet(
      { testSet: set('Cycle', ['P-T1', 'P-T2']), keyToTestCaseId: map },
      { client, logger, existingTestSetFolders: [] },
      { dryRun: false },
    );
    expect(added).toEqual([101, 40]);
    expect(r.membersAdded).toBe(2);
    expect(r.deferredKeys).toEqual([]);
  });
});

describe('loadExistingState', () => {
  it('pages test cases and test sets and reads source keys', async () => {
    const page = (n: number, from: number) =>
      Array.from({ length: n }, (_, i) => ({ testCaseId: from + i, name: 'x', description: `[Source: K-${from + i}]` }));
    const client = {
      getTestCasesPage: vi.fn()
        .mockResolvedValueOnce(page(100, 1))
        .mockResolvedValueOnce(page(5, 101)),
      getTestSetsPage: vi.fn().mockResolvedValueOnce([{ testSetId: 1, name: ' My  Set ' }]),
    } as unknown as SpiraApiClient;
    const s = await loadExistingState(client);
    expect(s.totalTestCases).toBe(105);
    expect(s.sourceKeys.get('K-105')).toEqual([105]);
    expect(s.testSetNames.has('my set')).toBe(true);
    expect(client.getTestCasesPage).toHaveBeenCalledTimes(2);
  });

  it('makes one request each for an empty product', async () => {
    const client = {
      getTestCasesPage: vi.fn().mockResolvedValue([]),
      getTestSetsPage: vi.fn().mockResolvedValue([]),
    } as unknown as SpiraApiClient;
    const s = await loadExistingState(client);
    expect(s.sourceKeys.size).toBe(0);
    expect(client.getTestCasesPage).toHaveBeenCalledTimes(1);
    expect(client.getTestSetsPage).toHaveBeenCalledTimes(1);
  });
});

describe('wording', () => {
  it('uses the agreed messages', () => {
    expect(skippedMessage(3)).toBe('3 test case(s) already exist in this product and were skipped');
    expect(skippedMessage(3, true)).toBe('3 test case(s) already exist in this product and would be skipped');
    expect(nothingToDoMessage(12)).toBe('This bundle looks already imported into product 12; nothing to do.');
  });

  it('lists the first 10 skipped and counts the rest', () => {
    const skipped = Array.from({ length: 13 }, (_, i) => ({ key: `K${i}`, name: `n${i}`, existingId: i }));
    const lines = skippedListLines(skipped);
    expect(lines).toHaveLength(11);
    expect(lines[10]).toBe('... and 3 more');
  });

  it('summarises a plan for the web UI', () => {
    const p = planDuplicates({
      testCases: [tc(1)], keyToRowIndex: keys, testSets: [],
      existing: { sourceKeys: new Map([['P-T1', [9]]]), testSetNames: new Set() },
    });
    const s = summariseDuplicates(p, 4);
    expect(s).toMatchObject({ productId: 4, skippedCount: 1, nothingToDo: true });
  });
});
