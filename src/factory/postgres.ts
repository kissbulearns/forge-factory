import { Client, type ClientConfig } from 'pg';
import type { FactoryConfig } from './config';
import { redact, redactDeep } from './redact';
import { aliasKey, secretVars } from './secrets';

/**
 * PostgreSQL access for registered connections. The connection details sit in the worker's secrets
 * file (PG_<ALIAS>_...); which databases exist, what the model may do with each, and the named
 * statements are in factory.config.json on the server, so no table name lives in this repository.
 *
 * What the model can reach, per connection ("access"):
 *   internal  nothing. Only the factory itself uses it (for example to look up org credentials).
 *   named     only the named statements an administrator wrote.
 *   select    named statements, plus describe and ad-hoc SELECT inside a read-only transaction.
 *
 * The model never writes free-form SQL that changes data: a write is always a named statement with
 * parameters, behind an approval. Give each connection a database role with only the grants it needs;
 * that role is the real boundary.
 */

export type PgAccess = 'internal' | 'named' | 'select';
export interface PgConnection {
  access: PgAccess;
  description?: string;
  maxRows?: number;
  timeoutMs?: number;
  /**
   * Columns no ad-hoc query may touch, as "schema.table.column" or "table.column"; "*" is a wildcard in any
   * part. A query is refused when PostgreSQL's own plan for it reads one of them in any way (selected,
   * renamed, inside an expression, in a filter or sort, or through a whole-row reference).
   */
  protectedColumns?: string[];
}
export interface PgStatement {
  connection: string;
  sql: string;
  description?: string;
  /** Names of $1, $2 ... in order, so the model knows what to pass. */
  params?: string[];
  /** True when the statement changes data. It then needs an approval every time. */
  write?: boolean;
  /** True when only the factory may run it. The model cannot see or call it. */
  internal?: boolean;
}

const ALIAS = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,60}$/;
const IDENT = /^[A-Za-z_][A-Za-z0-9_$]{0,62}$/;
const SECRET_COLUMN = /pass(word|wd)|pass$|^pwd$|secret|token|api_?key|private_?key|credential|auth_?url|connection_?string/i;
type Scalar = string | number | boolean | null;

export const pgConfigured = (cfg: FactoryConfig): boolean => Object.keys(cfg.postgres?.connections ?? {}).length > 0;

function connection(cfg: FactoryConfig, alias: unknown): { alias: string; c: PgConnection } {
  if (typeof alias !== 'string' || !ALIAS.test(alias)) throw new Error('connection must be a registered PostgreSQL connection name.');
  const c = cfg.postgres?.connections?.[alias];
  if (!c) throw new Error(`"${alias}" is not a registered PostgreSQL connection. Registered: ${Object.keys(cfg.postgres?.connections ?? {}).join(', ') || 'none — an administrator adds them under postgres.connections in factory.config.json'}.`);
  return { alias, c };
}

function clientConfig(cfg: FactoryConfig, alias: string, c: PgConnection): ClientConfig {
  const v = secretVars(cfg);
  const k = `PG_${aliasKey(alias)}_`;
  const url = v[`${k}URL`];
  if (!url && !(v[`${k}HOST`] && v[`${k}DATABASE`] && v[`${k}USER`])) {
    throw new Error(`The PostgreSQL connection "${alias}" has no details in the worker's secrets file. An administrator adds ${k}URL, or ${k}HOST, ${k}DATABASE, ${k}USER and ${k}PASSWORD (see .env.example).`);
  }
  const mode = (v[`${k}SSL`] || '').toLowerCase();
  const ssl = mode === 'require' ? { rejectUnauthorized: true } : mode === 'no-verify' ? { rejectUnauthorized: false } : undefined;
  return {
    ...(url ? { connectionString: url } : { host: v[`${k}HOST`], port: Number(v[`${k}PORT`]) || 5432, database: v[`${k}DATABASE`], user: v[`${k}USER`], password: v[`${k}PASSWORD`] ?? '' }),
    ...(ssl ? { ssl } : {}),
    application_name: 'forge-factory',
    connectionTimeoutMillis: 15_000,
    statement_timeout: Math.min(Math.max(c.timeoutMs ?? 30_000, 1000), 300_000),
    query_timeout: Math.min(Math.max(c.timeoutMs ?? 30_000, 1000), 300_000) + 5000,
  };
}

