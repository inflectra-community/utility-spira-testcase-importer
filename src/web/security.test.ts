import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  checkRequestOrigin,
  isLocalHostHeader,
  resolveInside,
  restoreMaskedKeys,
} from './security.js';

describe('resolveInside', () => {
  const base = path.resolve('some', 'input');
  it('accepts normal names and nested paths', () => {
    expect(resolveInside(base, 'a.xlsx')).toBe(path.join(base, 'a.xlsx'));
    expect(resolveInside(base, 'bundle/sub')).toBe(path.join(base, 'bundle', 'sub'));
  });
  it('rejects traversal, absolute paths and bad input', () => {
    expect(resolveInside(base, '../x')).toBeNull();
    expect(resolveInside(base, '..\\x')).toBeNull();
    expect(resolveInside(base, 'a/../../x')).toBeNull();
    expect(resolveInside(base, path.resolve('elsewhere', 'x'))).toBeNull();
    expect(resolveInside(base, '..')).toBeNull();
    expect(resolveInside(base, '')).toBeNull();
    expect(resolveInside(base, undefined)).toBeNull();
    expect(resolveInside(base, 'a\0b')).toBeNull();
  });
  it('rejects a sibling directory sharing the prefix', () => {
    expect(resolveInside(base, '../input-evil/x')).toBeNull();
  });
});

describe('checkRequestOrigin', () => {
  const ok = { method: 'POST', path: '/api/parse', host: 'localhost:4321', origin: 'http://localhost:4321', port: 4321, hostOverride: false };
  it('allows same-origin and no-Origin requests', () => {
    expect(checkRequestOrigin(ok)).toBeNull();
    expect(checkRequestOrigin({ ...ok, origin: undefined })).toBeNull();
    expect(checkRequestOrigin({ ...ok, origin: 'http://127.0.0.1:4321', host: '127.0.0.1:4321' })).toBeNull();
    expect(checkRequestOrigin({ ...ok, origin: 'http://[::1]:4321', host: '[::1]:4321' })).toBeNull();
  });
  it('rejects foreign or wrong-port origins on state-changing requests', () => {
    expect(checkRequestOrigin({ ...ok, origin: 'http://evil.com' })).not.toBeNull();
    expect(checkRequestOrigin({ ...ok, origin: 'http://localhost:9999' })).not.toBeNull();
    expect(checkRequestOrigin({ ...ok, origin: 'null' })).not.toBeNull();
    expect(checkRequestOrigin({ ...ok, method: 'DELETE', origin: 'http://evil.com' })).not.toBeNull();
  });
  it('checks Origin on the SSE import GET only', () => {
    const get = { ...ok, method: 'GET', origin: 'http://evil.com' };
    expect(checkRequestOrigin({ ...get, path: '/api/import' })).not.toBeNull();
    expect(checkRequestOrigin({ ...get, path: '/api/settings' })).toBeNull();
  });
  it('rejects non-local Host unless WEB_HOST is set', () => {
    expect(isLocalHostHeader('evil.com:4321')).toBe(false);
    expect(checkRequestOrigin({ ...ok, host: 'evil.com:4321', origin: undefined })).not.toBeNull();
    expect(checkRequestOrigin({ ...ok, host: 'evil.com:4321', origin: undefined, hostOverride: true })).toBeNull();
    expect(checkRequestOrigin({ ...ok, host: '192.168.1.5:4321', origin: 'http://192.168.1.5:4321', hostOverride: true })).toBeNull();
    expect(checkRequestOrigin({ ...ok, host: '192.168.1.5:4321', origin: 'http://evil.com', hostOverride: true })).not.toBeNull();
  });
});

describe('restoreMaskedKeys', () => {
  it('restores each masked key from its own stored value', () => {
    const out = restoreMaskedKeys(
      { spira: { apiKey: '********' }, llm: { apiKey: '********' } },
      { spira: { apiKey: 'spira-key' }, llm: { apiKey: 'llm-key' } },
    );
    expect(out.spira?.apiKey).toBe('spira-key');
    expect(out.llm?.apiKey).toBe('llm-key');
  });
  it('keeps keys the client actually changed', () => {
    const out = restoreMaskedKeys(
      { spira: { apiKey: 'new' }, llm: { apiKey: 'new-llm' } },
      { spira: { apiKey: 'spira-key' }, llm: { apiKey: 'llm-key' } },
    );
    expect(out.spira?.apiKey).toBe('new');
    expect(out.llm?.apiKey).toBe('new-llm');
  });
});
