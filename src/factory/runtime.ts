import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseEnv } from '../core/env';
import { execCommand } from '../core/exec';
import { truncateMiddle } from '../core/tools';
import type { Audit } from './audit';
import { AppEntry, AppRuntime, Catalog, describeSchedule, Schedule, WEEKDAYS } from './catalog';
import { FactoryConfig, isAllowedPath } from './config';
import { redact } from './redact';
import SCRIPT from './runtime.ps1';
import { aliasKey, secretVars } from './secrets';
import { now, readJson, sha256, slugify, Store, writeAtomic, writeJsonAtomic } from './store';

/**
 * Running and scheduling catalogued applications, and creating new ones, from the browser.
 *
 * The factory manages only its own tasks: each lives in cfg.runtime.taskFolder, is named forge-<catalog id>,
 * runs the entry's launcher from its published folder, and runs as the worker account (S4U, no stored password).
 * Every change goes through a releaser approval that shows the exact task definition. A fixed PowerShell
 * script does the work from a JSON spec; the model never writes the command.
 */

export const RUNTIME_ACTIONS = ['status', 'configure', 'run', 'start', 'stop', 'restart', 'enable', 'disable', 'remove'] as const;
export type RuntimeAction = (typeof RUNTIME_ACTIONS)[number];

export interface RuntimeInput {
  kind?: unknown;
  entry?: unknown;
  arguments?: unknown;
  port?: unknown;
  schedule?: { type?: unknown; at?: unknown; days?: unknown; every?: unknown };
}

export interface RuntimeState {
  at: string;
  by: string;
  action: RuntimeAction;
  task?: Record<string, any>;
  health?: { url: string; ok: boolean; status?: number; error?: string };
  lastRun?: { at: string; by: string; exitCode: number | null; timedOut: boolean; output: string };
  settingsKeys?: string[];
  error?: string;
}

/** Characters cmd.exe would interpret inside a quoted path. A published folder containing them cannot be run safely. */
const CMD_SPECIAL = /[&^%!"<>|]/;
const ARGUMENTS = /^[A-Za-z0-9 _\-.=:,/\\]{0,300}$/;
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,80}$/;

export const taskNameFor = (app: AppEntry): string => `forge-${app.id.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+/, '')}`.slice(0, 69).replace(/-+$/, '');

const inside = (root: string, p: string): boolean => {
  const rel = path.relative(root.toLowerCase(), p.toLowerCase());
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
};

function publishedFolder(cfg: FactoryConfig, app: AppEntry): string {
  const pub = app.publishedPath;
  if (!pub) throw new Error(`${app.name} has no published folder in the catalog, so there is nothing to run.`);
  if (!isAllowedPath(cfg, pub)) throw new Error(`The published folder of ${app.name} is outside the allowed folders.`);
  if (!fs.existsSync(pub)) throw new Error(`The published folder ${pub} does not exist. Publish the application first.`);
  if (CMD_SPECIAL.test(pub)) throw new Error(`The published folder ${pub} contains a character (& ^ % ! " < > |) that cannot be passed to cmd.exe safely.`);
  return pub;
}

export function validateSchedule(raw: RuntimeInput['schedule']): Schedule {
  const type = raw?.type ?? 'none';
  if (type === 'none' || type === 'startup') return { type };
  const at = String(raw?.at ?? '');
  if (type === 'daily' || type === 'weekly') {
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(at)) throw new Error('schedule.at must be a 24-hour time such as 02:30.');
    if (type === 'daily') return { type, at };
    const days = (Array.isArray(raw?.days) ? raw!.days : String(raw?.days ?? '').split(/[,\s]+/)).map((d) => String(d).trim().toLowerCase()).filter(Boolean);
    const picked = [...new Set(days.map((d) => WEEKDAYS.find((w) => w.toLowerCase().startsWith(d.slice(0, 3)) && d.length >= 3)))];
    if (!days.length || picked.includes(undefined)) throw new Error(`schedule.days must name weekdays (${WEEKDAYS.join(', ')}).`);
    return { type, at, days: picked as Schedule['days'] };
  }
  if (type === 'minutes') {
    const every = Number(raw?.every);
    if (!Number.isInteger(every) || every < 5 || every > 1440) throw new Error('schedule.every must be a whole number of minutes from 5 to 1440.');
    return { type, every };
  }
  throw new Error('schedule.type must be none, startup, daily, weekly or minutes.');
}

export function nextFreePort(cfg: FactoryConfig, apps: AppEntry[], selfId: string): number {
  const range = cfg.runtime.portRange;
  if (!range) throw new Error('No port range is configured for services (runtime.portRange in factory.config.json).');
  const used = new Set(apps.filter((a) => a.id !== selfId && a.runtime?.port).map((a) => a.runtime!.port));
  for (let p = range[0]; p <= range[1]; p++) if (!used.has(p)) return p;
  throw new Error(`Every port in ${range[0]}-${range[1]} is taken by another application.`);
}

