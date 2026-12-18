/**
 * Zephyr provisioning, shared by the web UI and the CLI.
 *
 * Wraps applyProvisioning with everything around it: the template health check,
 * the shared-template guard, the "is there anything to do" test, a dry-run plan,
 * and remembering replacement-field redirects per product. The web handler
 * (/api/zephyr/provision-apply) and the CLI (--provision) both call
 * runZephyrProvisioning so they cannot drift apart.
 *
 * Also holds the plain-text wording the CLI prints for the results.
 */
import type { SpiraApiClient } from '../spira/client.js';
import type { Logger } from '../logger/index.js';
import type { TemplateMetadata } from '../types/spira.js';
import type { ZephyrGapAnalysis } from '../pipeline-zephyr.js';
import { checkTemplateHealth, describeTemplateProblems } from '../spira/template-health.js';
import { loadFieldRedirects, saveFieldRedirects, replacementFieldName } from '../importer/field-redirects.js';
import { resolveNewFieldType, type FieldMode } from './index.js';
import { applyProvisioning, type ProvisionApplyResult } from './apply.js';

/** Spira ArtifactTypeId for Test Cases (used in admin deep links). */
const ARTIFACT_TYPE_TEST_CASE = 2;

/**
 * Deep link to the Spira template's Test Case custom-properties admin page,
 * e.g. https://host/pt/23/Administration/CustomProperties.aspx?artifactTypeId=2
 * ("pt" = Product Template; the number is the Template ID).
 */
export function customPropertyAdminUrl(baseUrl: string, templateId: number): string {
  return `${baseUrl.replace(/\/+$/, '')}/pt/${templateId}/Administration/CustomProperties.aspx?artifactTypeId=${ARTIFACT_TYPE_TEST_CASE}`;
}

const typeOfId = (id: number) => (id === 1 ? 'text' : id === 6 ? 'list' : id === 7 ? 'multilist' : undefined);

/** Existing fields the user wants as another type: each needs a replacement field. */
export function findTypeChanges(gaps: ZephyrGapAnalysis, fieldTypes?: Record<string, FieldMode>) {
  return gaps.sourceFields.filter(sf => {
    const mode = fieldTypes?.[sf.sourceName];
    return sf.spira && !sf.redirected && mode && mode !== 'auto' && mode !== typeOfId(sf.spira.typeId);
  });
}

/** True when there is something to create or add. */
export function hasProvisioningWork(gaps: ZephyrGapAnalysis, fieldTypes?: Record<string, FieldMode>): boolean {
  return gaps.newProperties.length > 0 || gaps.missingListValues.length > 0 ||
    gaps.missingComponents.length > 0 || findTypeChanges(gaps, fieldTypes).length > 0;
}

/** What a real run would do. Built from the gap analysis alone; nothing is written. */
export interface ProvisionPlan {
  newFields: Array<{ name: string; type: string; valueCount: number }>;
  replacementFields: Array<{ sourceName: string; replaces: string; name: string; type: string }>;
  listValues: Array<{ property: string; missingCount: number }>;
  components: string[];
}

export function planProvisioning(
  gaps: ZephyrGapAnalysis,
  fieldTypes?: Record<string, FieldMode>,
  multiSelect?: string[],
): ProvisionPlan {
  const wantsMulti = (name: string, dflt: boolean) => (Array.isArray(multiSelect) ? multiSelect.includes(name) : dflt);
  return {
    newFields: gaps.newProperties.map(p => {
      const r = resolveNewFieldType(
        {
          columnName: p.name, uniqueValues: p.uniqueValues, rowCount: p.rowCount,
          multiValued: wantsMulti(p.name, p.multiValued), forceType: fieldTypes?.[p.name] ?? 'auto',
        },
        20,
      );
      return { name: p.name, type: r.type, valueCount: p.uniqueValues.length };
    }),
    replacementFields: findTypeChanges(gaps, fieldTypes).map(sf => {
      const mode = fieldTypes![sf.sourceName] as Exclude<FieldMode, 'auto'>;
      return { sourceName: sf.sourceName, replaces: sf.spira!.name, name: replacementFieldName(sf.spira!.name, mode), type: mode };
    }),
    listValues: gaps.missingListValues
      .filter(m => m.missingValues.length > 0)
      .map(m => ({ property: m.propertyName, missingCount: m.missingValues.length })),
    components: [...gaps.missingComponents],
  };
}

export interface ZephyrProvisionInput {
  gaps: ZephyrGapAnalysis;
  metadata: TemplateMetadata;
  /** The product being imported into. */
  productId: number;
  /** Spira base URL, for the admin deep link. */
  baseUrl: string;
  multiSelect?: string[];
  fieldTypes?: Record<string, FieldMode>;
  /** The user has confirmed changing a template other products also use. */
  confirmShared?: boolean;
  /** Plan only: reads from Spira (GET) but writes nothing, not even redirects. */
  dryRun?: boolean;
}

