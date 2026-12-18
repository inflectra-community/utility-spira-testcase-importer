/**
 * CLI gap guard (Zephyr)
 *
 * Missing custom fields, list values and components can be created from the CLI
 * with --provision, or in the web UI ("Apply to Spira now"). Importing into a template that lacks
 * them silently drops those values from every test case, so a real CLI import
 * stops when it finds such gaps, unless the user passes --allow-gaps.
 *
 * This module is pure: given the gap analysis and the flags it returns the
 * decision and the text to show. The pipeline does the printing and exiting.
 */

import type { ZephyrGapAnalysis } from '../pipeline-zephyr.js';
import { resolveNewFieldType } from '../provisioner/index.js';

export type GapGuardAction =
  /** Nothing the web UI could provision is missing. */
  | 'none'
  /** Real import with gaps and no --allow-gaps: stop, exit non-zero. */
  | 'block'
  /** Dry run with gaps: warn prominently, carry on, exit 0. */
  | 'warn-dry-run'
  /** --allow-gaps given: carry on as before, with warnings. */
  | 'continue-allowed';

export interface GapGuardDecision {
  action: GapGuardAction;
  /** True when the template lacks something the web UI could provision. */
  hasProvisionableGaps: boolean;
  /** One-line title; empty when there is nothing to say. */
  headline: string;
  /** Plain-text lines: what is missing, why it matters, what to do. */
  lines: string[];
  /** Priority/status values that don't match. Informational, never blocks. */
  info: string[];
}

export const WEB_UI_URL = 'http://localhost:4321';

export interface GapGuardInput {
  gaps: ZephyrGapAnalysis;
  dryRun: boolean;
  allowGaps: boolean;
  productId: number;
}

export function evaluateGapGuard(input: GapGuardInput): GapGuardDecision {
  const { gaps, dryRun, allowGaps, productId } = input;

  const missing: string[] = [];

  if (gaps.newProperties.length > 0) {
    missing.push('Custom fields the template does not have (suggested type in brackets):');
    for (const p of gaps.newProperties) {
      const type = resolveNewFieldType(
        { columnName: p.name, uniqueValues: p.uniqueValues, rowCount: p.rowCount, multiValued: p.multiValued },
        20,
      ).type;
      missing.push(`  - ${p.name} (${type}, ${p.uniqueValues.length} distinct value${p.uniqueValues.length === 1 ? '' : 's'})`);
    }
  }

  if (gaps.missingListValues.length > 0) {
    missing.push('Lists that are missing values:');
    for (const m of gaps.missingListValues) {
      missing.push(`  - ${m.propertyName}: ${m.missingValues.length} missing value${m.missingValues.length === 1 ? '' : 's'}`);
    }
  }

  if (gaps.missingComponents.length > 0) {
    missing.push(`Components the template does not have (${gaps.missingComponents.length}):`);
    missing.push(`  - ${gaps.missingComponents.join(', ')}`);
  }

  const hasProvisionableGaps = missing.length > 0;

  const info: string[] = [];
  if (gaps.unprovisionableLookups.length > 0) {
    info.push(
      `For information only (these do not stop the import): ${gaps.unprovisionableLookups.length} priority/status value(s) ` +
      `are not in the template and will be left blank: ${gaps.unprovisionableLookups.join('; ')}.`,
    );
    info.push('The web UI lets you map them to existing Spira values.');
  }

  if (!hasProvisionableGaps) {
    return { action: 'none', hasProvisionableGaps, headline: '', lines: [], info };
  }

  const webSteps = [
    'To create them from the CLI, run the same command again with --provision.',
    '  (Select / Multi-select fields still need an admin to create the field in Spira; the CLI',
    '  prepares their lists and tells you exactly what to create.)',
    'The web UI can do it too, and also has the Import-as dropdowns and priority/status mapping:',
    '  1. Run: npm start',
    `  2. Open ${WEB_UI_URL}`,
    "  3. Parse the same bundle, then click 'Apply to Spira now'",
  ];

  if (allowGaps) {
    return {
      action: 'continue-allowed',
      hasProvisionableGaps,
      headline: `--allow-gaps is set: continuing although the template of product ${productId} is missing things this bundle uses`,
      lines: [
        ...missing,
        'These values will be left out of the imported test cases (see the warnings in the log).',
      ],
      info,
    };
  }

  if (dryRun) {
    return {
      action: 'warn-dry-run',
      hasProvisionableGaps,
      headline: `WARNING: the template of product ${productId} is missing things this bundle uses`,
      lines: [
        ...missing,
        'A real import would STOP here, because those values would be left out of every test case.',
        ...webSteps,
        'To import anyway without those values, add --allow-gaps.',
      ],
      info,
    };
  }

  return {
    action: 'block',
    hasProvisionableGaps,
    headline: `Import stopped: the template of product ${productId} is missing things this bundle uses`,
    lines: [
      ...missing,
      'Nothing was imported. Going ahead would leave those values out of every test case.',
      ...webSteps,
      'To import anyway without those values, add --allow-gaps.',
    ],
    info,
  };
}
