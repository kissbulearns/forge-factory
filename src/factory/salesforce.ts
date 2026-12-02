import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { FactoryConfig } from './config';
import { pgRun } from './postgres';
import { redact, redactDeep } from './redact';
import { aliasKey, forgetSecrets, secretVars } from './secrets';

/**
 * Read-only Salesforce access for registered org aliases. Two ways to connect, chosen per alias:
 *
 *  - direct: credentials for the alias sit in the worker's secrets file (SF_<ALIAS>_...). The worker
 *    signs in over HTTPS (connected app or user name and password) and calls only the REST query and
 *    describe endpoints. No Salesforce CLI is needed.
 *  - direct, from PostgreSQL: no credentials in the secrets file, but salesforce.credentialStatement names a
 *    statement that returns them for the alias. The factory runs it itself; the model never sees the row.
 *  - cli: neither of the above, so the Salesforce CLI's own auth store is used.
 *
 * Either way the model passes an alias and gets rows back. There is no path from here to DML,
 * deploy, Apex, or a credential or token.
 */

const ALIAS = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,60}$/;
const SOBJECT = /^[A-Za-z][A-Za-z0-9_]{0,80}$/;

export function checkOrg(cfg: FactoryConfig, org: unknown): string {
  if (typeof org !== 'string' || !ALIAS.test(org)) throw new Error('org must be a registered org alias.');
  if (!cfg.salesforce.orgs.includes(org)) {
    throw new Error(`"${org}" is not a registered org alias. Registered: ${cfg.salesforce.orgs.join(', ') || 'none — an administrator adds aliases under salesforce.orgs in factory.config.json'}.`);
  }
  return org;
}

/** Accepts a single bounded SELECT. Returns the query with a LIMIT that is within the row cap. */
export function checkSoql(soql: unknown, maxRows: number): string {
  if (typeof soql !== 'string' || !soql.trim()) throw new Error('soql is required.');
  const q = soql.trim().replace(/;+\s*$/, '');
  if (q.length > 6000) throw new Error('The query is too long.');
  if (!/^select\s/i.test(q)) throw new Error('Only SELECT queries are allowed.');
  const bare = q.replace(/'(?:[^'\\]|\\.)*'/g, "''");
  if (/[;]|--|\/\*/.test(bare)) throw new Error('The query must be a single statement with no comments.');
  if (/\b(insert|update|delete|upsert|merge|undelete)\s/i.test(bare.replace(/\bfor\s+update\b/gi, ''))) throw new Error('Only SELECT queries are allowed.');
  if (/\bfor\s+(update|view|reference)\b/i.test(bare)) throw new Error('FOR UPDATE, FOR VIEW and FOR REFERENCE are not allowed.');
  // The outer LIMIT is the last one that is not inside parentheses.
  let depth = 0;
  let outer = '';
  for (const c of bare) {
    if (c === '(') depth++;
    else if (c === ')') depth--;
    else if (depth === 0) outer += c;
  }
  const m = /\blimit\s+(\d+)/i.exec(outer);
  const aggregateOnly = /^select\s+count\s*\(\s*\)\s+from/i.test(bare);
  if (!m) return aggregateOnly ? q : `${q} LIMIT ${maxRows}`;
  if (Number(m[1]) > maxRows) throw new Error(`LIMIT ${m[1]} is above the cap of ${maxRows} rows. Narrow the query.`);
  return q;
}

function sf(args: string[], signal?: AbortSignal): Promise<any> {
  return new Promise((resolve, reject) => {
    // Every argument is a fixed word, a validated identifier or a path this process created, so a shell is safe to use for sf.cmd on Windows.
    const child = spawn('sf', args, { shell: process.platform === 'win32', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, SF_AUTOUPDATE_DISABLE: 'true', SF_DISABLE_TELEMETRY: 'true', NO_COLOR: '1' } });
    let out = '';
    const timer = setTimeout(() => child.kill(), 120_000);
    signal?.addEventListener('abort', () => child.kill(), { once: true });
    child.stdout.on('data', (b: Buffer) => {
      if (out.length < 30_000_000) out += b.toString('utf8');
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(new Error(`The Salesforce CLI (sf) could not be started: ${e.message}`));
    });
    child.on('close', () => {
      clearTimeout(timer);
      try {
        const j = JSON.parse(out.slice(out.indexOf('{')));
        if (j.status && j.status !== 0) reject(new Error(String(j.message || j.name || 'The Salesforce CLI reported an error.').slice(0, 600)));
        else resolve(j.result);
      } catch {
        reject(new Error('The Salesforce CLI returned no JSON. Check that sf is installed for the worker identity and the org alias is authorised.'));
      }
    });
  });
}

