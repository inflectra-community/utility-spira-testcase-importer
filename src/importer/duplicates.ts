/**
 * Duplicate detection for Zephyr imports
 *
 * Every imported Zephyr test case carries `[Source: KEY]` in its description.
 * Before importing, the product's existing test cases are read and any bundle
 * test case whose key is already present is skipped instead of created again.
 * A Test Set is skipped when one with the same name already exists.
 *
 * Skipped test cases still matter to Test Sets that ARE created: their members
 * are linked to the EXISTING test case id, so re-running can finish a partial
 * earlier import.
 *
 * The decision functions are pure. `loadExistingState` is the only part that
 * talks to Spira (GET requests only).
 *
 * Excel imports have no source tag and are not affected.
 */

import type { SpiraApiClient } from '../spira/client.js';
import type { TransformedTestCase } from '../types/transform.js';
import type { ZephyrTestSet } from '../parser/zephyr-bundle.js';
import { buildSourceKeyIndex } from './link-plan.js';

const PAGE_SIZE = 100;
/** How many skipped test cases are listed by name in the output. */
export const SKIPPED_LIST_LIMIT = 10;

// ── Reading what the product already has ────────────────────────────────────

export interface ExistingState {
  /** Source key → ids of test cases carrying that `[Source: KEY]` tag (ascending). */
  sourceKeys: Map<string, number[]>;
  /** Test set names, normalised with {@link normaliseSetName}. */
  testSetNames: Set<string>;
  totalTestCases: number;
}

export function normaliseSetName(name: string): string {
  return name.trim().replace(/\s+/g, ' ').toLowerCase();
}

/** Reads existing test cases and test sets (paged, GET only). */
export async function loadExistingState(client: SpiraApiClient): Promise<ExistingState> {
  const index = await buildSourceKeyIndex(client);

  const testSetNames = new Set<string>();
  for (let start = 1; ; start += PAGE_SIZE) {
    const page = await client.getTestSetsPage(start, PAGE_SIZE);
    for (const ts of page) testSetNames.add(normaliseSetName(ts.name));
    if (page.length < PAGE_SIZE) break;
  }

  return { sourceKeys: index.byKey, testSetNames, totalTestCases: index.totalTestCases };
}

// ── Test cases ──────────────────────────────────────────────────────────────

export interface SkippedTestCase {
  key: string;
  name: string;
  /** The Spira test case that already carries this key (the earliest, if several). */
  existingId: number;
}

export interface TestCasePartition {
  toImport: TransformedTestCase[];
  skipped: SkippedTestCase[];
  /** Source key → existing Spira test case id, for every skipped test case. */
  existingIdByKey: Map<string, number>;
}

/**
 * Splits test cases into those to create and those already in the product.
 *
 * @param keyByRow   sourceRowIndex → Zephyr key (captured before resolution strips it)
 * @param existing   source key → existing test case ids
 * A test case with no known key is always imported.
 */
export function partitionTestCases(
  testCases: TransformedTestCase[],
  keyByRow: Map<number, string>,
  existing: Map<string, number[]>,
): TestCasePartition {
  const toImport: TransformedTestCase[] = [];
  const skipped: SkippedTestCase[] = [];
  const existingIdByKey = new Map<string, number>();

  for (const tc of testCases) {
    const key = keyByRow.get(tc.sourceRowIndex);
    const ids = key ? existing.get(key) : undefined;
    if (key && ids && ids.length > 0) {
      const existingId = Math.min(...ids);
      skipped.push({ key, name: tc.name, existingId });
      existingIdByKey.set(key, existingId);
    } else {
      toImport.push(tc);
    }
  }
  return { toImport, skipped, existingIdByKey };
}

/** Inverts key → row index into row index → key. */
export function invertKeyMap(keyToRowIndex: Map<string, number>): Map<number, string> {
  const out = new Map<number, string>();
  for (const [key, row] of keyToRowIndex) out.set(row, key);
  return out;
}

/**
 * Zephyr key → Spira test case id, used to link Test Set members.
 * Newly created test cases come from `createdByRow`; skipped duplicates map to
 * their existing id. In a dry run nothing is created, so the row index stands in
 * as a placeholder (only used to show which members would be linked).
 */