/** A database error without the connection string or password in it. */
function clean(cfg: FactoryConfig, alias: string, e: unknown): Error {
  const v = secretVars(cfg);
  const k = `PG_${aliasKey(alias)}_`;
  let msg = redact(String((e as Error)?.message ?? e));
  for (const s of [v[`${k}PASSWORD`], v[`${k}URL`]]) if (s) msg = msg.split(s).join('[REDACTED]');
  const code = (e as { code?: string })?.code;
  return new Error(`PostgreSQL (${alias}): ${msg.slice(0, 500)}${code ? ` [${code}]` : ''}`);
}

async function withClient<T>(cfg: FactoryConfig, alias: string, c: PgConnection, fn: (client: Client) => Promise<T>, signal?: AbortSignal): Promise<T> {
  const client = new Client(clientConfig(cfg, alias, c));
  // A dropped connection must not crash the worker.
  client.on('error', () => undefined);
  const abort = () => void client.end().catch(() => undefined);
  try {
    await client.connect();
    signal?.addEventListener('abort', abort, { once: true });
    return await fn(client);
  } catch (e) {
    throw clean(cfg, alias, e);
  } finally {
    signal?.removeEventListener('abort', abort);
    await client.end().catch(() => undefined);
  }
}

/** One SELECT (or WITH ... SELECT), no second statement, no comments. The read-only transaction is what enforces it. */
export function checkSelect(sql: unknown): string {
  if (typeof sql !== 'string' || !sql.trim()) throw new Error('sql is required.');
  const q = sql.trim().replace(/;+\s*$/, '').trimEnd();
  if (q.length > 8000) throw new Error('The query is too long.');
  if (/\$[A-Za-z_]*\$/.test(q)) throw new Error('Dollar-quoted text is not allowed in an ad-hoc query.');
  const bare = q.replace(/'(?:[^']|'')*'/g, "''").replace(/"(?:[^"]|"")*"/g, '""');
  if (/;|--|\/\*/.test(bare)) throw new Error('The query must be a single statement with no comments.');
  if (!/^(select|with)\b/i.test(bare)) throw new Error('Only SELECT queries are allowed. Changes to data go through a named statement an administrator has registered.');
  return q;
}

function shape(rows: Record<string, unknown>[], mask: boolean): Record<string, unknown>[] {
  const value = (v: unknown): unknown => {
    if (v === null || v === undefined) return null;
    if (Buffer.isBuffer(v)) return `[binary, ${v.length} bytes]`;
    if (v instanceof Date) return v.toISOString();
    if (typeof v === 'string') return v.length > 4000 ? `${v.slice(0, 4000)}… [${v.length - 4000} more characters]` : v;
    if (typeof v === 'bigint') return v.toString();
    return v;
  };
  return rows.map((r) => {
    const o: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(r)) o[k] = mask && SECRET_COLUMN.test(k) && v !== null ? '[REDACTED]' : value(v);
    return mask ? redactDeep(o) : o;
  });
}

const cap = (cfg: FactoryConfig, c: PgConnection): number => Math.min(Math.max(c.maxRows ?? 200, 1), 2000);

// ---- Protected columns ----

interface ProtectedRule {
  text: string;
  schema?: RegExp;
  table: RegExp;
  column: RegExp;
}

