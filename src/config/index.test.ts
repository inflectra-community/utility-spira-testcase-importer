import { describe, it, expect } from 'vitest';
import { loadConfig, ConfigValidationError, type CliArgs } from './index.js';

const args = (over: Partial<CliArgs> = {}): CliArgs => ({
  spiraUrl: 'https://spira.example.com', username: 'u', apiKey: 'k', projectId: 7,
  sourceFile: '.', // an existing directory: treated as a Zephyr bundle, so no LLM settings needed
  ...over,
});

describe('loadConfig: provisioning flags', () => {
  it('defaults to no provisioning', () => {
    const c = loadConfig(args());
    expect(c.provision).toBe(false);
    expect(c.fieldTypes).toBeUndefined();
    expect(c.confirmShared).toBe(false);
  });

  it('parses --provision, repeatable --field-type and --confirm-shared', () => {
    const c = loadConfig(args({
      provision: true, confirmShared: true,
      fieldType: ['Transaction Code=text', 'Country=select', 'Modules=multiselect'],
    }));
    expect(c.provision).toBe(true);
    expect(c.confirmShared).toBe(true);
    expect(c.fieldTypes).toEqual({ 'Transaction Code': 'text', Country: 'list', Modules: 'multilist' });
  });

  it('reports a bad --field-type as a configuration error', () => {
    expect(() => loadConfig(args({ provision: true, fieldType: ['Country=dropdown'] }))).toThrow(ConfigValidationError);
  });

  it('rejects --field-type and --confirm-shared without --provision', () => {
    expect(() => loadConfig(args({ fieldType: ['Country=text'] }))).toThrow(/only apply together with --provision/);
    expect(() => loadConfig(args({ confirmShared: true }))).toThrow(/only apply together with --provision/);
  });
});