/** Turns a request into a runtime definition, or says exactly why it cannot be one. */
export function validateRuntime(cfg: FactoryConfig, apps: AppEntry[], app: AppEntry, input: RuntimeInput, actor: string): AppRuntime {
  const pub = publishedFolder(cfg, app);
  const kind = input.kind ?? app.runtime?.kind;
  if (kind !== 'batch' && kind !== 'service') throw new Error('kind must be "batch" (runs and exits) or "service" (keeps running, such as a web app).');
  const entry = String(input.entry ?? app.runtime?.entry ?? 'run.bat').trim().replace(/\//g, '\\');
  if (path.isAbsolute(entry) || entry.split('\\').includes('..') || !/\.(bat|cmd)$/i.test(entry) || CMD_SPECIAL.test(entry) || entry.length > 200) {
    throw new Error('entry must be a .bat or .cmd launcher given relative to the published folder, such as run.bat.');
  }
  const abs = path.resolve(pub, ...entry.split('\\'));
  if (!inside(pub, abs)) throw new Error('entry must be inside the published folder.');
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw new Error(`${entry} is not in the published folder ${pub}. Publish a change that adds it first.`);
  const args = String(input.arguments ?? app.runtime?.arguments ?? '').trim();
  if (!ARGUMENTS.test(args)) throw new Error('arguments may contain only letters, digits, spaces and _ - . = : , / \\ (no quotes, & | < > ^ or %).');
  let port: number | undefined;
  let schedule: Schedule | undefined;
  if (kind === 'service') {
    const range = cfg.runtime.portRange;
    if (!range) throw new Error('No port range is configured for services (runtime.portRange in factory.config.json). An administrator opens the range in the firewall once and records it there.');
    port = input.port === undefined || input.port === null || input.port === '' ? (app.runtime?.port ?? nextFreePort(cfg, apps, app.id)) : Number(input.port);
    if (!Number.isInteger(port) || port < range[0] || port > range[1]) throw new Error(`port must be in the configured range ${range[0]}-${range[1]}.`);
    const clash = apps.find((a) => a.id !== app.id && a.runtime?.port === port);
    if (clash) throw new Error(`Port ${port} is already used by ${clash.name}.`);
  } else {
    schedule = validateSchedule(input.schedule ?? app.runtime?.schedule);
  }
  return { kind, entry, arguments: args || undefined, port, schedule, taskName: taskNameFor(app), taskFolder: cfg.runtime.taskFolder, configuredBy: actor, configuredAt: now() };
}

const cmdExe = (): string => path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
export const bindHost = (cfg: FactoryConfig): string => cfg.runtime.bindHost || cfg.host;

/** The task's action: cmd.exe runs the launcher from the published folder and appends its output to logs\forge-runtime.log. */
export function launcher(app: AppEntry, rt: AppRuntime): { execute: string; arguments: string; workingDirectory: string; log: string } {
  const pub = app.publishedPath!;
  const log = path.join(pub, 'logs', 'forge-runtime.log');
  return { execute: cmdExe(), arguments: `/d /c ""${path.join(pub, rt.entry)}"${rt.arguments ? ` ${rt.arguments}` : ''} >> "${log}" 2>&1"`, workingDirectory: pub, log };
}

export function taskPreview(cfg: FactoryConfig, app: AppEntry, rt: AppRuntime): string {
  const l = launcher(app, rt);
  return [
    `**Scheduled task** \`${rt.taskFolder}${rt.taskName}\``,
    `- Runs as: the worker's own account, without a stored password (S4U), with limited rights`,
    `- Program: \`${l.execute}\``,
    `- Arguments: \`${l.arguments}\``,
    `- Working folder: \`${l.workingDirectory}\``,
    rt.kind === 'service'
      ? `- Kind: **service**, kept running. Triggers: at startup (one minute after boot) and every 5 minutes, which starts it again if it stopped. If Windows refuses the startup trigger (it needs an administrator), the worker starts it after a boot instead. No time limit.\n- Listens on: \`http://${bindHost(cfg)}:${rt.port}/\` (APP_HOST and APP_PORT are written to the application's .env)`
      : `- Kind: **batch**, ${describeSchedule(rt.schedule)}${rt.schedule?.type === 'startup' ? ' (an at-startup trigger, one minute after boot; if Windows refuses it because it needs an administrator, the factory worker starts the task after a boot instead)' : ''}. Stopped if it runs longer than ${cfg.runtime.runTimeoutMinutes} minutes. A run never overlaps the previous one.`,
    `- Output: appended to \`${l.log}\``,
    fs.existsSync(path.join(l.workingDirectory, 'requirements.txt')) ? `- Python: \`.venv\` in the published folder is created (reusing the server's installed packages) and \`requirements.txt\` installed with pip, again only when requirements.txt changes` : '',
    '',
    'Nothing else on the server is touched: no IIS site, app pool or other task.',
  ].join('\n');
}

// ---- Executing the script ----

export type RuntimeSpec = Record<string, unknown> & { op: string; folder: string; name: string };

/** The script runs from a file the worker owns, rewritten whenever it differs from the bundled copy. */
export function scriptFile(store: Store): string {
  const file = store.p('runtime', 'forge-runtime.ps1');
  const text = SCRIPT.replace(/\r?\n/g, '\r\n');
  if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== text) writeAtomic(file, text);
  return file;
}

function runScript(spec: RuntimeSpec, file: string, signal?: AbortSignal): Promise<Record<string, any>> {
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-NoLogo', '-File', file], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => child.kill(), 180_000);
    signal?.addEventListener('abort', () => child.kill(), { once: true });
    child.stdout.on('data', (b: Buffer) => (out += b.toString('utf8').slice(0, 1_000_000)));
    child.stderr.on('data', (b: Buffer) => (err += b.toString('utf8').slice(0, 4000)));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(new Error(`Could not start PowerShell: ${e.message}`));
    });
    child.on('close', () => {
      clearTimeout(timer);
      try {
        resolve(JSON.parse(out.slice(out.indexOf('{'))));
      } catch {
        reject(new Error(`The runtime script returned no usable result. ${redact(err.trim().split('\n')[0] ?? '')}`.trim()));
      }
    });
    child.stdin.end(JSON.stringify(spec));
  });
}

/** Demo mode and non-Windows: the same operations against a file, so the flow can be rehearsed. */
function simulate(store: Store, spec: RuntimeSpec): Record<string, any> {
  const file = store.p('runtime', 'simulated', `${spec.name}.json`);
  const t = readJson<Record<string, any> | null>(file, null);
  const save = (v: Record<string, any> | null) => (v ? writeJsonAtomic(file, v) : fs.rmSync(file, { force: true }));
  const status = (x: Record<string, any> | null) => ({ ok: true, simulated: true, exists: !!x, ...(x ?? {}) });
  switch (spec.op) {
    case 'status':
      return status(t);
    case 'register':
      save({ state: spec.enabled === false ? 'Disabled' : 'Ready', principal: 'worker (S4U)', lastRunTime: t?.lastRunTime ?? '', lastResult: t?.lastResult ?? 0 });
      return status(readJson(file, null));
    case 'unregister':
      save(null);
      return status(null);
    case 'enable':
    case 'disable':
    case 'start':
    case 'stop':
      if (!t) return { ok: false, error: 'The task is not registered.' };
      t.state = spec.op === 'disable' || spec.op === 'stop' ? 'Disabled' : spec.op === 'start' ? 'Running' : 'Ready';
      if (spec.op === 'start') t.lastRunTime = now();
      save(t);
      return status(t);
  }
  return { ok: false, error: `Unknown operation ${spec.op}.` };
}

/** Replaceable for tests. */
export const runtimeHost = { exec: runScript };

async function exec(cfg: FactoryConfig, store: Store, spec: RuntimeSpec, signal?: AbortSignal): Promise<Record<string, any>> {
  const r = cfg.demo || process.platform !== 'win32' ? simulate(store, spec) : await runtimeHost.exec(spec, scriptFile(store), signal);
  if (!r || r.ok === false) throw new Error(`Task Scheduler: ${redact(String(r?.error ?? 'no result'))}`);
  return r;
}

// ---- App settings (.env in the published folder) ----