const PART = /^[A-Za-z0-9_$*]{1,63}$/;
const globName = (g: string): RegExp => new RegExp(`^${g.toLowerCase().replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);

export function protectedRules(c: PgConnection): ProtectedRule[] {
  return (c.protectedColumns ?? []).map((text) => {
    const parts = String(text).trim().split('.');
    if ((parts.length !== 2 && parts.length !== 3) || !parts.every((p) => PART.test(p))) {
      throw new Error(`protectedColumns entry "${text}" must be "schema.table.column" or "table.column".`);
    }
    const [schema, table, column] = parts.length === 3 ? parts : [undefined, ...parts];
    return { text, schema: schema ? globName(schema) : undefined, table: globName(table!), column: globName(column!) };
  });
}

const isProtected = (rules: ProtectedRule[], schema: string, table: string, column: string): boolean =>
  rules.some((r) => (!r.schema || r.schema.test(schema)) && r.table.test(table) && r.column.test(column));
const tableHasProtected = (rules: ProtectedRule[], schema: string, table: string): boolean => rules.some((r) => (!r.schema || r.schema.test(schema)) && r.table.test(table));

/** Plan keys that name things rather than hold expressions. Everything else that is text is scanned. */
const PLAN_NAME_KEYS = new Set(['Node Type', 'Parent Relationship', 'Relation Name', 'Schema', 'Alias', 'Strategy', 'Partial Mode', 'Join Type', 'Scan Direction', 'Index Name', 'Command', 'Operation', 'Subplan Name', 'CTE Name', 'Function Name', 'Sort Method', 'Sort Space Type', 'Inner Unique', 'Parallel Aware', 'Async Capable', 'Single Copy']);
const IDENT_PART = String.raw`(?:"((?:[^"]|"")+)"|([A-Za-z_][A-Za-z0-9_$]*))`;
const COLUMN_REF = new RegExp(`${IDENT_PART}\\.(?:"((?:[^"]|"")+)"|([A-Za-z_][A-Za-z0-9_$]*)|(\\*))`, 'g');
const FUNCTION_CALL = /([A-Za-z_][A-Za-z0-9_$]*)\s*\(/g;
// Compared without case even when quoted: refusing a near-match is safe, missing one is not.
const unquote = (quoted: string | undefined, bare: string | undefined): string => (quoted !== undefined ? quoted.replace(/""/g, '"') : (bare ?? '')).toLowerCase();

export interface PlanFindings {
  /** Protected columns the plan reads, as schema.table.column, or schema.table.* for a whole-row reference. */
  columns: string[];
  /** Names called like functions anywhere in the plan, to be checked against the database's own functions. */
  calls: string[];
  /** Functions scanned as a row source, with their schema. */
  functionScans: { schema: string; name: string }[];
}

/** Walks an EXPLAIN (VERBOSE, FORMAT JSON) plan. The planner has already resolved aliases, views, CTEs and "*". */
export function planFindings(plan: unknown, rules: ProtectedRule[]): PlanFindings {
  const relations = new Map<string, { schema: string; table: string }[]>();
  const expressions: string[] = [];
  const functionScans: PlanFindings['functionScans'] = [];
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(visit);
    if (!node || typeof node !== 'object') return;
    const n = node as Record<string, unknown>;
    if (typeof n['Relation Name'] === 'string') {
      const alias = String(n.Alias ?? n['Relation Name']).toLowerCase();
      relations.set(alias, [...(relations.get(alias) ?? []), { schema: String(n.Schema ?? '').toLowerCase(), table: String(n['Relation Name']).toLowerCase() }]);
    }
    if (typeof n['Function Name'] === 'string') functionScans.push({ schema: String(n.Schema ?? '').toLowerCase(), name: String(n['Function Name']).toLowerCase() });
    for (const [k, v] of Object.entries(n)) {
      if (PLAN_NAME_KEYS.has(k)) continue;
      if (typeof v === 'string') expressions.push(v);
      else if (Array.isArray(v) && v.every((x) => typeof x === 'string')) expressions.push(...(v as string[]));
      else visit(v);
    }
  };
  visit(plan);
  const columns = new Set<string>();
  const calls = new Set<string>();
  for (const raw of expressions) {
    const e = raw.replace(/'(?:[^']|'')*'/g, "''");
    for (const m of e.matchAll(COLUMN_REF)) {
      const alias = unquote(m[1], m[2]);
      const whole = m[5] === '*';
      const column = whole ? '*' : unquote(m[3], m[4]);
      for (const r of relations.get(alias) ?? []) {
        if (whole ? tableHasProtected(rules, r.schema, r.table) : isProtected(rules, r.schema, r.table, column)) columns.add(`${r.schema}.${r.table}.${column}`);
      }
    }
    for (const m of e.matchAll(FUNCTION_CALL)) calls.add(m[1].toLowerCase());
  }
  return { columns: [...columns].sort(), calls: [...calls].sort(), functionScans };
}

