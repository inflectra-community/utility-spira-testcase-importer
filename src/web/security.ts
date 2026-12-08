/**
 * Request-safety helpers for the local web UI: input-path containment,
 * Origin/Host checks (CSRF and DNS-rebinding guard), and settings secret restore.
 */
import * as path from 'node:path';

/** Resolve a client-supplied name inside baseDir. Returns null if it escapes baseDir. */
export function resolveInside(baseDir: string, name: unknown): string | null {
  if (typeof name !== 'string' || name.length === 0 || name.includes('\0')) return null;
  const base = path.resolve(baseDir);
  const resolved = path.resolve(base, name);
  if (resolved === base || resolved.startsWith(base + path.sep)) return resolved;
  return null;
}

const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

function parseHost(value: string): URL | null {
  try {
    return new URL(`http://${value}`);
  } catch {
    return null;
  }
}

/** True when the Host header names this machine (localhost, 127.0.0.1 or [::1]). */
export function isLocalHostHeader(host: string | undefined): boolean {
  if (!host) return false;
  const u = parseHost(host);
  return !!u && LOCAL_HOSTNAMES.has(u.hostname);
}

/** True when an Origin header is a localhost origin on the given port. */
export function isLocalOrigin(origin: string, port: number): boolean {
  let u: URL;
  try {
    u = new URL(origin);
  } catch {
    return false;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  const originPort = u.port || (u.protocol === 'https:' ? '443' : '80');
  return LOCAL_HOSTNAMES.has(u.hostname) && originPort === String(port);
}

export interface RequestGuardInput {
  method: string;
  path: string;
  host: string | undefined;
  origin: string | undefined;
  port: number;
  /** True when WEB_HOST is set, i.e. the user opted into other interfaces. */
  hostOverride: boolean;
}

/** Returns an error message when the request must be rejected, otherwise null. */
export function checkRequestOrigin(r: RequestGuardInput): string | null {
  if (!r.hostOverride && !isLocalHostHeader(r.host)) {
    return 'Forbidden: unexpected Host header.';
  }
  const stateChanging = ['POST', 'PUT', 'DELETE'].includes(r.method);
  const sse = r.method === 'GET' && r.path === '/api/import';
  if ((stateChanging || sse) && r.origin !== undefined) {
    const sameAsHost = r.hostOverride && !!r.host && r.origin === `http://${r.host}`;
    if (!sameAsHost && !isLocalOrigin(r.origin, r.port)) {
      return 'Forbidden: cross-origin request.';
    }
  }
  return null;
}

export const MASKED_KEY = '********';

/** Replace masked API keys sent back by the client with the stored ones. */
export function restoreMaskedKeys<
  T extends { spira?: { apiKey?: string }; llm?: { apiKey?: string } },
>(incoming: T, current: { spira?: { apiKey?: string }; llm?: { apiKey?: string } }): T {
  if (incoming.spira?.apiKey === MASKED_KEY) incoming.spira.apiKey = current.spira?.apiKey;
  if (incoming.llm?.apiKey === MASKED_KEY) incoming.llm.apiKey = current.llm?.apiKey;
  return incoming;
}