const envFile = (cfg: FactoryConfig, app: AppEntry): string => path.join(publishedFolder(cfg, app), '.env');
const quoteEnv = (v: string): string => `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

/** Names (never values) of the settings in the application's .env. */
export function settingsKeys(cfg: FactoryConfig, app: AppEntry): string[] {
  try {
    return Object.keys(parseEnv(fs.readFileSync(envFile(cfg, app), 'utf8'))).sort();
  } catch {
    return [];
  }
}

/** Sets and removes keys in the application's .env, keeping every other line. Returns the resulting key names. */
export function writeAppSettings(cfg: FactoryConfig, app: AppEntry, set: Record<string, unknown>, remove: unknown[] = []): string[] {
  const file = envFile(cfg, app);
  const updates = new Map<string, string>();
  for (const [k, v] of Object.entries(set ?? {})) {
    if (!ENV_KEY.test(k)) throw new Error(`"${k}" is not a valid setting name (letters, digits and _, not starting with a digit).`);
    const value = String(v ?? '');
    if (/[\r\n\0]/.test(value) || value.length > 8000) throw new Error(`The value of ${k} must be one line of at most 8000 characters.`);
    updates.set(k, value);
  }
  const drop = new Set(remove.map(String));
  for (const k of drop) if (!ENV_KEY.test(k)) throw new Error(`"${k}" is not a valid setting name.`);
  const lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split(/\r?\n/) : [];
  const out: string[] = [];
  for (const line of lines) {
    const k = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line)?.[1];
    if (k && drop.has(k)) continue;
    if (k && updates.has(k)) {
      out.push(`${k}=${quoteEnv(updates.get(k)!)}`);
      updates.delete(k);
      continue;
    }
    out.push(line);
  }
  while (out.length && !out[out.length - 1].trim()) out.pop();
  for (const [k, v] of updates) out.push(`${k}=${quoteEnv(v)}`);
  writeAtomic(file, `${out.join('\r\n')}\r\n`);
  return settingsKeys(cfg, app);
}

// ---- The application's Python environment ----

const PYTHON = /^[A-Za-z0-9 _\-.:\\/]{1,260}$/;

/**
 * Makes sure an application with requirements.txt has its .venv: created with the server's installed
 * packages visible, then the requirements installed. Done again only when requirements.txt changes.
 * Returns what was done, or undefined when there is nothing to do.
 */
export async function preparePython(cfg: FactoryConfig, app: AppEntry, signal?: AbortSignal, progress?: (t: string) => void): Promise<string | undefined> {
  const pub = publishedFolder(cfg, app);
  const req = path.join(pub, 'requirements.txt');
  if (!fs.existsSync(req)) return undefined;
  const venvPy = path.join(pub, '.venv', 'Scripts', 'python.exe');
  const stamp = path.join(pub, '.venv', 'forge-requirements.sha256');
  const hash = sha256(fs.readFileSync(req));
  if (fs.existsSync(venvPy) && fs.existsSync(stamp) && fs.readFileSync(stamp, 'utf8').trim() === hash) return undefined;
  if (cfg.demo || process.platform !== 'win32') return 'Python environment: skipped (demo mode or not Windows).';
  const python = cfg.runtime.python || 'python';
  if (!PYTHON.test(python)) throw new Error('runtime.python in factory.config.json is not a plain program name or path.');
  const run = async (cmd: string, what: string) => {
    const r = await execCommand(cmd, { cwd: pub, timeoutMs: 10 * 60_000, signal: signal ?? new AbortController().signal });
    if (r.exitCode !== 0 || r.timedOut) throw new Error(`${what} failed${r.timedOut ? ' (timed out)' : ` (exit code ${r.exitCode})`}:\n${truncateMiddle(redact(r.output.trim()), 3000)}`);
    return r.output;
  };
  if (!fs.existsSync(venvPy)) {
    progress?.('Creating the Python environment (.venv)…');
    await run(`"${python}" -m venv --system-site-packages .venv`, `Creating .venv with ${python}`);
  }
  progress?.('Installing requirements.txt…');
  const pip = `"${venvPy}" -m pip install --disable-pip-version-check --no-input --prefer-binary`;
  let out: string;
  let note = '';
  try {
    out = await run(`${pip} -r requirements.txt`, 'Installing requirements.txt');
  } catch (first) {
    // An exact pin often has no prebuilt wheel for the server's Python and needs a compiler. Retry with the
    // pins relaxed so the versions already installed on the server, or any prebuilt wheel, satisfy them.
    const relaxed = relaxRequirements(fs.readFileSync(req, 'utf8'));
    if (!relaxed.changed.length) throw first;
    progress?.('Pinned versions failed; retrying with the server\'s installed versions…');
    fs.writeFileSync(path.join(pub, '.venv', 'forge-requirements-relaxed.txt'), relaxed.text);
    try {
      out = await run(`${pip} --only-binary=:all: -r .venv\\forge-requirements-relaxed.txt`, 'Installing requirements.txt with relaxed versions');
    } catch (second) {
      throw new Error(`${(first as Error).message.split('\n')[0]} Retrying without exact versions failed too:\n${pipErrors((second as Error).message)}`);
    }
    note = `; exact versions could not be installed for ${relaxed.changed.join(', ')}, so the server's versions are used`;
  }
  writeAtomic(stamp, hash);
  const installed = (out.match(/^Successfully installed (.+)$/m)?.[1] ?? '').trim();
  return `Python environment ready (.venv${installed ? `; installed ${installed}` : '; everything was already available'}${note}).`;
}

