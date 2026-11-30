/**
 * Lookup choices: lets the user decide what happens to Zephyr priority and
 * status values that don't match anything in the Spira template.
 *
 * Priorities and statuses are template configuration, so the importer can't
 * create them. Instead each unmatched source value is shown with a dropdown of
 * the template's values (or "leave blank"), and the choice is applied to the
 * parsed test cases at import time.
 */
import type { TransformedTestCase } from '../types/transform.js';
import type { TemplateMetadata } from '../types/spira.js';

export type LookupKind = 'priority' | 'status';

/** Source priority/status per test case, keyed by sourceRowIndex. */
export type LookupSources = Map<number, { priority?: string; status?: string }>;

/** An unmatched source value and how many test cases carry it. */
export interface UnmatchedLookup {
  source: string;
  count: number;
}

/** What the user picked: source value → Spira ID. Absent = leave blank. */
export type LookupChoices = Partial<Record<LookupKind, Record<string, number>>>;

/**
 * Captures each test case's source priority/status. Must run BEFORE
 * resolveZephyrMetadata, which deletes `_zephyrMeta`.
 */
export function captureLookupSources(testCases: TransformedTestCase[]): LookupSources {
  const sources: LookupSources = new Map();
  for (const tc of testCases) {
    const meta = (tc as unknown as { _zephyrMeta?: { priority?: string; status?: string } })._zephyrMeta;
    const priority = meta?.priority?.trim() || undefined;
    const status = meta?.status?.trim() || undefined;
    if (priority || status) sources.set(tc.sourceRowIndex, { priority, status });
  }
  return sources;
}

const idField = { priority: 'testCasePriorityId', status: 'testCaseStatusId' } as const;

/**
 * Source values that resolution left unmatched (a source value but no ID),
 * with counts, sorted by name. Run AFTER resolveZephyrMetadata.
 */
export function findUnmatchedLookups(
  testCases: TransformedTestCase[],
  sources: LookupSources,
): Record<LookupKind, UnmatchedLookup[]> {
  const result = {} as Record<LookupKind, UnmatchedLookup[]>;
  for (const kind of ['priority', 'status'] as const) {
    const counts = new Map<string, number>();
    for (const tc of testCases) {
      const source = sources.get(tc.sourceRowIndex)?.[kind];
      if (source && tc[idField[kind]] == null) counts.set(source, (counts.get(source) ?? 0) + 1);
    }
    result[kind] = [...counts]
      .map(([source, count]) => ({ source, count }))
      .sort((a, b) => a.source.localeCompare(b.source));
  }
  return result;
}

/** Active template values the user can pick from, per kind. */
export function lookupOptions(metadata: TemplateMetadata): Record<LookupKind, Array<{ id: number; name: string }>> {
  return {
    priority: metadata.priorities.filter(p => p.active).map(p => ({ id: p.priorityId, name: p.name })),
    status: metadata.statuses.filter(s => s.active).map(s => ({ id: s.testCaseStatusId, name: s.name })),
  };
}

/**
 * Returns copies of the test cases with the user's choices applied to any
 * that have an unmatched source value. Choices pointing at an ID the template
 * doesn't have are ignored (the request comes from the browser). Values that
 * already resolved are never changed.
 */
export function applyLookupChoices(
  testCases: TransformedTestCase[],
  sources: LookupSources,
  choices: LookupChoices,
  metadata: TemplateMetadata,
): { testCases: TransformedTestCase[]; applied: number } {
  const valid = lookupOptions(metadata);
  let applied = 0;
  const out = testCases.map(tc => {
    let copy: TransformedTestCase | undefined;
    for (const kind of ['priority', 'status'] as const) {
      const source = sources.get(tc.sourceRowIndex)?.[kind];
      if (!source || tc[idField[kind]] != null) continue;
      const id = choices[kind]?.[source];
      if (id == null || !valid[kind].some(o => o.id === id)) continue;
      copy ??= { ...tc };
      copy[idField[kind]] = id;
      applied++;
    }
    return copy ?? tc;
  });
  return { testCases: out, applied };
}

/** Parses the `lookups` query parameter; anything malformed becomes "no choices". */
export function parseLookupChoices(raw: unknown): LookupChoices {
  if (typeof raw !== 'string' || !raw) return {};
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return {}; }
  if (!parsed || typeof parsed !== 'object') return {};
  const out: LookupChoices = {};
  for (const kind of ['priority', 'status'] as const) {
    const m = (parsed as Record<string, unknown>)[kind];
    if (!m || typeof m !== 'object') continue;
    const clean: Record<string, number> = {};
    for (const [k, v] of Object.entries(m as Record<string, unknown>)) {
      if (Number.isInteger(v) && (v as number) > 0) clean[k] = v as number;
    }
    out[kind] = clean;
  }
  return out;
}
