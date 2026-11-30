/**
 * Field redirects
 *
 * Spira fixes a custom field's type when the field is created, and the API
 * can't change it. When a source field (e.g. Zephyr "Transaction Code") matches
 * an existing Spira field of the wrong type, the user can have the importer
 * create a REPLACEMENT field of the right type, e.g. "Transaction Code (Text)".
 *
 * A redirect records that choice: source field name → replacement field name.
 * It is stored per Spira product in `data/field-redirects/product-<id>.json`, so
 * every later parse and import sends that source field's values to the
 * replacement field instead of the original.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { TransformedTestCase } from '../types/transform.js';
import type { TemplateMetadata } from '../types/spira.js';
import type { FieldMode } from '../provisioner/index.js';

export const DEFAULT_REDIRECT_DIR = path.resolve(process.cwd(), 'data', 'field-redirects');

/** Source field name → Spira field name. */
export type FieldRedirects = Record<string, string>;

const SUFFIX: Record<Exclude<FieldMode, 'auto'>, string> = {
  text: 'Text',
  list: 'Select',
  multilist: 'Multi-Select',
};

/** Name for a replacement field, e.g. ("Transaction Code", "text") → "Transaction Code (Text)". */
export function replacementFieldName(baseName: string, mode: Exclude<FieldMode, 'auto'>): string {
  return `${baseName} (${SUFFIX[mode]})`;
}

export function redirectsPath(productId: number, dir = DEFAULT_REDIRECT_DIR): string {
  return path.join(dir, `product-${productId}.json`);
}

export function loadFieldRedirects(productId: number, dir = DEFAULT_REDIRECT_DIR): FieldRedirects {
  const file = redirectsPath(productId, dir);
  if (!fs.existsSync(file)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8'));
    return parsed && typeof parsed === 'object' && parsed.redirects && typeof parsed.redirects === 'object'
      ? (parsed.redirects as FieldRedirects)
      : {};
  } catch {
    return {};
  }
}

export function saveFieldRedirects(productId: number, redirects: FieldRedirects, dir = DEFAULT_REDIRECT_DIR): void {
  const file = redirectsPath(productId, dir);
  if (Object.keys(redirects).length === 0) {
    if (fs.existsSync(file)) fs.rmSync(file);
    return;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ productId, redirects }, null, 2), 'utf-8');
}

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * Points each redirected source field at its replacement field, in place.
 * The original name is kept as `sourceName` for display.
 *
 * A redirect whose replacement field no longer exists in the template is NOT
 * applied (the source field falls back to normal matching) and is reported, so
 * values never silently go to a field that isn't there.
 */
export function applyFieldRedirects(
  testCases: TransformedTestCase[],
  redirects: FieldRedirects,
  metadata: TemplateMetadata,
): { applied: string[]; missing: Array<{ source: string; target: string }> } {
  const applied = new Set<string>();
  const missing: Array<{ source: string; target: string }> = [];
  const live = new Map<string, string>(); // source → exact Spira name

  for (const [source, target] of Object.entries(redirects)) {
    const def = metadata.customProperties.find(p => same(p.name, target));
    if (def) live.set(source, def.name);
    else missing.push({ source, target });
  }
  if (live.size === 0) return { applied: [], missing };

  for (const tc of testCases) {
    for (const cp of tc.customProperties as Array<{ name?: string; sourceName?: string }>) {
      if (!cp.name || cp.sourceName) continue;
      const target = live.get(cp.name);
      if (!target) continue;
      cp.sourceName = cp.name;
      cp.name = target;
      applied.add(cp.sourceName);
    }
  }
  return { applied: [...applied], missing };
}