/** requirements.txt with exact or upper-bound pins dropped ("x==1.2" -> "x"); minimums and markers are kept. */
export function relaxRequirements(text: string): { text: string; changed: string[] } {
  const changed: string[] = [];
  const lines = text.split(/\r?\n/).map((line) => {
    const m = line.match(/^\s*([A-Za-z0-9][A-Za-z0-9._-]*(?:\[[^\]]*\])?)\s*((?:===?|~=|<=?|!=)[^;#]*)(;[^#]*)?(#.*)?$/);
    if (!m) return line;
    const kept = m[2].split(',').map((s) => s.trim()).filter((s) => /^>=?/.test(s));
    changed.push(m[1]);
    return `${m[1]}${kept.length ? kept.join(',') : ''}${m[3] ? ` ${m[3].trim()}` : ''}`;
  });
  return { text: lines.join('\n'), changed };
}

/** The lines of pip output that say what went wrong, for a short error. */
function pipErrors(text: string): string {
  const lines = text.split('\n').filter((l) => /error|requires|not found|no matching distribution|could not find/i.test(l));
  return truncateMiddle((lines.length ? lines : text.split('\n').slice(-15)).join('\n').trim(), 2000);
}

let serverPythonCache: string | undefined;
/** The server's Python version and installed packages, for telling the builder what it can rely on. */
export function serverPython(cfg: FactoryConfig): string {
  if (serverPythonCache !== undefined) return serverPythonCache;
  serverPythonCache = '';
  if (cfg.demo || process.platform !== 'win32') return serverPythonCache;
  const python = cfg.runtime.python || 'python';
  if (!PYTHON.test(python)) return serverPythonCache;
  try {
    const version = execFileSync(python, ['--version'], { encoding: 'utf8', timeout: 20_000, windowsHide: true }).trim();
    const list = execFileSync(python, ['-m', 'pip', 'list', '--format=freeze', '--disable-pip-version-check'], { encoding: 'utf8', timeout: 60_000, windowsHide: true })
      .split(/\r?\n/).map((l) => l.trim()).filter((l) => /^[A-Za-z0-9._-]+==/.test(l));
    serverPythonCache = `${version} with ${list.length} packages installed: ${list.slice(0, 250).join(', ')}`;
  } catch {
    serverPythonCache = '';
  }
  return serverPythonCache;
}

/** The end of the application's runtime log, for saying why a start did not stay. */
function logTail(app: AppEntry, lines = 15): string {
  try {
    const text = fs.readFileSync(path.join(app.publishedPath!, 'logs', 'forge-runtime.log'), 'utf8');
    return redact(text.trimEnd().split(/\r?\n/).slice(-lines).join('\n'));
  } catch {
    return '';
  }
}

/** Waits a little for a service that has just been started, then says why it is not answering if it is not. */
async function settle(cfg: FactoryConfig, store: Store, app: AppEntry, rt: AppRuntime, state: RuntimeState, signal?: AbortSignal): Promise<string> {
  for (let i = 0; i < 4 && !state.health?.ok; i++) {
    await new Promise((r) => setTimeout(r, cfg.demo ? 0 : 3000));
    state.health = await serviceHealth(cfg, rt.port!);
  }
  if (state.health?.ok) return '';
  state.task = await exec(cfg, store, { op: 'status', folder: rt.taskFolder, name: rt.taskName, port: rt.port }, signal);
  const tail = logTail(app);
  return `\n\n**It is not answering.** Task state: ${state.task.state ?? 'unknown'}${state.task.lastResult !== undefined ? `, last result ${state.task.lastResult}` : ''}.${tail ? ` The end of \`logs\\forge-runtime.log\`:\n\n\`\`\`\n${tail}\n\`\`\`` : ' Its log is empty.'}`;
}

// ---- The application's manifest (forge-app.json): its kind, and where each setting comes from ----

export const MANIFEST_FILE = 'forge-app.json';
const RESERVED_KEYS = new Set(['APP_HOST', 'APP_PORT']);
const PG_PARTS = ['url', 'host', 'port', 'database', 'user', 'password', 'sslmode'] as const;
const SF_PARTS: Record<string, string> = { client_id: 'CLIENT_ID', client_secret: 'CLIENT_SECRET', login_url: 'LOGIN_URL', username: 'USERNAME', password: 'PASSWORD', security_token: 'SECURITY_TOKEN' };

export type SettingSource =
  | { type: 'postgres'; connection: string; part: (typeof PG_PARTS)[number] }
  | { type: 'salesforce'; org: string; part: string }
  | { type: 'smtp'; part: (typeof SMTP_PARTS)[number] }
  | { type: 'generate'; bytes: number }
  | { type: 'value'; value: string };

const SMTP_PARTS = ['host', 'port', 'from', 'user', 'password', 'tls'] as const;
const SMTP_DEFAULTS: Partial<Record<(typeof SMTP_PARTS)[number], string>> = { port: '25', tls: 'false', user: '', password: '' };

/** True when the worker's secrets file names a mail relay (SMTP_HOST). */
export function smtpConfigured(cfg: FactoryConfig): boolean {
  return !!secretVars(cfg).SMTP_HOST;
}

export interface AppManifest {
  kind?: 'batch' | 'service';
  settings: { key: string; from: string; source: SettingSource }[];
}

/** "postgres:<connection>[:<part>]", "salesforce:<org>:<part>", "generate[:<bytes>]" or "value:<text>". */
export function parseSource(cfg: FactoryConfig, key: string, raw: unknown): SettingSource {
  const s = String(raw ?? '').trim();
  const [type, a = '', b = ''] = s.split(':');
  if (type === 'postgres') {
    const c = cfg.postgres?.connections?.[a];
    if (!c) throw new Error(`${key}: "${a}" is not a registered PostgreSQL connection (${Object.keys(cfg.postgres?.connections ?? {}).join(', ') || 'none'}).`);
    if (c.access === 'internal') throw new Error(`${key}: the PostgreSQL connection "${a}" is internal to the factory and cannot be given to an application.`);
    const part = (b || 'url') as (typeof PG_PARTS)[number];
    if (!PG_PARTS.includes(part)) throw new Error(`${key}: the PostgreSQL part must be one of ${PG_PARTS.join(', ')}.`);
    return { type, connection: a, part };
  }
  if (type === 'salesforce') {
    if (!cfg.salesforce.orgs.includes(a)) throw new Error(`${key}: "${a}" is not a registered Salesforce org alias (${cfg.salesforce.orgs.join(', ') || 'none'}).`);
    if (!SF_PARTS[b]) throw new Error(`${key}: the Salesforce part must be one of ${Object.keys(SF_PARTS).join(', ')}.`);
    return { type, org: a, part: b };
  }
  if (type === 'smtp') {
    const part = a as (typeof SMTP_PARTS)[number];
    if (!SMTP_PARTS.includes(part)) throw new Error(`${key}: the SMTP part must be one of ${SMTP_PARTS.join(', ')}.`);
    return { type, part };
  }
  if (type === 'generate') {
    const bytes = a ? Number(a) : 32;
    if (!Number.isInteger(bytes) || bytes < 16 || bytes > 128) throw new Error(`${key}: generate takes a size from 16 to 128 bytes.`);
    return { type, bytes };
  }
  if (type === 'value') return { type, value: s.slice('value:'.length) };
  throw new Error(`${key}: "${s}" is not a setting source. Use postgres:<connection>[:part], salesforce:<org>:<part>, smtp:<part>, generate[:bytes] or value:<text>.`);
}

export function describeSource(s: SettingSource): string {
  if (s.type === 'postgres') return `the ${s.connection} PostgreSQL connection (${s.part === 'url' ? 'connection URL' : s.part})`;
  if (s.type === 'salesforce') return `the ${s.org} Salesforce org (${s.part.replace('_', ' ')})`;
  if (s.type === 'smtp') return `the factory's mail relay (${s.part})`;
  if (s.type === 'generate') return `a random value generated once and then kept`;
  return 'a fixed value from the manifest';
}

/** The published manifest, checked, or undefined when the application has none. */
export function readManifest(cfg: FactoryConfig, app: AppEntry): AppManifest | undefined {
  const file = path.join(publishedFolder(cfg, app), MANIFEST_FILE);
  if (!fs.existsSync(file)) return undefined;
  let raw: { kind?: unknown; settings?: unknown };
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    throw new Error(`${MANIFEST_FILE} of ${app.name} is not valid JSON: ${(e as Error).message}`);
  }
  if (raw.kind !== undefined && raw.kind !== 'batch' && raw.kind !== 'service') throw new Error(`${MANIFEST_FILE}: kind must be "batch" or "service".`);
  if (raw.settings !== undefined && (typeof raw.settings !== 'object' || raw.settings === null || Array.isArray(raw.settings))) throw new Error(`${MANIFEST_FILE}: settings must be an object of NAME: "source".`);
  const settings = Object.entries((raw.settings ?? {}) as Record<string, unknown>).map(([key, from]) => {
    if (!ENV_KEY.test(key)) throw new Error(`${MANIFEST_FILE}: "${key}" is not a valid setting name.`);
    if (RESERVED_KEYS.has(key)) throw new Error(`${MANIFEST_FILE}: ${key} is set by the factory for services; leave it out.`);
    return { key, from: String(from), source: parseSource(cfg, key, from) };
  });
  return { kind: raw.kind as AppManifest['kind'], settings };
}

