/**
 * Template health check
 *
 * A single malformed custom property definition breaks the test case page for
 * EVERY test case in every product using that template (Spira throws a
 * NullReferenceException in ArtifactCustomPropertyInjector). Importing into
 * such a template only adds more test cases nobody can open, so the importer
 * checks the template first and refuses.
 *
 * Seen in practice: a property created through the API without a PropertyNumber
 * was stored with slot 0 ("Custom_00") and no list binding.
 */

import type { SpiraApiClient } from './client.js';

export interface TemplateProblem {
  customPropertyId?: number;
  name: string;
  problem: string;
}

const LIST = 6;
const MULTILIST = 7;

/**
 * Checks custom property definitions (raw API records or normalised ones).
 * Returns one entry per broken property; an empty array means healthy.
 */
export function findTemplateProblems(properties: unknown[]): TemplateProblem[] {
  const problems: TemplateProblem[] = [];
  for (const p of properties as any[]) {
    if (p?.IsDeleted === true) continue;
    const name: string = p?.Name ?? p?.name ?? '(unnamed)';
    const customPropertyId: number | undefined = p?.CustomPropertyId ?? p?.customPropertyId;
    const slot = p?.PropertyNumber ?? p?.propertyNumber;
    const type = p?.CustomPropertyTypeId ?? p?.customPropertyTypeId;
    const listId = p?.CustomList?.CustomPropertyListId ?? p?.customListId;

    if (!(typeof slot === 'number' && Number.isInteger(slot) && slot >= 1 && slot <= 30)) {
      problems.push({ customPropertyId, name, problem: `field number is ${slot ?? 'missing'} (must be 1–30)` });
    }
    if ((type === LIST || type === MULTILIST) && !listId) {
      problems.push({ customPropertyId, name, problem: 'list field with no custom list attached' });
    }
  }
  return problems;
}

/** Fetches the template's Test Case custom properties fresh and checks them. */
export async function checkTemplateHealth(client: SpiraApiClient): Promise<TemplateProblem[]> {
  return findTemplateProblems(await client.getCustomProperties('TestCase'));
}

/** One message for the UI / CLI explaining why the import is refused. */
export function describeTemplateProblems(problems: TemplateProblem[], templateId?: number): string {
  const list = problems
    .map(p => `"${p.name}"${p.customPropertyId ? ` (id ${p.customPropertyId})` : ''}: ${p.problem}`)
    .join('; ');
  return (
    `Import blocked: this product's template${templateId ? ` (#${templateId})` : ''} has a broken custom field, ` +
    `so Spira can't open ANY test case in it — imported test cases would be unusable. ${list}. ` +
    'Fix or delete the field in Administration → Custom Properties, or use a different product.'
  );
}
