import { describe, it, expect } from 'vitest';
import { evaluateGapGuard } from './gap-guard.js';
import type { ZephyrGapAnalysis } from '../pipeline-zephyr.js';

function gaps(over: Partial<ZephyrGapAnalysis> = {}): ZephyrGapAnalysis {
  return {
    sourceFields: [], duplicates: [], newProperties: [], missingListValues: [],
    missingComponents: [], unprovisionableLookups: [], ...over,
  };
}

const withGaps = gaps({
  newProperties: [{ name: 'Transaction Code', uniqueValues: ['FB03', 'VL02N'], rowCount: 40, multiValued: false }],
  missingListValues: [{ propertyName: 'Country', existingValues: ['DE'], missingValues: ['HU', 'CH'], multiValued: false }],
  missingComponents: ['FI', 'MM'],
});

describe('evaluateGapGuard', () => {
  it('continues silently when nothing is missing', () => {
    const d = evaluateGapGuard({ gaps: gaps(), dryRun: false, allowGaps: false, productId: 7 });
    expect(d.action).toBe('none');
    expect(d.lines).toEqual([]);
  });

  it('blocks a real import and names fields, lists, components and the web UI route', () => {
    const d = evaluateGapGuard({ gaps: withGaps, dryRun: false, allowGaps: false, productId: 7 });
    expect(d.action).toBe('block');
    const text = d.lines.join('\n');
    expect(text).toContain('Transaction Code');
    expect(text).toContain('2 distinct values');
    expect(text).toContain('Country: 2 missing values');
    expect(text).toContain('FI, MM');
    expect(text).toContain('--provision');
    expect(text).toContain('Import-as dropdowns and priority/status mapping');
    expect(text).toContain('npm start');
    expect(text).toContain('http://localhost:4321');
    expect(text).toContain("'Apply to Spira now'");
    expect(text).toContain('--allow-gaps');
    expect(d.headline).toContain('product 7');
  });

  it('only warns on a dry run', () => {
    const d = evaluateGapGuard({ gaps: withGaps, dryRun: true, allowGaps: false, productId: 7 });
    expect(d.action).toBe('warn-dry-run');
    expect(d.lines.join('\n')).toContain('A real import would STOP');
  });

  it('--allow-gaps continues with a warning', () => {
    const d = evaluateGapGuard({ gaps: withGaps, dryRun: false, allowGaps: true, productId: 7 });
    expect(d.action).toBe('continue-allowed');
    expect(d.headline).toContain('--allow-gaps');
  });

  it('priority/status gaps never block, and are informational', () => {
    const d = evaluateGapGuard({
      gaps: gaps({ unprovisionableLookups: ['Priority: Must Have'] }),
      dryRun: false, allowGaps: false, productId: 7,
    });
    expect(d.action).toBe('none');
    expect(d.hasProvisionableGaps).toBe(false);
    expect(d.info.join(' ')).toContain('Priority: Must Have');
    expect(d.info.join(' ')).toContain('web UI');
  });

  it('keeps the informational note alongside a block', () => {
    const d = evaluateGapGuard({
      gaps: gaps({ missingComponents: ['FI'], unprovisionableLookups: ['Status: Draft'] }),
      dryRun: false, allowGaps: false, productId: 7,
    });
    expect(d.action).toBe('block');
    expect(d.info.length).toBeGreaterThan(0);
  });
});