const SYSTEM_SCHEMAS = ['pg_catalog', 'information_schema'];

/** Plans the query and refuses it if the plan reaches a protected column or calls a function the factory cannot see into. */
async function guardProtected(client: Client, c: PgConnection, sql: string): Promise<void> {
  const rules = protectedRules(c);
  if (!rules.length) return;
  const r = await client.query(`EXPLAIN (VERBOSE, FORMAT JSON) ${sql}`);
  const f = planFindings(r.rows[0]?.['QUERY PLAN'], rules);
  if (f.columns.length) {
    throw new Error(`Refused: the query reads protected column(s) ${f.columns.join(', ')}. Those columns hold credentials and no ad-hoc query may touch them, even renamed, inside an expression, in a filter or sort, or through a whole-row reference such as "t.*" or row_to_json(t). Name only the columns you need.`);
  }
  const userScans = f.functionScans.filter((s) => s.schema && !SYSTEM_SCHEMAS.includes(s.schema));
  const named = f.calls.length
    ? (await client.query(`SELECT DISTINCT n.nspname || '.' || p.proname AS name FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE lower(p.proname) = ANY($1) AND n.nspname <> ALL($2) AND n.nspname NOT LIKE 'pg\\_%'`, [f.calls, SYSTEM_SCHEMAS])).rows.map((x) => String(x.name))
    : [];
  const user = [...new Set([...named, ...userScans.map((s) => `${s.schema}.${s.name}`)])];
  if (user.length) throw new Error(`Refused: the query calls database function(s) ${user.join(', ')}. On a connection with protected columns only built-in functions are allowed, because a user-defined function could read a protected column itself.`);
}

export interface PgResult {
  connection: string;
  rows: Record<string, unknown>[];
  rowCount: number;
  truncated: boolean;
}

/** Ad-hoc SELECT for the model. Only on a connection whose access is "select". */
export async function pgSelect(cfg: FactoryConfig, input: { connection: unknown; sql: unknown }, signal?: AbortSignal): Promise<PgResult & { sql: string }> {
  if (cfg.demo) throw new Error('PostgreSQL is not reachable in demo mode.');
  const { alias, c } = connection(cfg, input.connection);
  if (c.access !== 'select') throw new Error(`Ad-hoc queries are not enabled for "${alias}". Use pg_run with one of its named statements.`);
  const sql = checkSelect(input.sql);
  const max = cap(cfg, c);
  protectedRules(c);
  const wrapped = `SELECT * FROM (${sql}\n) AS forge_q LIMIT ${max + 1}`;
  return withClient(cfg, alias, c, async (client) => {
    await client.query('BEGIN TRANSACTION READ ONLY');
    try {
      await guardProtected(client, c, wrapped);
      const r = await client.query(wrapped);
      return { connection: alias, sql, rows: shape(r.rows.slice(0, max), true), rowCount: Math.min(r.rows.length, max), truncated: r.rows.length > max };
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
    }
  }, signal);
}

