/** Removes credentials from any text before it is stored, shown or sent to the model. */
const PATTERNS: Array<[RegExp, string]> = [
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi, 'Bearer [REDACTED]'],
  // Salesforce session IDs and front-door URLs.
  [/\b00D[A-Za-z0-9]{12,15}![A-Za-z0-9._]{20,}/g, '[REDACTED-SESSION]'],
  [/([?&](?:sid|access_token|token|code|sig|signature|key|password|pwd)=)[^&\s"']+/gi, '$1[REDACTED]'],
  // JSON Web Tokens.
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[REDACTED-JWT]'],
  // user:password@host in a connection URL.
  [/\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+):[^\s@/]+@/gi, '$1:[REDACTED]@'],
  // Password=...; in a connection string.
  [/\b(password|pwd|client[_-]?secret|api[_-]?key|access[_-]?token|refresh[_-]?token|secret|security[_-]?token|accessToken|sfdxAuthUrl)("?\s*[:=]\s*"?)([^\s"';,}]{4,})/gi, '$1$2[REDACTED]'],
  // NAME_PASSWORD=value lines of a .env file (the rule above needs a word boundary, which "_" defeats). Only the NAME=value form, so code is left alone.
  [/^(\s*(?:export\s+)?[A-Z0-9_]*(?:PASSWORD|PASSWD|PWD|SECRET|TOKEN|API_?KEY|PRIVATE_?KEY|CONN(?:ECTION)?_?STR(?:ING)?)[A-Z0-9_]*=)("[^"\n]*"|'[^'\n]*'|[^\s#]+)/gm, '$1[REDACTED]'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED-PRIVATE-KEY]'],
  [/\bforce:\/\/[^\s"']+/g, '[REDACTED-AUTH-URL]'],
];

export function redact(text: string): string {
  if (!text) return text;
  let out = text;
  for (const [re, to] of PATTERNS) out = out.replace(re, to);
  return out;
}

/** Redacts every string inside a JSON-like value. */
export function redactDeep<T>(value: T): T {
  if (typeof value === 'string') return redact(value) as unknown as T;
  if (Array.isArray(value)) return value.map(redactDeep) as unknown as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = redactDeep(v);
    return out as T;
  }
  return value;
}
