/**
 * Tests for field redirects: a source field the user chose to import into a
 * replacement field (because the existing Spira field has the wrong type).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  applyFieldRedirects,
  loadFieldRedirects,
  replacementFieldName,
  saveFieldRedirects,
} from './field-redirects.js';
import type { TemplateMetadata } from '../types/spira.js';
import type { TransformedTestCase } from '../types/transform.js';

function md(names: string[]): TemplateMetadata {
  return {
    customProperties: names.map((name, i) => ({
      customPropertyId: i + 1, propertyNumber: i + 1, name, artifactTypeName: 'TestCase',
      customPropertyTypeId: 1, customPropertyTypeName: 'Text', isRequired: false,
    })),
  } as unknown as TemplateMetadata;
}

function tc(props: Record<string, string>): TransformedTestCase {
  return {
    sourceRowIndex: 0,
    name: 't',
    testSteps: [],
    customProperties: Object.entries(props).map(([name, value], i) => ({ propertyNumber: -(i + 1), name, value } as any)),
  };
}

describe('replacementFieldName', () => {
  it('appends the chosen type', () => {
    expect(replacementFieldName('Transaction Code', 'text')).toBe('Transaction Code (Text)');
    expect(replacementFieldName('Transaction Code', 'list')).toBe('Transaction Code (Select)');
    expect(replacementFieldName('Country', 'multilist')).toBe('Country (Multi-Select)');
  });
});

describe('applyFieldRedirects', () => {
  it('points a redirected source field at its replacement and keeps the original name', () => {
    const cases = [tc({ 'Transaction Code': 'VA01', Module: 'SD' })];
    const r = applyFieldRedirects(cases, { 'Transaction Code': 'Transaction Code (Text)' },
      md(['Transaction Code', 'Transaction Code (Text)', 'Module']));

    const cp = cases[0].customProperties as any[];
    expect(cp[0].name).toBe('Transaction Code (Text)');
    expect(cp[0].sourceName).toBe('Transaction Code');
    expect(cp[1].name).toBe('Module'); // not redirected
    expect(cp[1].sourceName).toBeUndefined();
    expect(r.applied).toEqual(['Transaction Code']);
    expect(r.missing).toEqual([]);
  });

  it('does NOT redirect to a replacement field that no longer exists, and reports it', () => {
    const cases = [tc({ 'Transaction Code': 'VA01' })];
    const r = applyFieldRedirects(cases, { 'Transaction Code': 'Transaction Code (Text)' }, md(['Transaction Code']));
    expect((cases[0].customProperties as any[])[0].name).toBe('Transaction Code');
    expect(r.missing).toEqual([{ source: 'Transaction Code', target: 'Transaction Code (Text)' }]);
  });

  it('matches the replacement field name case-insensitively and uses Spira\'s spelling', () => {
    const cases = [tc({ 'Transaction Code': 'VA01' })];
    applyFieldRedirects(cases, { 'Transaction Code': 'transaction code (text)' }, md(['Transaction Code (Text)']));
    expect((cases[0].customProperties as any[])[0].name).toBe('Transaction Code (Text)');
  });

  it('is safe to run twice (never redirects an already-redirected field again)', () => {
    const cases = [tc({ 'Transaction Code': 'VA01' })];
    const m = md(['Transaction Code (Text)']);
    applyFieldRedirects(cases, { 'Transaction Code': 'Transaction Code (Text)' }, m);
    applyFieldRedirects(cases, { 'Transaction Code (Text)': 'Something Else' }, md(['Something Else']));
    expect((cases[0].customProperties as any[])[0].name).toBe('Transaction Code (Text)');
  });
});

describe('persistence', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'redirects-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('saves per product, reloads, and removes the file when empty', () => {
    saveFieldRedirects(73, { 'Transaction Code': 'Transaction Code (Text)' }, dir);
    expect(loadFieldRedirects(73, dir)).toEqual({ 'Transaction Code': 'Transaction Code (Text)' });
    expect(loadFieldRedirects(74, dir)).toEqual({});
    saveFieldRedirects(73, {}, dir);
    expect(fs.existsSync(path.join(dir, 'product-73.json'))).toBe(false);
  });

  it('treats a corrupt file as no redirects', () => {
    fs.writeFileSync(path.join(dir, 'product-73.json'), 'nope', 'utf-8');
    expect(loadFieldRedirects(73, dir)).toEqual({});
  });
});