export type ZephyrProvisionOutcome =
  /** The template is already broken; nothing was changed. */
  | { kind: 'template-broken'; error: string }
  /** Other products share the template and the user hasn't confirmed. Nothing was changed. */
  | {
      kind: 'needs-shared-confirm';
      templateId: number;
      products: Array<{ productId: number; name: string }>;
      error: string;
    }
  /** dryRun: what would be done. */
  | { kind: 'dry-run'; plan: ProvisionPlan; templateId: number; otherProducts: Array<{ productId: number; name: string }> }
  | {
      kind: 'applied';
      result: ProvisionApplyResult;
      /** Set when an admin has something to do in Spira. */
      adminUrl?: string;
      /** Set when Spira stored a field we created incorrectly. */
      templateBroken?: string;
    };

/**
 * Runs provisioning against the connected Spira product (client already
 * authenticated). Callers check hasProvisioningWork first.
 */
export async function runZephyrProvisioning(
  client: SpiraApiClient,
  input: ZephyrProvisionInput,
  logger: Logger,
): Promise<ZephyrProvisionOutcome> {
  const { gaps, metadata, productId, baseUrl, multiSelect, fieldTypes, confirmShared, dryRun } = input;

  // Don't build on a template that's already broken.
  const before = await checkTemplateHealth(client);
  if (before.length > 0) {
    return { kind: 'template-broken', error: describeTemplateProblems(before, client.getTemplateId()) };
  }

  // Fields and lists belong to the TEMPLATE, not the product. If other
  // products share it, every change lands on them too, so ask first.
  const others = (await client.getProductsUsingTemplate()).filter(p => p.productId !== productId);
  if (dryRun) {
    return { kind: 'dry-run', plan: planProvisioning(gaps, fieldTypes, multiSelect), templateId: client.getTemplateId(), otherProducts: others };
  }
  if (others.length > 0 && !confirmShared) {
    return {
      kind: 'needs-shared-confirm',
      templateId: client.getTemplateId(),
      products: others,
      error: `This product's template (#${client.getTemplateId()}) is also used by ${others.length} other product(s). ` +
        'Fields and lists created here will appear in all of them.',
    };
  }

  const result = await applyProvisioning(client, { gaps, metadata, multiSelect, fieldTypes }, logger);

  // Remember which source fields now go to replacement fields.
  if (Object.keys(result.redirects).length > 0) {
    saveFieldRedirects(productId, { ...loadFieldRedirects(productId), ...result.redirects });
  }

  // Re-check: if Spira stored a field we just created incorrectly, say so now,
  // before anyone imports into it.
  const after = await checkTemplateHealth(client);
  const templateBroken = after.length > 0 ? describeTemplateProblems(after, client.getTemplateId()) : undefined;

  const adminUrl = result.manualConversions.length || result.manualFields.length || templateBroken
    ? customPropertyAdminUrl(baseUrl, client.getTemplateId())
    : undefined;
  return { kind: 'applied', result, adminUrl, templateBroken };
}

/**
 * Steps that failed while provisioning (applyProvisioning records Spira errors
 * as "Could not ..." warnings and carries on). The CLI stops on these.
 */
export function provisioningFailures(result: ProvisionApplyResult): string[] {
  return result.warnings.filter(w => w.startsWith('Could not'));
}

// --- CLI wording ---------------------------------------------------------

const TYPE_LABEL: Record<string, string> = {
  text: 'free text', list: 'Select', multilist: 'Multi-select', integer: 'integer', boolean: 'boolean', date: 'date',
};
const label = (t: string) => TYPE_LABEL[t] ?? t;
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** Lines for the shared-template refusal. */
export function sharedTemplateRefusalLines(
  productId: number,
  templateId: number,
  products: Array<{ productId: number; name: string }>,
): string[] {
  return [
    `The template of product ${productId} (#${templateId}) is also used by ${plural(products.length, 'other product')}:`,
    ...products.map(p => `  - ${p.name} (product ${p.productId})`),
    'Fields and lists created by provisioning appear in all of them.',
    'Nothing was changed and nothing was imported.',
    'If that is what you want, run the same command again with --confirm-shared.',
  ];
}

export const SHARED_REFUSAL_HEADLINE = 'Provisioning stopped: the template is shared with other products';