/** Tables of a database, or the columns and keys of one table. Only on a connection whose access is "select". */
export async function pgDescribe(cfg: FactoryConfig, input: { connection: unknown; schema?: unknown; table?: unknown }, signal?: AbortSignal): Promise<Record<string, unknown>> {
  if (cfg.demo) throw new Error('PostgreSQL is not reachable in demo mode.');
  const { alias, c } = connection(cfg, input.connection);
  if (c.access !== 'select') throw new Error(`Describing "${alias}" is not enabled. Its named statements are listed in your context.`);
  const schema = input.schema === undefined || input.schema === '' ? undefined : String(input.schema);
  const table = input.table === undefined || input.table === '' ? undefined : String(input.table);
  for (const id of [schema, table]) if (id !== undefined && !IDENT.test(id)) throw new Error('schema and table must be plain identifiers.');
  const rules = protectedRules(c);
  return withClient(cfg, alias, c, async (client) => {
    await client.query('BEGIN TRANSACTION READ ONLY');
    try {
      if (!table) {
        const r = await client.query(
          `SELECT table_schema AS schema, table_name AS name, table_type AS type FROM information_schema.tables
           WHERE table_schema NOT IN ('pg_catalog', 'information_schema') AND ($1::text IS NULL OR table_schema = $1) ORDER BY 1, 2 LIMIT 500`,
          [schema ?? null],
        );
        return { connection: alias, tables: r.rows };
      }
      const cols = await client.query(
        `SELECT table_schema AS schema, column_name AS name, data_type AS type, is_nullable = 'NO' AS required, column_default AS "default", character_maximum_length AS length
         FROM information_schema.columns WHERE table_name = $1 AND ($2::text IS NULL OR table_schema = $2) AND table_schema NOT IN ('pg_catalog', 'information_schema')
         ORDER BY table_schema, ordinal_position LIMIT 600`,
        [table, schema ?? null],
      );
      if (!cols.rows.length) throw new Error(`No table "${schema ? `${schema}.` : ''}${table}" is visible to this connection.`);
      const keys = await client.query(
        `SELECT tc.constraint_type AS type, kcu.column_name AS "column", ccu.table_schema AS ref_schema, ccu.table_name AS ref_table, ccu.column_name AS ref_column
         FROM information_schema.table_constraints tc
         JOIN information_schema.key_column_usage kcu ON kcu.constraint_name = tc.constraint_name AND kcu.table_schema = tc.table_schema
         LEFT JOIN information_schema.constraint_column_usage ccu ON ccu.constraint_name = tc.constraint_name AND ccu.table_schema = tc.table_schema AND tc.constraint_type = 'FOREIGN KEY'
         WHERE tc.table_name = $1 AND ($2::text IS NULL OR tc.table_schema = $2) AND tc.constraint_type IN ('PRIMARY KEY', 'FOREIGN KEY', 'UNIQUE') LIMIT 300`,
        [table, schema ?? null],
      );
      return {
        connection: alias,
        table,
        columns: cols.rows.map((r) => ({ ...r, ...(r.length ? {} : { length: undefined }), ...(r.default ? {} : { default: undefined }), ...(isProtected(rules, String(r.schema).toLowerCase(), table.toLowerCase(), String(r.name).toLowerCase()) ? { protected: true } : {}) })),
        primaryKey: keys.rows.filter((k) => k.type === 'PRIMARY KEY').map((k) => k.column),
        unique: [...new Set(keys.rows.filter((k) => k.type === 'UNIQUE').map((k) => k.column))],
        foreignKeys: keys.rows.filter((k) => k.type === 'FOREIGN KEY').map((k) => ({ column: k.column, references: `${k.ref_schema}.${k.ref_table}.${k.ref_column}` })),
      };
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
    }
  }, signal);
}

export function statement(cfg: FactoryConfig, name: unknown): { name: string; s: PgStatement } {
  const s = typeof name === 'string' ? cfg.postgres?.statements?.[name] : undefined;
  if (!s || typeof s.sql !== 'string' || !s.sql.trim()) throw new Error(`No named statement "${String(name)}".`);
  return { name: name as string, s };
}