function strip(v: any): any {
  if (Array.isArray(v)) return v.map(strip);
  if (v && typeof v === 'object') {
    const o: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) if (k !== 'attributes') o[k] = strip(x);
    return o;
  }
  return v;
}


// ---------- direct connection ----------

export interface OrgCredentials {
  loginUrl: string;
  clientId?: string;
  clientSecret?: string;
  username?: string;
  password?: string;
  securityToken?: string;
}

/** Replaced in tests. */
export const net = { fetch: (url: string, init?: RequestInit): Promise<Response> => fetch(url, init) };

const envKey = (org: string): string => `SF_${aliasKey(org)}_`;
const DEFAULT_HOSTS = ['.salesforce.com', '.force.com', '.salesforce.mil'];

/** A sign-in or instance URL must be HTTPS on a Salesforce host, so credentials and tokens cannot be sent anywhere else. */
function checkHost(cfg: FactoryConfig, url: string, what: string): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new Error(`The ${what} is not a URL.`);
  }
  const hosts = [...DEFAULT_HOSTS, ...(cfg.salesforce.extraHosts ?? [])];
  if (u.protocol !== 'https:' || u.username || u.password || !hosts.some((h) => u.hostname.toLowerCase().endsWith(h.toLowerCase()) && h.startsWith('.'))) {
    throw new Error(`The ${what} must be an https:// address on a Salesforce host (${hosts.join(', ')}).`);
  }
  return u.origin;
}

/** Credentials for an alias from the worker's secrets file, or undefined when it has none. */
export function credentialsFor(cfg: FactoryConfig, org: string): OrgCredentials | undefined {
  const vars = secretVars(cfg);
  const k = envKey(org);
  const c: OrgCredentials = {
    loginUrl: vars[`${k}LOGIN_URL`] || cfg.salesforce.loginUrls?.[org] || 'https://login.salesforce.com',
    clientId: vars[`${k}CLIENT_ID`] || undefined,
    clientSecret: vars[`${k}CLIENT_SECRET`] || undefined,
    username: vars[`${k}USERNAME`] || undefined,
    password: vars[`${k}PASSWORD`] || undefined,
    securityToken: vars[`${k}SECURITY_TOKEN`] || undefined,
  };
  return (c.clientId && c.clientSecret) || (c.username && c.password) ? c : undefined;
}

const fromDb = new Map<string, { c: OrgCredentials | undefined; at: number }>();

/** Secrets file first; then the registered PostgreSQL statement, if any. Undefined means: use the CLI. */
async function resolveCredentials(cfg: FactoryConfig, org: string, signal?: AbortSignal): Promise<OrgCredentials | undefined> {
  const local = credentialsFor(cfg, org);
  if (local || !cfg.salesforce.credentialStatement) return local;
  const hit = fromDb.get(org);
  if (hit && Date.now() - hit.at < 5 * 60_000) return hit.c;
  const r = await pgRun(cfg, { statement: cfg.salesforce.credentialStatement, params: [org] }, 'factory', signal);
  if (r.rows.length > 1) throw new Error(`The credential statement returned ${r.rows.length} rows for "${org}". It must return one.`);
  const row = Object.fromEntries(Object.entries(r.rows[0] ?? {}).map(([k, v]) => [k.toLowerCase(), typeof v === 'string' && v.trim() ? v.trim() : undefined]));
  const c: OrgCredentials = {
    loginUrl: row.login_url || cfg.salesforce.loginUrls?.[org] || 'https://login.salesforce.com',
    clientId: row.client_id,
    clientSecret: row.client_secret,
    username: row.username,
    password: row.password,
    securityToken: row.security_token,
  };
  const usable = (c.clientId && c.clientSecret) || (c.username && c.password) ? c : undefined;
  if (!usable) throw new Error(`The credential statement returned no usable credentials for "${org}". It must return one row with the columns client_id and client_secret, or username and password (optionally login_url and security_token).`);
  fromDb.set(org, { c: usable, at: Date.now() });
  return usable;
}

/** How an alias will connect, without revealing anything about the credentials. */
export function connectionMode(cfg: FactoryConfig, org: string): 'connected app (client credentials)' | 'connected app (user name and password)' | 'user name and password' | 'credentials from PostgreSQL' | 'Salesforce CLI' {
  const c = credentialsFor(cfg, org);
  if (!c) return cfg.salesforce.credentialStatement ? 'credentials from PostgreSQL' : 'Salesforce CLI';
  if (c.clientId && c.clientSecret) return c.username && c.password ? 'connected app (user name and password)' : 'connected app (client credentials)';
  return 'user name and password';
}

