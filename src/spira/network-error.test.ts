import { describe, it, expect } from 'vitest';
import { describeNetworkError } from './network-error.js';

function withCause(message: string, cause: unknown): Error {
  return new TypeError(message, { cause });
}
function coded(message: string, code: string): Error {
  return Object.assign(new Error(message), { code });
}

describe('describeNetworkError', () => {
  it('reads a code from a nested cause and gives a connection hint', () => {
    const r = describeNetworkError(withCause('fetch failed', coded('read ECONNRESET', 'ECONNRESET')));
    expect(r.detail).toBe('fetch failed (ECONNRESET: read ECONNRESET)');
    expect(r.code).toBe('ECONNRESET');
    expect(r.hint).toContain('NODE_USE_ENV_PROXY=1');
  });

  it('walks AggregateError.errors and deduplicates', () => {
    const agg = new AggregateError(
      [coded('connect ECONNREFUSED ::1:443', 'ECONNREFUSED'), coded('connect ECONNREFUSED ::1:443', 'ECONNREFUSED')],
      'multi',
    );
    const r = describeNetworkError(withCause('fetch failed', agg));
    expect(r.detail).toBe('fetch failed (multi; ECONNREFUSED: connect ECONNREFUSED ::1:443)');
    expect(r.hint).toBeDefined();
  });

  it('maps DNS codes to a host name hint', () => {
    const r = describeNetworkError(withCause('fetch failed', coded('getaddrinfo ENOTFOUND x', 'ENOTFOUND')));
    expect(r.hint).toContain("can't be resolved");
  });

  it('maps certificate codes to --use-system-ca', () => {
    const r = describeNetworkError(withCause('fetch failed', coded('unable to get local issuer certificate', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY')));
    expect(r.hint).toContain('--use-system-ca');
  });

  it('gives no hint for unknown errors', () => {
    const r = describeNetworkError(new Error('boom'));
    expect(r).toEqual({ detail: 'boom' });
  });

  it('handles non-Error input', () => {
    expect(describeNetworkError('oops')).toEqual({ detail: 'oops' });
    expect(describeNetworkError(undefined).detail).toBe('unknown error');
  });

  it('stops at a bounded depth on cyclic causes', () => {
    const a: Error & { cause?: unknown } = new Error('a');
    a.cause = a;
    expect(describeNetworkError(a).detail).toBe('a');
  });
});