function pgParts(cfg: FactoryConfig, connection: string): Record<(typeof PG_PARTS)[number], string> {
  const v = secretVars(cfg);
  const k = `PG_${aliasKey(connection)}_`;
  const mode = (v[`${k}SSL`] || '').toLowerCase();
  const sslmode = mode === 'require' || mode === 'no-verify' ? 'require' : 'prefer';
  if (v[`${k}URL`]) {
    const u = new URL(v[`${k}URL`]);
    return { url: v[`${k}URL`], host: u.hostname, port: u.port || '5432', database: decodeURIComponent(u.pathname.slice(1)), user: decodeURIComponent(u.username), password: decodeURIComponent(u.password), sslmode: u.searchParams.get('sslmode') || sslmode };
  }
  const host = v[`${k}HOST`];
  const database = v[`${k}DATABASE`];
  const user = v[`${k}USER`];
  if (!host || !database || !user) throw new Error(`The PostgreSQL connection "${connection}" has no details in the worker's secrets file (${k}HOST, ${k}DATABASE, ${k}USER, ${k}PASSWORD).`);
  const password = v[`${k}PASSWORD`] ?? '';
  const port = v[`${k}PORT`] || '5432';
  const url = `postgresql://${encodeURIComponent(user)}${password ? `:${encodeURIComponent(password)}` : ''}@${host}:${port}/${encodeURIComponent(database)}${sslmode === 'require' ? '?sslmode=require' : ''}`;
  return { url, host, port, database, user, password, sslmode };
}

function resolveSource(cfg: FactoryConfig, key: string, s: SettingSource): string {
  if (s.type === 'postgres') return pgParts(cfg, s.connection)[s.part];
  if (s.type === 'salesforce') {
    const value = secretVars(cfg)[`SF_${aliasKey(s.org)}_${SF_PARTS[s.part]}`] || (s.part === 'login_url' ? cfg.salesforce.loginUrls?.[s.org] || 'https://login.salesforce.com' : '');
    if (!value) throw new Error(`${key}: the worker's secrets file has no SF_${aliasKey(s.org)}_${SF_PARTS[s.part]}.`);
    return value;
  }
  if (s.type === 'smtp') {
    // An unconfigured relay resolves to empty values, so the application starts with email turned off.
    const v = secretVars(cfg);
    return v.SMTP_HOST ? (v[`SMTP_${s.part.toUpperCase()}`] ?? SMTP_DEFAULTS[s.part] ?? '') : '';
  }
  if (s.type === 'generate') return randomBytes(s.bytes).toString('hex');
  return s.value;
}

/** Every value the manifest asks for, resolved on the worker. Generated values already in .env are kept. */
function resolveManifest(cfg: FactoryConfig, app: AppEntry, m: AppManifest | undefined): Record<string, string> {
  const have = new Set(settingsKeys(cfg, app));
  const out: Record<string, string> = {};
  for (const s of m?.settings ?? []) if (!(s.source.type === 'generate' && have.has(s.key))) out[s.key] = resolveSource(cfg, s.key, s.source);
  return out;
}

const manifestPreview = (m: AppManifest | undefined): string =>
  m?.settings.length ? `\n\nSettings written to the application's \`.env\` from the factory's own configuration (values are not shown):\n${m.settings.map((s) => `- \`${s.key}\` ← ${describeSource(s.source)}`).join('\n')}` : '';

// ---- Actions ----

export interface RuntimeDeps {
  cfg: FactoryConfig;
  store: Store;
  catalog: Catalog;
  audit: Audit;
  actor: string;
  jobId: string;
  /** Shows the preview and waits for a releaser. Throws when rejected. */
  approve(preview: string, reason: string, danger: boolean): Promise<void>;
  progress?(text: string): void;
  signal?: AbortSignal;
}

const NEEDS: Record<RuntimeAction, 'run' | 'schedule' | undefined> = { status: undefined, configure: 'schedule', enable: 'schedule', disable: 'schedule', remove: 'schedule', run: 'run', start: 'run', stop: 'run', restart: 'run' };

export const runtimeState = (store: Store, appId: string): RuntimeState | undefined => readJson<RuntimeState | undefined>(store.p('runtime', `${appId}.json`), undefined);

async function serviceHealth(cfg: FactoryConfig, port: number): Promise<RuntimeState['health']> {
  const url = `http://${bindHost(cfg)}:${port}/`;
  try {
    const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(8000) });
    await res.arrayBuffer().catch(() => undefined);
    return { url, ok: res.status < 500, status: res.status };
  } catch (e) {
    return { url, ok: false, error: (e as Error).message };
  }
}

