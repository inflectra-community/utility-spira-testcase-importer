import { describe, it, expect } from 'vitest';
import { parseFieldTypeArgs, resolveFieldTypeNames, FieldTypeArgError } from './field-type-args.js';

describe('parseFieldTypeArgs', () => {
  it('maps the CLI words to the field modes', () => {
    expect(parseFieldTypeArgs([
      'Transaction Code=text', 'Country=select', 'Modules=multiselect', 'Other=auto',
    ])).toEqual({ 'Transaction Code': 'text', Country: 'list', Modules: 'multilist', Other: 'auto' });
  });

  it('accepts multi-select spelled with a hyphen, any case', () => {
    expect(parseFieldTypeArgs(['Modules=Multi-Select'])).toEqual({ Modules: 'multilist' });
  });

  it('splits on the last "=" so a field name may contain one', () => {
    expect(parseFieldTypeArgs(['A=B=text'])).toEqual({ 'A=B': 'text' });
  });

  it('rejects a spec without a type or a name', () => {
    expect(() => parseFieldTypeArgs(['Country'])).toThrow(/--field-type "<Zephyr field name>=<type>"/);
    expect(() => parseFieldTypeArgs(['=text'])).toThrow(FieldTypeArgError);
    expect(() => parseFieldTypeArgs(['Country='])).toThrow(FieldTypeArgError);
  });

  it('rejects an unknown type and lists the valid ones', () => {
    expect(() => parseFieldTypeArgs(['Country=dropdown'])).toThrow(/Valid types: text, select, multiselect, auto/);
  });

  it('rejects conflicting types for the same field', () => {
    expect(() => parseFieldTypeArgs(['Country=text', 'country=select'])).toThrow(/twice/);
  });
});

describe('resolveFieldTypeNames', () => {
  it('matches names case-insensitively and returns the bundle spelling', () => {
    expect(resolveFieldTypeNames({ 'transaction code': 'text' }, ['Transaction Code', 'Country']))
      .toEqual({ 'Transaction Code': 'text' });
  });

  it('lists the valid Zephyr field names for an unknown field', () => {
    expect(() => resolveFieldTypeNames({ Nope: 'text' }, ['Transaction Code', 'Country']))
      .toThrow(/"Nope" is not a custom field.*"Transaction Code", "Country"/);
  });

  it('says so when the bundle has no custom fields', () => {
    expect(() => resolveFieldTypeNames({ Nope: 'text' }, [])).toThrow(/no custom fields/);
  });
});
