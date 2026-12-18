/**
 * Provisioner — direct apply
 *
 * Applies template gaps straight to Spira via the REST API instead of exporting
 * a SpiraProvisioner structure file.
 *
 * What it does:
 *   - Missing list values on an existing list field → adds them to its list.
 *   - A field the template lacks:
 *       · free text (and other non-list types) → creates the field.
 *       · Select / Multi-select → creates (or reuses) the custom LIST with all
 *         the values, and reports a manual step: an admin creates the field in
 *         Spira's UI and picks that list. Spira's API can't attach a list to a
 *         field — it accepts the request but doesn't store the list, and a list
 *         field without its list breaks every test case in the template.
 *   - An existing field of the wrong type, when the user chose another type →
 *     a REPLACEMENT field next to it (e.g. "Transaction Code (Text)"), created
 *     the same way, and a redirect so the source field's values go there.
 *   - Missing components → creates them (they belong to the product).
 *
 * Priority/status gaps are not handled (workflow configuration).
 */

import type { SpiraApiClient } from '../spira/client.js';
import type { Logger } from '../logger/index.js';
import type { TemplateMetadata } from '../types/spira.js';
import type { ZephyrGapAnalysis } from '../pipeline-zephyr.js';
import { resolveNewFieldType, type FieldMode } from './index.js';
import { replacementFieldName } from '../importer/field-redirects.js';
import { matchListValue } from '../pipeline-zephyr.js';

export interface ProvisionApplyInput {
  gaps: ZephyrGapAnalysis;
  metadata: TemplateMetadata;
  /**
   * Names of fields the user wants as multi-select. When provided, overrides
   * the per-field `multiValued` default from the gap analysis.
   */
  multiSelect?: string[];
  /**
   * Per-field type choice, keyed by the SOURCE field name.
   *  - Field not in Spira: absent/`auto` lets inference decide; otherwise the
   *    field is set up with that type.
   *  - Field already in Spira: absent/`auto` keeps the existing field. A
   *    different type sets up a REPLACEMENT field (e.g. "Transaction Code (Text)")
   *    and redirects the source field to it — Spira can't change a field's type.
   */
  fieldTypes?: Record<string, FieldMode>;
  /** Max distinct values before a NEW field is treated as text rather than a list. */
  listValueThreshold?: number;
}

/** A Select / Multi-select field an admin must create in Spira's UI. */
export interface ManualFieldStep {
  /** Name to give the field. */
  fieldName: string;
  type: 'list' | 'multilist';
  /** The custom list to pick for it (already created, with the values). */
  listName: string;
  listId: number;
  valueCount: number;
  /** The Zephyr field whose values go there. */
  sourceName: string;
  /** Set when this is a replacement for an existing field of another type. */
  replaces?: string;
}

export interface ProvisionApplyResult {
  /** Existing lists that had values added: name → values added. */
  valuesAdded: Array<{ property: string; values: string[] }>;
  /** Fields created through the API (non-list types only). */
  propertiesCreated: Array<{ name: string; type: string; values?: string[] }>;
  /** Select / Multi-select fields to create by hand; their lists are ready. */
  manualFields: ManualFieldStep[];
  /** Lists set up for new list fields: created by this run, or an existing list reused. */
  listsPrepared: Array<{ name: string; id: number; created: boolean }>;
  /** Components created in the project's Components field. */
  componentsCreated: string[];
  /**
   * Existing single-select list fields the user wants as multi-select, without
   * choosing a replacement field. Reported, not applied.
   */
  manualConversions: string[];
  /**
   * Replacement fields for existing fields of the wrong type. The original field
   * stays in the template, so the product ends up with two fields of that name.
   * For list types the field itself is a manual step (see manualFields).
   */
  replacementFields: Array<{
    sourceName: string;
    replaces: string;
    replacesType: string;
    name: string;
    type: string;
    /** True if a field with that name and type already existed and was reused. */
    reused: boolean;
    /** True when the field still has to be created by hand. */
    pending: boolean;
  }>;
  /** Source field → replacement field, for the caller to persist. */
  redirects: Record<string, string>;
  /** Non-fatal problems (e.g. a value Spira rejected). */
  warnings: string[];
  /** Totals for a quick summary. */
  totals: {
    valuesAdded: number;
    propertiesCreated: number;
    componentsCreated: number;
    replacementFields: number;
    manualFields: number;
  };
}