/** One runtime action on one application: checked, previewed, approved, done, recorded. */
export async function runtimeAction(d: RuntimeDeps, appId: string, action: RuntimeAction, input: RuntimeInput = {}): Promise<{ text: string; state: RuntimeState }> {
  const { cfg, store, catalog, audit } = d;
  if (!RUNTIME_ACTIONS.includes(action)) throw new Error(`action must be one of ${RUNTIME_ACTIONS.join(', ')}.`);
  const app = catalog.get(appId);
  if (!app) throw new Error(`No application "${appId}" in the catalog.`);
  const need = NEEDS[action];
  if (need) {
    if (app.status !== 'managed') throw new Error(`${app.name} is a draft. An administrator approves the catalog entry first.`);
    if (!app.allowedActions.includes(need)) throw new Error(`The catalog entry of ${app.name} does not allow "${need}". An administrator adds it to the allowed actions.`);
  }
  let rt = app.runtime;
  if (action !== 'configure' && action !== 'status' && !rt) throw new Error(`${app.name} has no runtime yet. Configure it first (kind, launcher and schedule or port).`);
  if (action === 'run' && rt!.kind !== 'batch') throw new Error(`${app.name} is a service. Use start and stop.`);
  if ((action === 'start' || action === 'stop' || action === 'restart') && rt!.kind !== 'service') throw new Error(`${app.name} is a batch application. Use run, or enable and disable its schedule.`);

  const base = (r: AppRuntime) => ({ folder: r.taskFolder, name: r.taskName, port: r.port, ownPath: app.publishedPath });
  const state: RuntimeState = { ...(runtimeState(store, app.id) ?? {}), at: now(), by: d.actor, action, error: undefined };
  let text = '';
  const record = (detail: Record<string, unknown>) => audit.record(d.actor, `runtime.${action}`, { target: app.id, correlationId: d.jobId, detail });

  const manifest = action === 'configure' || action === 'start' || action === 'restart' || action === 'run' ? readManifest(cfg, app) : undefined;
  const values = resolveManifest(cfg, app, manifest);
  const settingsDetail = manifest?.settings.map((s) => `${s.key} <- ${s.source.type === 'value' ? 'value' : s.from}`);

  if (action === 'configure') {
    const auto = input.kind === undefined || input.kind === null || input.kind === '' || input.kind === 'auto';
    const kind = auto ? (manifest?.kind ?? rt?.kind) : input.kind;
    if (!kind) throw new Error(`${app.name} does not declare its kind in ${MANIFEST_FILE}, so choose batch or service.`);
    const next = validateRuntime(cfg, catalog.all(), app, { ...input, kind }, d.actor);
    const replaced = rt && rt.taskName !== next.taskName ? rt : undefined;
    const mismatch = manifest?.kind && manifest.kind !== next.kind ? `\n\n**Note:** the application declares itself a ${manifest.kind} in \`${MANIFEST_FILE}\`.` : '';
    await d.approve(`${taskPreview(cfg, app, next)}${rt ? `\n\nThis replaces the current runtime (${rt.kind}, ${rt.kind === 'service' ? `port ${rt.port}` : describeSchedule(rt.schedule)}).` : ''}${manifestPreview(manifest)}${next.kind === 'service' ? '\n\nThe service is started once the task is registered.' : ''}${mismatch}`, `Registers ${next.kind === 'service' ? 'and starts a service' : 'a scheduled batch task'} for ${app.name}.`, app.environment === 'production');
    fs.mkdirSync(path.join(app.publishedPath!, 'logs'), { recursive: true });
    writeAppSettings(cfg, app, { ...values, ...(next.kind === 'service' ? { APP_HOST: bindHost(cfg), APP_PORT: String(next.port) } : {}) });
    const py = await preparePython(cfg, app, d.signal, d.progress);
    if (replaced) await exec(cfg, store, { op: 'unregister', ...base(replaced) }, d.signal);
    const l = launcher(app, next);
    d.progress?.('Registering the task…');
    const registered = await exec(cfg, store, { op: 'register', ...base(next), kind: next.kind, execute: l.execute, arguments: l.arguments, workingDirectory: l.workingDirectory, schedule: next.schedule, timeLimitMinutes: cfg.runtime.runTimeoutMinutes, description: `Forge Factory: ${app.name} (${app.id}). Managed by the factory; change it there, not here.` }, d.signal);
    state.task = registered;
    if (next.kind === 'service') {
      d.progress?.('Starting the service…');
      state.task = await exec(cfg, store, { op: 'start', ...base(next), waitSeconds: 5 }, d.signal);
      state.health = await serviceHealth(cfg, next.port!);
    }
    const why = next.kind === 'service' ? await settle(cfg, store, app, next, state, d.signal) : '';
    catalog.setRuntime(app.id, next);
    rt = next;
    record({ kind: next.kind, entry: next.entry, arguments: next.arguments, port: next.port, schedule: next.schedule, task: `${next.taskFolder}${next.taskName}`, settings: settingsDetail });
    const triggers = Array.isArray(registered.triggers) ? registered.triggers.join(', ') : '';
    text = `Registered \`${next.taskFolder}${next.taskName}\` for ${app.name}: ${next.kind === 'service' ? `service on http://${bindHost(cfg)}:${next.port}/` : describeSchedule(next.schedule)}.${triggers ? ` Triggers: ${triggers}.` : ''}${registered.bootTriggerError ? ` Windows refused the startup trigger (${redact(String(registered.bootTriggerError)).slice(0, 200)}), so the factory worker starts it after a boot instead.` : ''}${py ? ` ${py}` : ''}${next.kind === 'service' && state.health?.ok ? ` It answers on ${state.health.url}.` : ''}${why}`;
  } else if (action === 'remove') {
    await d.approve(`Unregister \`${rt!.taskFolder}${rt!.taskName}\`${rt!.kind === 'service' ? ' and stop the service' : ''}. The published files and the catalog entry stay.`, `Removes the scheduled task of ${app.name}.`, false);
    if (rt!.kind === 'service') await exec(cfg, store, { op: 'stop', ...base(rt!) }, d.signal).catch(() => undefined);
    state.task = await exec(cfg, store, { op: 'unregister', ...base(rt!) }, d.signal);
    catalog.setRuntime(app.id, undefined);
    record({ task: `${rt!.taskFolder}${rt!.taskName}` });
    text = `Removed \`${rt!.taskFolder}${rt!.taskName}\`.`;
  } else if (action === 'restart') {
    await d.approve(`Restart \`${rt!.taskFolder}${rt!.taskName}\` (${app.name}) so it loads the published files: stop the task (and its server process, only if its command line or program is inside the published folder), then start it again.${manifestPreview(manifest)}`, `Restarts ${app.name}.`, app.environment === 'production');
    writeAppSettings(cfg, app, { ...values, APP_HOST: bindHost(cfg), APP_PORT: String(rt!.port) });
    const py = await preparePython(cfg, app, d.signal, d.progress);
    d.progress?.('Stopping…');
    const stopped = await exec(cfg, store, { op: 'stop', ...base(rt!) }, d.signal);
    d.progress?.('Starting…');
    state.task = await exec(cfg, store, { op: 'start', ...base(rt!), waitSeconds: 5 }, d.signal);
    state.health = await serviceHealth(cfg, rt!.port!);
    const why = await settle(cfg, store, app, rt!, state, d.signal);
    record({ task: `${rt!.taskFolder}${rt!.taskName}`, stoppedPid: stopped.stoppedPid ?? undefined, settings: settingsDetail });
    const left = stopped.listener && !stopped.stoppedPid ? ` Port ${rt!.port} was still held by process ${stopped.listener.pid} (${stopped.listener.name}), which could not be shown to belong to ${app.name}, so it was left alone and the new start may not get the port.` : '';
    text = `Restarted ${app.name}. Task state: ${state.task.state ?? 'unknown'}.${left}${py ? ` ${py}` : ''}${state.health?.ok ? ` Service answers on ${state.health.url} (HTTP ${state.health.status}).` : ''}${why}`;
  } else if (action === 'enable' || action === 'disable' || action === 'start' || action === 'stop') {
    const verb = { enable: 'Enable the schedule of', disable: 'Disable the schedule of', start: 'Start', stop: 'Stop' }[action];
    await d.approve(`${verb} \`${rt!.taskFolder}${rt!.taskName}\` (${app.name}).${action === 'stop' ? ' The watchdog trigger is disabled too, so it stays stopped until started again. If the server process outlives the task, it is stopped only when its command line or program is inside the published folder.' : ''}${action === 'start' ? manifestPreview(manifest) : ''}`, `${verb} ${app.name}.`, action === 'stop' && app.environment === 'production');
    if (action === 'start') writeAppSettings(cfg, app, { ...values, APP_HOST: bindHost(cfg), APP_PORT: String(rt!.port) });
    const py = action === 'start' ? await preparePython(cfg, app, d.signal, d.progress) : undefined;
    state.task = await exec(cfg, store, { op: action, ...base(rt!), waitSeconds: 5 }, d.signal);
    if (action === 'start' && rt!.port) state.health = await serviceHealth(cfg, rt!.port);
    const why = action === 'start' ? await settle(cfg, store, app, rt!, state, d.signal) : '';
    record({ task: `${rt!.taskFolder}${rt!.taskName}`, stoppedPid: state.task.stoppedPid ?? undefined, settings: action === 'start' ? settingsDetail : undefined });
    const left = action === 'stop' && state.task.listener ? ` Port ${rt!.port} is still in use by process ${state.task.listener.pid} (${state.task.listener.name}), which could not be shown to belong to ${app.name}, so it was left alone.` : '';
    const done = { enable: 'Enabled the schedule of', disable: 'Disabled the schedule of', start: 'Started', stop: 'Stopped' }[action];
    text = `${done} ${app.name}. Task state: ${state.task.state ?? 'unknown'}.${state.task.stoppedPid ? ` Stopped its server process ${state.task.stoppedPid}.` : ''}${left}${py ? ` ${py}` : ''}${state.health?.ok ? ` Service answers on ${state.health.url} (HTTP ${state.health.status}).` : ''}${why}`;
  } else if (action === 'run') {
    const l = launcher(app, rt!);
    await d.approve(`Run \`${rt!.entry}${rt!.arguments ? ` ${rt!.arguments}` : ''}\` once now in \`${l.workingDirectory}\`, as the worker account, for at most ${cfg.runtime.runTimeoutMinutes} minutes. The output is shown here.${manifestPreview(manifest)}`, `Runs ${app.name} once.`, app.environment === 'production');
    if (Object.keys(values).length) writeAppSettings(cfg, app, values);
    const py = await preparePython(cfg, app, d.signal, d.progress);
    d.progress?.(`Running ${rt!.entry}…`);
    const res = await execCommand(`"${path.join(l.workingDirectory, rt!.entry)}"${rt!.arguments ? ` ${rt!.arguments}` : ''}`, { cwd: l.workingDirectory, timeoutMs: cfg.runtime.runTimeoutMinutes * 60_000, signal: d.signal ?? new AbortController().signal });
    state.lastRun = { at: now(), by: d.actor, exitCode: res.exitCode, timedOut: res.timedOut, output: truncateMiddle(redact(res.output.trim()), 20_000) };
    record({ exitCode: res.exitCode, timedOut: res.timedOut, settings: settingsDetail });
    text = `${app.name} ${res.timedOut ? 'timed out' : `finished with exit code ${res.exitCode}`}.${py ? ` ${py}` : ''}\n\n\`\`\`\n${truncateMiddle(state.lastRun.output, 6000) || '[no output]'}\n\`\`\``;
  } else {
    if (rt) {
      state.task = await exec(cfg, store, { op: 'status', ...base(rt) }, d.signal);
      if (rt.kind === 'service' && rt.port) state.health = await serviceHealth(cfg, rt.port);
    }
    text = rt
      ? `${app.name}: task \`${rt.taskFolder}${rt.taskName}\` ${state.task?.exists ? `is ${state.task.state}` : 'is NOT registered'}${state.task?.lastRunTime ? `, last run ${state.task.lastRunTime} (result ${state.task.lastResult})` : ''}${state.task?.nextRunTime ? `, next run ${state.task.nextRunTime}` : ''}.${state.health ? ` Service ${state.health.ok ? `answers on ${state.health.url} (HTTP ${state.health.status})` : `does not answer on ${state.health.url} (${state.health.error ?? `HTTP ${state.health.status}`})`}.` : ''}`
      : `${app.name} has no runtime configured.`;
  }
  try {
    state.settingsKeys = settingsKeys(cfg, catalog.get(app.id) ?? app);
  } catch {
    state.settingsKeys = undefined;
  }
  writeJsonAtomic(store.p('runtime', `${app.id}.json`), state);
  return { text, state };
}