/** Lines for the dry-run plan. */
export function planLines(plan: ProvisionPlan, otherProducts: Array<{ productId: number; name: string }>, confirmShared: boolean): string[] {
  const lines: string[] = [];
  if (plan.newFields.length) {
    lines.push('Fields that would be set up:');
    for (const f of plan.newFields) {
      const manual = f.type === 'list' || f.type === 'multilist' ? ' (list created; an admin must create the field)' : '';
      lines.push(`  - ${f.name}: ${label(f.type)}, ${plural(f.valueCount, 'distinct value')}${manual}`);
    }
  }
  if (plan.replacementFields.length) {
    lines.push('Replacement fields that would be set up (the existing field stays; two fields of that name will exist):');
    for (const r of plan.replacementFields) lines.push(`  - "${r.name}" (${label(r.type)}) for "${r.replaces}"`);
  }
  if (plan.listValues.length) {
    lines.push('List values that would be added:');
    for (const l of plan.listValues) lines.push(`  - ${l.property}: ${plural(l.missingCount, 'value')}`);
  }
  if (plan.components.length) {
    lines.push(`Components that would be created (${plan.components.length}): ${plan.components.join(', ')}`);
  }
  if (otherProducts.length && !confirmShared) {
    lines.push(
      `A real run would refuse: the template is also used by ${otherProducts.map(p => `${p.name} (product ${p.productId})`).join(', ')}. ` +
      'It needs --confirm-shared.',
    );
  } else if (otherProducts.length) {
    lines.push(`The template is also used by ${otherProducts.map(p => `${p.name} (product ${p.productId})`).join(', ')}; they would get these changes too.`);
  }
  lines.push('Dry run: nothing was written to Spira.');
  return lines;
}

/** Lines summarising what provisioning did. */
export function resultLines(result: ProvisionApplyResult): string[] {
  const lines: string[] = [];
  if (result.propertiesCreated.length) {
    lines.push(`Fields created (${result.propertiesCreated.length}):`);
    for (const p of result.propertiesCreated) lines.push(`  - ${p.name} (${label(p.type)})`);
  }
  const created = result.listsPrepared.filter(l => l.created);
  const reused = result.listsPrepared.filter(l => !l.created);
  if (created.length) lines.push(`Lists created (${created.length}): ${created.map(l => `${l.name} (id ${l.id})`).join(', ')}`);
  if (reused.length) lines.push(`Lists already existing, reused (${reused.length}): ${reused.map(l => `${l.name} (id ${l.id})`).join(', ')}`);
  if (result.valuesAdded.length) {
    lines.push(`List values added (${result.totals.valuesAdded}):`);
    for (const v of result.valuesAdded) lines.push(`  - ${v.property}: ${v.values.length} value(s)`);
  }
  if (result.componentsCreated.length) {
    lines.push(`Components created (${result.componentsCreated.length}): ${result.componentsCreated.join(', ')}`);
  }
  const fresh = result.replacementFields.filter(r => !r.reused);
  const existing = result.replacementFields.filter(r => r.reused);
  if (fresh.length) {
    lines.push(`Replacement fields set up (${fresh.length}):`);
    for (const r of fresh) lines.push(`  - "${r.name}" (${label(r.type)}) for "${r.replaces}", ${r.pending ? 'to be created by an admin' : 'created'}`);
    lines.push(
      'WARNING: each original field stays in the template, so the product now has two fields with that name.',
      'Source values go to the replacement field. This choice is remembered for this product.',
    );
  }
  if (existing.length) {
    lines.push(`Replacement fields already existing, reused (${existing.length}): ${existing.map(r => `"${r.name}"`).join(', ')}`);
  }
  for (const c of result.manualConversions) {
    lines.push(`Note: "${c}" is a single-select field but the data has several values per test case. Use --field-type "${c}=multiselect" to set up a multi-select replacement.`);
  }
  for (const w of result.warnings) lines.push(`Warning: ${w}`);
  if (lines.length === 0) lines.push('Nothing needed changing: everything already exists.');
  return lines;
}

/** Lines for the stop when an admin must create Select / Multi-select fields. */
export function manualFieldsLines(result: ProvisionApplyResult, adminUrl: string): string[] {
  const lines = [
    `${plural(result.manualFields.length, 'Select / Multi-select field')} must be created by an admin before the import can run.`,
    "Spira's API cannot attach a list to a field, so the tool has prepared the lists and you create the fields:",
  ];
  for (const f of result.manualFields) {
    const prepared = result.listsPrepared.find(l => l.id === f.listId);
    const how = prepared ? (prepared.created ? 'created by this run' : 'already existed, reused') : 'ready';
    lines.push(
      `  - Field name: "${f.fieldName}"   Type: ${label(f.type)}`,
      `    List to select: "${f.listName}" (id ${f.listId}, ${plural(f.valueCount, 'value')}, ${how})` +
        (f.replaces ? `   [replacement for "${f.replaces}"]` : ''),
    );
  }
  lines.push(
    `Admin page: ${adminUrl}`,
    'An admin must create each field above on that page, with that exact name and type, and select that list.',
    'Nothing was imported. Once the fields exist, run the same command again: nothing is created twice and the import continues.',
  );
  return lines;
}

export const MANUAL_FIELDS_HEADLINE = 'Import stopped: Select / Multi-select fields must be created by an admin';