function checkParams(params: unknown): Scalar[] {
  if (params === undefined || params === null) return [];
  if (!Array.isArray(params) || params.length > 40) throw new Error('params must be a list of at most 40 values.');
  return params.map((p) => {
    if (p === null || typeof p === 'string' || typeof p === 'number' || typeof p === 'boolean') return p;
    throw new Error('Each parameter must be text, a number, true/false or null.');
  });
}

/**
 * Runs a named statement. `by` says who is asking: the model may not run internal statements or
 * touch an internal connection, and may run a write only through the tool that asks for approval.
 */
export async function pgRun(cfg: FactoryConfig, input: { statement: unknown; params?: unknown }, by: 'model-read' | 'model-write' | 'factory', signal?: AbortSignal): Promise<PgResult & { statement: string; write: boolean }> {
  if (cfg.demo) throw new Error('PostgreSQL is not reachable in demo mode.');
  const { name, s } = statement(cfg, input.statement);
  const { alias, c } = connection(cfg, s.connection);
  if (by !== 'factory' && (s.internal || c.access === 'internal')) throw new Error(`No named statement "${name}".`);
  if (by === 'model-read' && s.write) throw new Error(`"${name}" changes data. Use pg_write, which asks an operator to approve it.`);
  if (by === 'model-write' && !s.write) throw new Error(`"${name}" only reads. Use pg_run.`);
  const params = checkParams(input.params);
  const max = by === 'factory' ? 50 : cap(cfg, c);
  return withClient(cfg, alias, c, async (client) => {
    await client.query(s.write ? 'BEGIN' : 'BEGIN TRANSACTION READ ONLY');
    try {
      const r = await client.query({ text: s.sql, values: params });
      const rows = Array.isArray(r.rows) ? r.rows : [];
      if (s.write) await client.query('COMMIT');
      return { connection: alias, statement: name, write: !!s.write, rows: shape(rows.slice(0, max), by !== 'factory'), rowCount: s.write ? (r.rowCount ?? 0) : Math.min(rows.length, max), truncated: rows.length > max };
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      if (!s.write) await client.query('ROLLBACK').catch(() => undefined);
    }
  }, signal);
}

/** What the model is told about PostgreSQL: connections it may use and the statements it may call. Never an internal one. */
export function pgPrompt(cfg: FactoryConfig): string {
  const conns = Object.entries(cfg.postgres?.connections ?? {}).filter(([, c]) => c.access !== 'internal');
  if (!conns.length) return '# PostgreSQL\nNo database connection is open to you, so pg_describe, pg_query, pg_run and pg_write will refuse.';
  const open = new Set(conns.map(([n]) => n));
  const stmts = Object.entries(cfg.postgres?.statements ?? {}).filter(([, s]) => !s.internal && open.has(s.connection));
  return [
    '# PostgreSQL',
    'Registered connections:',
    ...conns.map(([n, c]) => `- ${n}: ${c.access === 'select' ? 'pg_describe, ad-hoc SELECT with pg_query, and named statements' : 'named statements only'}${c.description ? ` — ${c.description.slice(0, 600)}` : ''}${c.access === 'select' && c.protectedColumns?.length ? `\n  Protected columns (a query that reads them in any way is refused, and only built-in functions may be called): ${c.protectedColumns.join(', ')}` : ''}`),
    stmts.length ? 'Named statements (pg_run for reads, pg_write for changes; pass params in order):' : 'No named statement is registered.',
    ...stmts.map(([n, s]) => `- ${n} [${s.connection}, ${s.write ? 'WRITE, needs approval' : 'read'}]${s.params?.length ? ` (${s.params.join(', ')})` : ''}${s.description ? `: ${s.description.slice(0, 300)}` : ''}`),
    'You cannot change data except through a named WRITE statement. If the change you need has no statement, say which statement an administrator would have to add; do not try another route.',
  ].join('\n');
}