/**
 * What to do right after a publish so the application runs as its manifest says: configure it (first
 * time, or the declared kind changed), restart a service so it loads the new files, or re-configure a
 * batch app so its .env is refreshed. Undefined when there is nothing to do.
 */
export function afterPublish(cfg: FactoryConfig, app: AppEntry): { action: RuntimeAction; input: RuntimeInput; why: string } | undefined {
  if (app.status !== 'managed' || !app.allowedActions.includes('schedule') || !app.allowedActions.includes('run')) return undefined;
  const m = readManifest(cfg, app);
  const rt = app.runtime;
  if (!m) return rt?.kind === 'service' ? { action: 'restart', input: {}, why: `${app.name} runs as a service and keeps the old code loaded until it restarts.` } : undefined;
  if (m.kind && (!rt || rt.kind !== m.kind)) return { action: 'configure', input: { kind: m.kind }, why: `${app.name} declares itself a ${m.kind} in ${MANIFEST_FILE}${rt ? `, but it is set up as a ${rt.kind}` : ' and has no runtime yet'}.` };
  if (rt?.kind === 'service') return { action: 'restart', input: {}, why: `${app.name} runs as a service and keeps the old code loaded until it restarts.` };
  if (rt && m.settings.length) return { action: 'configure', input: {}, why: `${app.name}'s settings are refreshed from ${MANIFEST_FILE}.` };
  return undefined;
}

/** How soon after a boot the worker must come up for it to count as the server starting. */
export const BOOT_WINDOW_MINUTES = 20;

/**
 * Starts, once per boot, what was approved to run when the server starts: batch tasks scheduled "startup"
 * and services. A task an operator disabled (stopped, or schedule disabled) stays as it is. A worker
 * restarted later in the same boot does nothing.
 */
export async function startAfterBoot(cfg: FactoryConfig, store: Store, catalog: Catalog, audit: Audit, uptimeSeconds = os.uptime()): Promise<string[]> {
  const bootAt = Date.now() - uptimeSeconds * 1000;
  const file = store.p('runtime', 'boot.json');
  const last = readJson<{ bootAt?: number } | null>(file, null);
  if (last?.bootAt && Math.abs(last.bootAt - bootAt) < 5 * 60_000) return [];
  writeJsonAtomic(file, { bootAt, at: now() });
  if (uptimeSeconds > BOOT_WINDOW_MINUTES * 60) return [];
  const started: string[] = [];
  for (const app of catalog.all()) {
    const rt = app.runtime;
    if (!rt || app.status !== 'managed' || !app.allowedActions.includes('run')) continue;
    if (rt.kind !== 'service' && rt.schedule?.type !== 'startup') continue;
    const base = { folder: rt.taskFolder, name: rt.taskName, port: rt.port };
    try {
      const st = await exec(cfg, store, { op: 'status', ...base });
      if (!st.exists || st.bootTrigger || st.state === 'Disabled' || st.state === 'Running') continue;
      await exec(cfg, store, { op: 'start', ...base, waitSeconds: 1 });
      started.push(app.id);
      audit.record('worker', 'runtime.boot-start', { target: app.id, detail: { task: `${rt.taskFolder}${rt.taskName}`, kind: rt.kind } });
    } catch (e) {
      audit.record('worker', 'runtime.boot-start-failed', { target: app.id, detail: { error: redact((e as Error).message).slice(0, 300) } });
    }
  }
  return started;
}

