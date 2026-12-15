/**
 * Turns a failed fetch() error into a readable detail string, a short hint,
 * and the first error code found. Node's fetch (undici) reports the real
 * reason in err.cause, sometimes nested or inside an AggregateError.
 * Only codes and messages are read; no headers or request data are touched.
 */

const MAX_DEPTH = 5;

const DNS_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN']);
const CONNECTION_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
]);
const CERT_CODES = new Set([
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'CERT_HAS_EXPIRED',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

const DNS_HINT =
  "The host name can't be resolved. Check the Spira URL, your DNS, or whether a proxy is required.";
const CONNECTION_HINT =
  'The connection was blocked or dropped, often by a corporate proxy or firewall. ' +
  'Node ignores the Windows proxy settings. On Node 24+ set NODE_USE_ENV_PROXY=1 and HTTPS_PROXY=http://host:port.';
const CERT_HINT =
  "HTTPS is being inspected or the certificate isn't trusted. Run node with --use-system-ca.";

interface Collected {
  parts: string[];
  codes: string[];
}

function collect(err: unknown, depth: number, out: Collected): void {
  if (err === null || err === undefined || depth > MAX_DEPTH) return;

  if (typeof err !== 'object') {
    const text = String(err);
    if (!out.parts.includes(text)) out.parts.push(text);
    return;
  }

  const e = err as { code?: unknown; message?: unknown; cause?: unknown; errors?: unknown };
  const code = typeof e.code === 'string' && e.code ? e.code : undefined;
  const message = typeof e.message === 'string' ? e.message : '';

  if (code && !out.codes.includes(code)) out.codes.push(code);

  const part = code && message ? `${code}: ${message}` : (code ?? message);
  if (part && !out.parts.includes(part)) out.parts.push(part);

  if (Array.isArray(e.errors)) {
    for (const inner of e.errors) collect(inner, depth + 1, out);
  }
  collect(e.cause, depth + 1, out);
}

export function describeNetworkError(err: unknown): { detail: string; hint?: string; code?: string } {
  const out: Collected = { parts: [], codes: [] };
  collect(err, 0, out);

  const [first, ...rest] = out.parts;
  let detail: string;
  if (!first) detail = 'unknown error';
  else if (rest.length === 0) detail = first;
  else detail = `${first} (${rest.join('; ')})`;

  let hint: string | undefined;
  for (const code of out.codes) {
    if (DNS_CODES.has(code)) hint = DNS_HINT;
    else if (CERT_CODES.has(code)) hint = CERT_HINT;
    else if (CONNECTION_CODES.has(code)) hint = CONNECTION_HINT;
    if (hint) break;
  }

  return { detail, ...(hint && { hint }), ...(out.codes[0] && { code: out.codes[0] }) };
}

/** Builds `<prefix>: <detail> — <hint>` (hint omitted when unknown). */
export function formatNetworkError(prefix: string, err: unknown): { message: string; detail: string; code?: string } {
  const { detail, hint, code } = describeNetworkError(err);
  return { message: `${prefix}: ${detail}${hint ? ` — ${hint}` : ''}`, detail, ...(code && { code }) };
}
