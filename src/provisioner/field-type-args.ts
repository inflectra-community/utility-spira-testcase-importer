/**
 * --field-type parsing (CLI)
 *
 * Each `--field-type "<Zephyr field name>=<text|select|multiselect|auto>"` maps
 * to the per-field type choice the web UI calls "Import as":
 * text → 'text', select → 'list', multiselect → 'multilist', auto → 'auto'.
 */
import type { FieldMode } from './index.js';

export class FieldTypeArgError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FieldTypeArgError';
  }
}

const TYPE_WORDS: Record<string, FieldMode> = {
  text: 'text',
  select: 'list',
  multiselect: 'multilist',
  auto: 'auto',
};

const VALID_TYPES = 'text, select, multiselect, auto';

/**
 * Parses the raw `--field-type` values (syntax and type word only; the field
 * names are checked later against the bundle by resolveFieldTypeNames).
 */
export function parseFieldTypeArgs(specs: string[]): Record<string, FieldMode> {
  const out: Record<string, FieldMode> = {};
  for (const spec of specs) {
    const eq = spec.lastIndexOf('=');
    const name = eq > 0 ? spec.slice(0, eq).trim() : '';
    const word = eq > 0 ? spec.slice(eq + 1).trim().toLowerCase().replace(/[-_\s]/g, '') : '';
    if (!name || !word) {
      throw new FieldTypeArgError(
        `Invalid --field-type "${spec}". Use --field-type "<Zephyr field name>=<type>" with type one of: ${VALID_TYPES}.`,
      );
    }
    const mode = TYPE_WORDS[word];
    if (!mode) {
      throw new FieldTypeArgError(
        `Invalid type "${spec.slice(eq + 1).trim()}" in --field-type "${spec}". Valid types: ${VALID_TYPES}.`,
      );
    }
    const clash = Object.keys(out).find(k => k.toLowerCase() === name.toLowerCase() && out[k] !== mode);
    if (clash) {
      throw new FieldTypeArgError(`--field-type was given twice for "${name}" with different types.`);
    }
    out[name] = mode;
  }
  return out;
}

/**
 * Checks the field names against the Zephyr custom fields in the bundle
 * (case-insensitive) and returns the choices keyed by the exact bundle name.
 */
export function resolveFieldTypeNames(
  parsed: Record<string, FieldMode>,
  validNames: string[],
): Record<string, FieldMode> {
  const out: Record<string, FieldMode> = {};
  for (const [name, mode] of Object.entries(parsed)) {
    const exact = validNames.find(v => v.trim().toLowerCase() === name.trim().toLowerCase());
    if (!exact) {
      throw new FieldTypeArgError(
        `--field-type: "${name}" is not a custom field in this bundle. Valid Zephyr field names: ` +
        `${validNames.length ? validNames.map(n => `"${n}"`).join(', ') : '(this bundle has no custom fields)'}.`,
      );
    }
    out[exact] = mode;
  }
  return out;
}