/** What the model is told about running and creating applications. */
export function runtimePrompt(cfg: FactoryConfig): string {
  const r = cfg.runtime;
  return [
    '# Running, scheduling and creating applications',
    `With app_runtime you can run a batch application once, put it on a schedule, or keep a service (such as a web app) running, on this server. Tasks live in ${r.taskFolder} and run as the worker account. A releaser approves every change.`,
    r.portRange ? `Services get a port from ${r.portRange[0]}-${r.portRange[1]} and listen on ${bindHost(cfg)}; operators reach them from their laptops at http://${bindHost(cfg)}:<port>/.` : 'No port range is configured, so services cannot be set up yet; batch applications can.',
    cfg.newApps ? `With create_application you can create a brand-new application (empty folders under ${cfg.newApps.sourceRoot} and ${cfg.newApps.publishedRoot} plus a draft entry). Then the code is built through a change request on it.` : 'Creating new applications is not enabled (newApps in factory.config.json).',
    'Every web page you build or change follows the house style: load the web-app-style skill first, copy its app.css unchanged to static/app.css, build pages on its base.html, and use only its classes. No CSS framework, font or script from the internet. A reviewer treats a page without it as unfinished.',
    'Python applications: list every package in requirements.txt at the published root. The factory creates .venv there (with the server\'s installed packages visible) and installs requirements.txt before it configures, starts, restarts or runs the application; never publish a .venv yourself. run.bat must use "%~dp0.venv\\Scripts\\python.exe" when it exists and fall back to "python" otherwise, so it also works before the first set-up.',
    `Do not pin exact versions in requirements.txt (no "=="): list the package name, or a ">=" minimum only when the code needs it, so the versions already installed on the server are used. An exact pin often has no prebuilt package for the server's Python and then needs a C++ compiler the server does not have. Prefer packages the server already has.${serverPython(cfg) ? ` Server Python: ${serverPython(cfg)}.` : ''}`,
    'When you build an application that the factory will run: put a run.bat launcher at the root of what is published; call the program by absolute path with %~dp0; read every setting from the .env file next to it (python-dotenv or similar), including APP_HOST and APP_PORT for a service; never write .env yourself; write logs under logs\\.',
    `Also publish ${MANIFEST_FILE} at the same root. It tells the factory what the application is and fills its .env from the factory's own configuration, so nobody types a credential: {"kind": "service" | "batch", "settings": {"NAME": "source", ...}}. A web app or anything that keeps listening is a service; anything that runs and exits is batch. List every setting the code needs except APP_HOST and APP_PORT, which the factory sets for services. Sources:`,
    `- "postgres:<connection>" for a connection URL (postgresql://...), or "postgres:<connection>:host|port|database|user|password|sslmode" for one part. Connections: ${Object.entries(cfg.postgres?.connections ?? {}).filter(([, c]) => c.access !== 'internal').map(([n]) => n).join(', ') || 'none registered'}.`,
    `- "salesforce:<org>:client_id|client_secret|login_url|username|password|security_token". Orgs: ${cfg.salesforce.orgs.join(', ') || 'none registered'}.`,
    `- "smtp:host|port|from|user|password|tls" for sending email through the factory's mail relay (user and password may be empty for a relay that allows this server; tls is "true" or "false"). ${smtpConfigured(cfg) ? 'A relay is configured.' : 'No relay is configured yet (an administrator adds SMTP_HOST and SMTP_FROM to the worker\'s secrets file), so these settings arrive empty; say so in your report.'} Always treat email as optional: when SMTP_HOST is empty, skip sending and show that email is not configured instead of failing. Send with Python's smtplib; never hard-code an address, host or credential.`,
    '- "generate" (or "generate:<bytes>") for a random secret such as a session key, made once and then kept.',
    '- "value:<text>" for a fixed, non-secret value such as a log level.',
    `Example: {"kind": "service", "settings": {"DATABASE_URL": "postgres:automation-db", "FLASK_SECRET_KEY": "generate", "LOG_LEVEL": "value:INFO"}}. The values are written when a releaser configures, starts or runs the application, and are never shown to you. When you configure it with app_runtime, leave kind out so the factory uses the manifest.`,
  ].join('\n');
}

// ---- Provisioning ----

export const DEFAULT_NEW_APP_ACTIONS: AppEntry['allowedActions'] = ['analyze', 'modify', 'publish', 'rollback', 'run', 'schedule'];

/** Creates the empty source and published folders of a new application and its draft catalog entry. */
export function provisionApp(cfg: FactoryConfig, catalog: Catalog, input: { name?: unknown; type?: unknown; environment?: unknown; notes?: unknown; owner?: string }): AppEntry {
  const roots = cfg.newApps;
  if (!roots) throw new Error('New applications are not enabled: an administrator sets newApps (sourceRoot and publishedRoot) in factory.config.json.');
  for (const r of [roots.sourceRoot, roots.publishedRoot]) if (!isAllowedPath(cfg, r)) throw new Error(`newApps folder ${r} is outside allowedRoots.`);
  const name = String(input.name ?? '').trim().slice(0, 80);
  if (!name) throw new Error('The application needs a name.');
  const slug = slugify(name);
  if (catalog.get(slug)) throw new Error(`An application with the ID "${slug}" already exists.`);
  const src = path.join(roots.sourceRoot, slug);
  const pub = path.join(roots.publishedRoot, slug);
  for (const dir of [src, pub]) {
    if (CMD_SPECIAL.test(dir)) throw new Error(`The folder ${dir} contains a character cmd.exe cannot take safely.`);
    if (fs.existsSync(dir) && fs.readdirSync(dir).length) throw new Error(`The folder ${dir} already exists and is not empty. Choose another name, or add the existing codebase instead.`);
  }
  for (const dir of [src, pub]) fs.mkdirSync(dir, { recursive: true });
  return catalog.create({ id: slug, name, type: input.type, environment: input.environment, notes: input.notes, owner: input.owner, sourcePath: src, publishedPath: pub, allowedActions: DEFAULT_NEW_APP_ACTIONS, discoveredFrom: 'created by the factory' });
}