const PROP_TYPE = { text: 1, integer: 2, boolean: 4, date: 5, list: 6, multilist: 7 } as const;
const TYPE_LIST = 6;

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * GET /custom-lists/{id} returns the whole list object ({ Name, Values: [...] }),
 * not an array, despite the client's type. Accept either, normalised.
 */
function listValuesOf(raw: unknown): Array<{ name: string; active: boolean }> {
  const items: any[] = Array.isArray(raw) ? raw : ((raw as any)?.Values ?? (raw as any)?.values ?? []);
  return items.map(v => ({ name: v?.Name ?? v?.name ?? '', active: v?.Active ?? v?.active ?? true }));
}

/**
 * Applies the gap analysis to the connected Spira product.
 * Callers should re-fetch metadata and re-run gap analysis afterwards. Errors
 * are captured as warnings rather than failing the whole run.
 */
export async function applyProvisioning(
  client: SpiraApiClient,
  input: ProvisionApplyInput,
  logger: Logger,
): Promise<ProvisionApplyResult> {
  const { gaps, metadata, multiSelect, fieldTypes, listValueThreshold = 20 } = input;
  const result: ProvisionApplyResult = {
    valuesAdded: [],
    propertiesCreated: [],
    manualFields: [],
    listsPrepared: [],
    componentsCreated: [],
    manualConversions: [],
    replacementFields: [],
    redirects: {},
    warnings: [],
    totals: { valuesAdded: 0, propertiesCreated: 0, componentsCreated: 0, replacementFields: 0, manualFields: 0 },
  };

  const wantsMulti = (name: string, dataDefault: boolean) =>
    Array.isArray(multiSelect) ? multiSelect.includes(name) : dataDefault;

  // The template's lists, fetched once. Lists can't be deleted through the API,
  // so reuse one with the same name rather than creating a second.
  let lists: Array<{ customListId: number; name: string }> | undefined;
  const ensureList = async (name: string, values: string[]): Promise<number> => {
    lists ??= await client.getCustomLists();
    const existing = lists.find(l => sameName(l.name, name));
    if (existing) {
      result.listsPrepared.push({ name: existing.name, id: existing.customListId, created: false });
      const have = listValuesOf(await client.getCustomListValues(existing.customListId));
      const missing = values.filter(v => !matchListValue(v, have, x => x.name, x => x.active));
      if (missing.length) {
        await client.addCustomListValues(existing.customListId, missing);
        result.valuesAdded.push({ property: existing.name, values: missing });
        result.totals.valuesAdded += missing.length;
      }
      return existing.customListId;
    }
    const created = await client.createCustomList(name, values);
    lists.push({ customListId: created.customListId, name });
    result.listsPrepared.push({ name, id: created.customListId, created: true });
    logger.info(`Created custom list "${name}" with ${values.length} value(s).`);
    return created.customListId;
  };

  /** Sets up a field: creates non-list fields; for lists, prepares the list and records the manual step. */
  const setUpField = async (
    fieldName: string,
    mode: 'text' | 'list' | 'multilist' | 'integer' | 'boolean' | 'date',
    values: string[],
    sourceName: string,
    replaces?: string,
  ): Promise<'created' | 'manual'> => {
    if (mode === 'list' || mode === 'multilist') {
      const listId = await ensureList(fieldName, values);
      result.manualFields.push({ fieldName, type: mode, listName: fieldName, listId, valueCount: values.length, sourceName, replaces });
      result.totals.manualFields += 1;
      return 'manual';
    }
    await client.createCustomProperty({ name: fieldName, customPropertyTypeId: PROP_TYPE[mode] });
    return 'created';
  };

  // 0. Existing fields of the wrong type → set up a replacement field of the
  //    chosen type and redirect the source field to it.
  const sourceFields = gaps.sourceFields ?? [];
  for (const sf of sourceFields) {
    const mode = fieldTypes?.[sf.sourceName];
    if (!sf.spira || sf.redirected || !mode || mode === 'auto') continue;
    const wantTypeId = PROP_TYPE[mode];
    if (wantTypeId === sf.spira.typeId) continue; // already the chosen type: keep it

    const name = replacementFieldName(sf.spira.name, mode);
    const values = [...sf.uniqueValues].sort();
    const record = (reused: boolean, pending: boolean) => {
      result.redirects[sf.sourceName] = name;
      result.replacementFields.push({
        sourceName: sf.sourceName, replaces: sf.spira!.name, replacesType: sf.spira!.typeName,
        name, type: mode, reused, pending,
      });
      if (!reused) result.totals.replacementFields += 1;
    };

    const existing = metadata.customProperties.find(p => sameName(p.name, name));
    if (existing) {
      if (existing.customPropertyTypeId !== wantTypeId) {
        result.warnings.push(
          `Skipped "${sf.sourceName}": a field named "${name}" already exists with a different type (${existing.customPropertyTypeName}).`,
        );
        continue;
      }
      // Reuse it; top up its list with any values it lacks.
      if (mode !== 'text' && existing.customListId) {
        const listValues = metadata.customLists.get(existing.customListId) ?? [];
        const missing = values.filter(v => !matchListValue(v, listValues, x => x.name, x => x.active));
        if (missing.length) {
          try {
            await client.addCustomListValues(existing.customListId, missing);
            result.valuesAdded.push({ property: name, values: missing });
            result.totals.valuesAdded += missing.length;
          } catch (err) {
            result.warnings.push(`Could not add values to "${name}": ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      }
      record(true, false);
      continue;
    }

    try {
      const outcome = await setUpField(name, mode, values, sf.sourceName, sf.spira.name);
      record(false, outcome === 'manual');
      logger.info(`Replacement field "${name}" for "${sf.spira.name}": ${outcome === 'manual' ? 'list ready, field to create by hand' : 'created'}.`);
    } catch (err) {
      result.warnings.push(`Could not set up replacement field "${name}": ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // An existing field is "replaced" when every source field that used it was redirected.
  // Its values now go to the replacement field, so don't keep topping up the old list.
  const replaced = new Set<string>();
  for (const sf of sourceFields) {
    if (!sf.spira) continue;
    const users = sourceFields.filter(o => o.spira?.name === sf.spira!.name);
    if (users.every(o => result.redirects[o.sourceName] || o.redirected)) replaced.add(sf.spira.name);
  }

  // 1. Existing list properties missing some values → add them to the backing list.
  for (const mv of gaps.missingListValues) {
    if (replaced.has(mv.propertyName)) continue;
    const def = metadata.customProperties.find(p => p.name === mv.propertyName);

    // Wants multi-select but the field is single-select, and no replacement was
    // chosen: advise. Values are still added below so the list is ready.
    if (def && def.customPropertyTypeId === TYPE_LIST && wantsMulti(mv.propertyName, mv.multiValued)) {
      result.manualConversions.push(mv.propertyName);
    }

    if (mv.missingValues.length === 0) continue;
    if (!def?.customListId) {
      result.warnings.push(`Skipped "${mv.propertyName}": no backing custom list found to add values to.`);
      continue;
    }
    try {
      await client.addCustomListValues(def.customListId, mv.missingValues);
      result.valuesAdded.push({ property: mv.propertyName, values: mv.missingValues });
      result.totals.valuesAdded += mv.missingValues.length;
      logger.info(`Added ${mv.missingValues.length} value(s) to "${mv.propertyName}".`);
    } catch (err) {
      result.warnings.push(
        `Could not add values to "${mv.propertyName}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // 2. Fields the template lacks → set them up with the chosen (or inferred) type.
  for (const np of gaps.newProperties) {
    const mode: FieldMode = fieldTypes?.[np.name] ?? 'auto';
    const resolved = resolveNewFieldType(
      {
        columnName: np.name,
        uniqueValues: np.uniqueValues,
        rowCount: np.rowCount,
        multiValued: wantsMulti(np.name, np.multiValued),
        forceType: mode,
      },
      listValueThreshold,
    );
    const typeName = resolved.type as 'text' | 'list' | 'multilist' | 'integer' | 'boolean' | 'date';
    const values = resolved.values ?? [...np.uniqueValues].sort();

    try {
      const outcome = await setUpField(np.name, typeName in PROP_TYPE ? typeName : 'text', values, np.name);
      if (outcome === 'created') {
        result.propertiesCreated.push({ name: np.name, type: typeName });
        result.totals.propertiesCreated += 1;
        logger.info(`Created custom property "${np.name}" (${typeName}).`);
      }
    } catch (err) {
      result.warnings.push(
        `Could not set up field "${np.name}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // 3. Components the source uses that aren't in the Spira Components field.
  // Components are a built-in artifact field but are still creatable via the API.
  for (const name of gaps.missingComponents) {
    try {
      await client.createComponent(name);
      result.componentsCreated.push(name);
      result.totals.componentsCreated += 1;
      logger.info(`Created component "${name}".`);
    } catch (err) {
      result.warnings.push(
        `Could not create component "${name}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  return result;
}