export function buildKeyToTestCaseId(args: {
  keyToRowIndex: Map<string, number>;
  createdByRow: Map<number, number>;
  existingIdByKey: Map<string, number>;
  dryRun: boolean;
}): Map<string, number> {
  const { keyToRowIndex, createdByRow, existingIdByKey, dryRun } = args;
  const out = new Map<string, number>();
  for (const [key, row] of keyToRowIndex) {
    const existingId = existingIdByKey.get(key);
    if (existingId !== undefined) {
      out.set(key, existingId);
    } else if (dryRun) {
      out.set(key, row);
    } else {
      const created = createdByRow.get(row);
      if (created !== undefined) out.set(key, created);
    }
  }
  return out;
}

// ── Test sets ───────────────────────────────────────────────────────────────

export interface TestSetPartition {
  toCreate: ZephyrTestSet[];
  /** Names of bundle test sets that already exist in the product. */
  skipped: string[];
}

export function partitionTestSets(testSets: ZephyrTestSet[], existingNames: Set<string>): TestSetPartition {
  const toCreate: ZephyrTestSet[] = [];
  const skipped: string[] = [];
  for (const ts of testSets) {
    if (existingNames.has(normaliseSetName(ts.name))) skipped.push(ts.name);
    else toCreate.push(ts);
  }
  return { toCreate, skipped };
}

// ── The whole plan ──────────────────────────────────────────────────────────

export interface DuplicatePlan extends TestCasePartition {
  testSetsToCreate: ZephyrTestSet[];
  testSetsSkipped: string[];
  /** Every bundle test case is already in the product. */
  allTestCasesExist: boolean;
  /** Nothing would be created: all test cases exist and no new test set is needed. */
  nothingToDo: boolean;
}

export function planDuplicates(args: {
  testCases: TransformedTestCase[];
  keyToRowIndex: Map<string, number>;
  testSets: ZephyrTestSet[];
  existing: Pick<ExistingState, 'sourceKeys' | 'testSetNames'>;
}): DuplicatePlan {
  const { testCases, keyToRowIndex, testSets, existing } = args;
  const tcs = partitionTestCases(testCases, invertKeyMap(keyToRowIndex), existing.sourceKeys);
  const sets = partitionTestSets(testSets, existing.testSetNames);
  const allTestCasesExist = testCases.length > 0 && tcs.toImport.length === 0;
  return {
    ...tcs,
    testSetsToCreate: sets.toCreate,
    testSetsSkipped: sets.skipped,
    allTestCasesExist,
    nothingToDo: allTestCasesExist && sets.toCreate.length === 0,
  };
}

// ── Wording (shared by the CLI and the web UI) ──────────────────────────────

/** `N test case(s) already exist in this product and were skipped` */
export function skippedMessage(count: number, dryRun = false): string {
  return dryRun
    ? `${count} test case(s) already exist in this product and would be skipped`
    : `${count} test case(s) already exist in this product and were skipped`;
}

export function nothingToDoMessage(productId: number): string {
  return `This bundle looks already imported into product ${productId}; nothing to do.`;
}

/** First few skipped test cases, as "KEY  name (existing #id)" lines, plus "... and N more". */
export function skippedListLines(skipped: SkippedTestCase[], limit = SKIPPED_LIST_LIMIT): string[] {
  const lines = skipped.slice(0, limit).map(s => `${s.key}  ${s.name} (existing test case #${s.existingId})`);
  if (skipped.length > limit) lines.push(`... and ${skipped.length - limit} more`);
  return lines;
}

export function skippedTestSetMessage(names: string[], dryRun = false): string {
  const verb = dryRun ? 'would be skipped' : 'were skipped';
  return `${names.length} test set(s) already exist in this product and ${verb}: ${names.join(', ')}`;
}

/** What the web UI shows (parse plan and import result). */
export interface DuplicatesSummary {
  productId: number;
  skippedCount: number;
  /** First few skipped test cases as display lines (see {@link skippedListLines}). */
  sample: string[];
  testSetsSkipped: string[];
  nothingToDo: boolean;
}

export function summariseDuplicates(plan: DuplicatePlan, productId: number): DuplicatesSummary {
  return {
    productId,
    skippedCount: plan.skipped.length,
    sample: skippedListLines(plan.skipped),
    testSetsSkipped: plan.testSetsSkipped,
    nothingToDo: plan.nothingToDo,
  };
}