interface Session {
  token: string;
  instance: string;
  at: number;
}
const sessions = new Map<string, Session>();
const SESSION_MS = 30 * 60_000;
const xml = (s: string): string => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]!);
const unxml = (s: string): string => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

async function request(url: string, init: RequestInit, signal?: AbortSignal): Promise<{ status: number; text: string }> {
  const timeout = AbortSignal.timeout(120_000);
  let res: Response;
  try {
    res = await net.fetch(url, { ...init, redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  } catch (e) {
    const cause = (e as { cause?: { code?: string; message?: string } }).cause;
    throw new Error(`Could not reach Salesforce at ${new URL(url).host} (${cause?.code || cause?.message || (e as Error).message}). Check the network path and proxy from the worker.`);
  }
  return { status: res.status, text: await res.text() };
}

async function signIn(cfg: FactoryConfig, org: string, c: OrgCredentials, signal?: AbortSignal): Promise<Session> {
  const login = checkHost(cfg, c.loginUrl, `sign-in URL for "${org}"`);
  const secrets = [c.clientSecret, c.password, c.securityToken].filter((s): s is string => !!s);
  const clean = (s: string): string => secrets.reduce((t, x) => t.split(x).join('[REDACTED]'), redact(s)).slice(0, 400);
  let token = '';
  let instance = '';
  if (c.clientId && c.clientSecret) {
    const form = new URLSearchParams(
      c.username && c.password
        ? { grant_type: 'password', client_id: c.clientId, client_secret: c.clientSecret, username: c.username, password: c.password + (c.securityToken ?? '') }
        : { grant_type: 'client_credentials', client_id: c.clientId, client_secret: c.clientSecret },
    );
    const r = await request(`${login}/services/oauth2/token`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body: form.toString() }, signal);
    let j: { access_token?: string; instance_url?: string; error?: string; error_description?: string } = {};
    try {
      j = JSON.parse(r.text);
    } catch {
      // Not JSON: reported below.
    }
    if (r.status !== 200 || !j.access_token || !j.instance_url) {
      throw new Error(`Salesforce refused the sign-in for "${org}" (${clean(j.error_description || j.error || `HTTP ${r.status}`)}). ${c.username ? 'Check the user, password, security token and that the connected app allows the user name and password flow.' : 'Check that the connected app has the client credentials flow enabled with a run-as user, and that the sign-in URL is the org\'s My Domain address.'}`);
    }
    token = j.access_token;
    instance = j.instance_url;
  } else {
    const body = `<?xml version="1.0" encoding="utf-8"?><env:Envelope xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:env="http://schemas.xmlsoap.org/soap/envelope/"><env:Body><n1:login xmlns:n1="urn:partner.soap.sforce.com"><n1:username>${xml(c.username!)}</n1:username><n1:password>${xml(c.password! + (c.securityToken ?? ''))}</n1:password></n1:login></env:Body></env:Envelope>`;
    const r = await request(`${login}/services/Soap/u/${apiVersion(cfg)}`, { method: 'POST', headers: { 'Content-Type': 'text/xml; charset=UTF-8', SOAPAction: 'login' }, body }, signal);
    const sid = /<sessionId>([^<]+)<\/sessionId>/.exec(r.text)?.[1];
    const server = /<serverUrl>([^<]+)<\/serverUrl>/.exec(r.text)?.[1];
    if (r.status !== 200 || !sid || !server) {
      const fault = /<faultstring>([^<]*)<\/faultstring>/.exec(r.text)?.[1];
      throw new Error(`Salesforce refused the sign-in for "${org}" (${clean(unxml(fault || `HTTP ${r.status}`))}). Check the user, password and security token, and that the user may sign in from this server's address.`);
    }
    token = unxml(sid);
    instance = new URL(unxml(server)).origin;
  }
  const s: Session = { token, instance: checkHost(cfg, instance, `instance address Salesforce returned for "${org}"`), at: Date.now() };
  sessions.set(org, s);
  return s;
}

const apiVersion = (cfg: FactoryConfig): string => (/^\d{2,3}\.0$/.test(cfg.salesforce.apiVersion ?? '') ? cfg.salesforce.apiVersion! : '60.0');

/** One GET against the REST API. Signs in when needed and once more if the session has expired. */
async function restGet(cfg: FactoryConfig, org: string, c: OrgCredentials, resource: string, signal?: AbortSignal): Promise<any> {
  for (let attempt = 0; ; attempt++) {
    const cached = sessions.get(org);
    const s = cached && Date.now() - cached.at < SESSION_MS ? cached : await signIn(cfg, org, c, signal);
    const r = await request(`${s.instance}/services/data/v${apiVersion(cfg)}${resource}`, { method: 'GET', headers: { Authorization: `Bearer ${s.token}`, Accept: 'application/json' } }, signal);
    if (r.status === 401 && attempt === 0) {
      sessions.delete(org);
      continue;
    }
    let j: any;
    try {
      j = JSON.parse(r.text);
    } catch {
      throw new Error(`Salesforce returned something that is not JSON (HTTP ${r.status}).`);
    }
    if (r.status !== 200) {
      const first = Array.isArray(j) ? j[0] : j;
      throw new Error(redact(String(first?.message || first?.errorCode || `HTTP ${r.status}`)).slice(0, 600));
    }
    return j;
  }
}

/** For tests and for an administrator who has just changed the secrets file. */
export const forgetSessions = (): void => {
  sessions.clear();
  fromDb.clear();
  forgetSecrets();
};

const NO_CONNECTION = (org: string, why: string): string =>
  `No way to reach "${org}": ${why} An administrator can add SF_${aliasKey(org)}_... credentials to the worker's secrets file (see .env.example), register a credential statement on a PostgreSQL connection, or install the Salesforce CLI for the worker account and authorise the alias.`;

export async function sfQuery(cfg: FactoryConfig, input: { org: unknown; soql: unknown; tooling?: boolean }, signal?: AbortSignal): Promise<{ org: string; soql: string; totalSize: number; records: unknown[]; via: string }> {
  if (cfg.demo) throw new Error('Salesforce is not reachable in demo mode.');
  const org = checkOrg(cfg, input.org);
  const soql = checkSoql(input.soql, cfg.salesforce.maxRows);
  const creds = await resolveCredentials(cfg, org, signal);
  let result: any;
  if (creds) {
    result = await restGet(cfg, org, creds, `${input.tooling ? '/tooling' : ''}/query?q=${encodeURIComponent(soql)}`, signal);
  } else {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-soql-'));
    const file = path.join(dir, 'query.soql');
    fs.writeFileSync(file, soql, 'utf8');
    try {
      result = await sf(['data', 'query', '--file', file, '--target-org', org, '--json', ...(input.tooling ? ['--use-tooling-api'] : [])], signal);
    } catch (e) {
      throw new Error(NO_CONNECTION(org, (e as Error).message));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  const records = redactDeep(strip(result?.records ?? [])).slice(0, cfg.salesforce.maxRows);
  return { org, soql, totalSize: Number(result?.totalSize ?? records.length), records, via: connectionMode(cfg, org) };
}

export async function sfDescribe(cfg: FactoryConfig, input: { org: unknown; sobject: unknown }, signal?: AbortSignal): Promise<Record<string, unknown>> {
  if (cfg.demo) throw new Error('Salesforce is not reachable in demo mode.');
  const org = checkOrg(cfg, input.org);
  if (typeof input.sobject !== 'string' || !SOBJECT.test(input.sobject)) throw new Error('sobject must be an object API name.');
  const creds = await resolveCredentials(cfg, org, signal);
  let r: any;
  if (creds) r = await restGet(cfg, org, creds, `/sobjects/${input.sobject}/describe`, signal);
  else {
    try {
      r = await sf(['sobject', 'describe', '--sobject', input.sobject, '--target-org', org, '--json'], signal);
    } catch (e) {
      throw new Error(NO_CONNECTION(org, (e as Error).message));
    }
  }
  return {
    org,
    name: r?.name,
    label: r?.label,
    custom: r?.custom,
    keyPrefix: r?.keyPrefix,
    fields: (r?.fields ?? []).slice(0, 800).map((f: any) => ({
      name: f.name,
      label: f.label,
      type: f.type,
      ...(f.length ? { length: f.length } : {}),
      ...(f.referenceTo?.length ? { referenceTo: f.referenceTo, relationshipName: f.relationshipName } : {}),
      ...(f.nillable === false ? { required: true } : {}),
      ...(f.custom ? { custom: true } : {}),
      ...(f.calculated ? { formula: true } : {}),
      ...(f.picklistValues?.length ? { values: f.picklistValues.filter((p: any) => p.active).slice(0, 60).map((p: any) => p.value) } : {}),
    })),
    childRelationships: (r?.childRelationships ?? []).filter((c: any) => c.relationshipName).slice(0, 200).map((c: any) => ({ name: c.relationshipName, child: c.childSObject, field: c.field })),
    recordTypes: (r?.recordTypeInfos ?? []).filter((t: any) => t.active).slice(0, 60).map((t: any) => t.name),
  };
}
