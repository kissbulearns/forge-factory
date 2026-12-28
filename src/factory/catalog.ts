import * as fs from 'node:fs';
import * as path from 'node:path';
import { FactoryConfig, isAllowedPath } from './config';
import { isSafeId, now, slugify, Store, writeAtomic } from './store';

export const APP_TYPES = ['python-iis', 'python-batch', 'dotnet-iis', 'salesforce', 'other'] as const;
export const ENVIRONMENTS = ['development', 'test', 'production'] as const;
export const ACTIONS = ['analyze', 'modify', 'publish', 'rollback', 'run', 'schedule'] as const;

export const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'] as const;
export interface Schedule {
  /** startup: started by the worker when it comes up after the server boots. */
  type: 'none' | 'startup' | 'daily' | 'weekly' | 'minutes';
  /** HH:MM, 24-hour, server time. */
  at?: string;
  days?: (typeof WEEKDAYS)[number][];
  every?: number;
}

/**
 * How the application is run. Set only by an approved runtime action, never by editing the entry.
 * batch: runs, does its work and exits; on demand and/or on a schedule. service: keeps running (a web app), watched by its task.
 */
export interface AppRuntime {
  kind: 'batch' | 'service';
  /** Launcher script, relative to the published folder. */
  entry: string;
  arguments?: string;
  port?: number;
  schedule?: Schedule;
  taskName: string;
  taskFolder: string;
  configuredBy: string;
  configuredAt: string;
}

export interface AppEntry {
  schema: 1;
  id: string;
  name: string;
  type: (typeof APP_TYPES)[number];
  /** A discovered or newly added application is a draft until an administrator approves it. */
  status: 'draft' | 'managed';
  environment: (typeof ENVIRONMENTS)[number];
  owner?: string;
  sourcePath?: string;
  versionPolicy?: string;
  buildCommands: string[];
  testCommands: string[];
  /** Folder inside the source that is published. Empty means the whole source folder. */
  artifactDir?: string;
  publishedPath?: string;
  iis?: { site?: string; application?: string; appPool?: string; bindings?: string[]; dedicatedAppPool?: boolean };
  tasks?: { name: string; path?: string; action?: string; workingDirectory?: string; schedule?: string }[];
  healthCheck?: { url?: string; expectStatus?: number };
  runtime?: AppRuntime;
  backup: { location?: string; retention?: number };
  /**
   * exclude: never copied, backed up or published (logs, caches, secrets).
   * publishExclude: part of the source and the job workspace, but never published (tests, docs).
   * alwaysRetain: files in the published folder a publish or rollback must never overwrite.
   * protectedPaths: files a change request may not alter.
   */
  rules: { exclude: string[]; publishExclude: string[]; alwaysRetain: string[]; protectedPaths: string[] };
  allowedActions: (typeof ACTIONS)[number][];
  approvalPolicy?: string;
  notes?: string;
  /** Values an analysis job proposed. They take effect only when an operator copies them into the entry. */
  suggested?: Record<string, unknown>;
  discoveredFrom?: string;
  approvedBy?: string;
  approvedAt?: string;
  createdAt: string;
  updatedAt: string;
}

const strList = (v: unknown, max = 40): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && !!x.trim() && x.length < 500).map((x) => x.trim()).slice(0, max) : [];
const str = (v: unknown, max = 500): string | undefined => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined);

export const DEFAULT_EXCLUDES = ['.git/**', 'node_modules/**', '__pycache__/**', '*.pyc', '.venv/**', 'venv/**', 'bin/Debug/**', 'obj/**', 'logs/**', '*.log', '.env', '.env.*', '.forge/**'];

export class Catalog {
  constructor(
    private readonly store: Store,
    private readonly cfg: FactoryConfig,
  ) {}

  all(): AppEntry[] {
    return this.store.readJson<AppEntry[]>('catalog/apps.json', []);
  }

  get(id: string): AppEntry | undefined {
    return this.all().find((a) => a.id === id);
  }

  private write(all: AppEntry[]): void {
    this.store.writeJson('catalog/apps.json', all.sort((a, b) => a.name.localeCompare(b.name)));
  }

  /** Validates operator input into an entry. Paths must sit inside the configured allowed roots. */
  normalise(raw: Record<string, any>, existing?: AppEntry): AppEntry {
    const name = str(raw.name, 80) ?? existing?.name;
    if (!name) throw new Error('The application needs a name.');
    const id = existing?.id ?? (isSafeId(raw.id) ? raw.id : slugify(name));
    const pathField = (key: 'sourcePath' | 'publishedPath'): string | undefined => {
      const v = str(raw[key], 400);
      if (!v) return undefined;
      const abs = path.resolve(v);
      if (!isAllowedPath(this.cfg, abs)) {
        throw new Error(`${key} "${v}" is outside the folders the factory may use. A releaser can approve the folder from the entry's dialog or the Settings page.`);
      }
      return abs;
    };
    const backupLocation = str(raw.backup?.location, 400);
    if (backupLocation && !isAllowedPath(this.cfg, path.resolve(backupLocation))) throw new Error(`The backup location "${backupLocation}" is outside the allowed folders.`);
    const type = APP_TYPES.includes(raw.type) ? raw.type : (existing?.type ?? 'other');
    const environment = ENVIRONMENTS.includes(raw.environment) ? raw.environment : (existing?.environment ?? 'development');
    const healthUrl = str(raw.healthCheck?.url, 400);
    if (healthUrl && !/^https?:\/\//i.test(healthUrl)) throw new Error('The health-check URL must start with http:// or https://.');
    return {
      schema: 1,
      id,
      name,
      type,
      status: existing?.status ?? 'draft',
      environment,
      owner: str(raw.owner, 80),
      sourcePath: pathField('sourcePath'),
      versionPolicy: str(raw.versionPolicy, 200),
      buildCommands: strList(raw.buildCommands, 10),
      testCommands: strList(raw.testCommands, 10),
      artifactDir: str(raw.artifactDir, 200)?.replace(/\\/g, '/').replace(/^\/+|\/+$/g, ''),
      publishedPath: pathField('publishedPath'),
      iis: raw.iis && typeof raw.iis === 'object'
        ? { site: str(raw.iis.site, 120), application: str(raw.iis.application, 200), appPool: str(raw.iis.appPool, 120), bindings: strList(raw.iis.bindings, 20), dedicatedAppPool: raw.iis.dedicatedAppPool === true }
        : undefined,
      tasks: Array.isArray(raw.tasks)
        ? raw.tasks.filter((t: any) => t && str(t.name)).slice(0, 30).map((t: any) => ({ name: str(t.name, 200)!, path: str(t.path, 300), action: str(t.action, 500), workingDirectory: str(t.workingDirectory, 400), schedule: str(t.schedule, 300) }))
        : undefined,
      healthCheck: healthUrl ? { url: healthUrl, expectStatus: Number.isInteger(raw.healthCheck?.expectStatus) ? raw.healthCheck.expectStatus : 200 } : undefined,
      runtime: existing?.runtime,
      backup: { location: backupLocation ? path.resolve(backupLocation) : undefined, retention: Number.isInteger(raw.backup?.retention) && raw.backup.retention > 0 ? Math.min(raw.backup.retention, 50) : undefined },
      rules: {
        exclude: raw.rules?.exclude ? strList(raw.rules.exclude) : (existing?.rules.exclude ?? DEFAULT_EXCLUDES),
        publishExclude: strList(raw.rules?.publishExclude),
        alwaysRetain: strList(raw.rules?.alwaysRetain),
        protectedPaths: strList(raw.rules?.protectedPaths),
      },
      allowedActions: Array.isArray(raw.allowedActions) ? ACTIONS.filter((a) => raw.allowedActions.includes(a)) : (existing?.allowedActions ?? ['analyze']),
      approvalPolicy: str(raw.approvalPolicy, 300),
      notes: str(raw.notes, 4000),
      suggested: existing?.suggested,
      discoveredFrom: str(raw.discoveredFrom, 200) ?? existing?.discoveredFrom,
      approvedBy: existing?.approvedBy,
      approvedAt: existing?.approvedAt,
      createdAt: existing?.createdAt ?? now(),
      updatedAt: now(),
    };
  }

  create(raw: Record<string, any>): AppEntry {
    const entry = this.normalise(raw);
    const all = this.all();
    if (all.some((a) => a.id === entry.id)) throw new Error(`An application with the ID "${entry.id}" already exists.`);
    this.write([...all, entry]);
    return entry;
  }

  update(id: string, raw: Record<string, any>): AppEntry {
    const all = this.all();
    const existing = all.find((a) => a.id === id);
    if (!existing) throw new Error(`No application "${id}".`);
    const entry = this.normalise(raw, existing);
    // Changing where an application lives or what may be done to it puts it back to draft for a fresh approval.
    const material = (e: AppEntry) => JSON.stringify([e.sourcePath, e.publishedPath, e.environment, e.allowedActions, e.iis?.appPool, e.iis?.dedicatedAppPool, e.buildCommands, e.testCommands, e.artifactDir]);
    if (existing.status === 'managed' && material(existing) !== material(entry)) {
      entry.status = 'draft';
      entry.approvedBy = undefined;
      entry.approvedAt = undefined;
    }
    this.write(all.map((a) => (a.id === id ? entry : a)));
    return entry;
  }

  approve(id: string, by: string): AppEntry {
    const all = this.all();
    const entry = all.find((a) => a.id === id);
    if (!entry) throw new Error(`No application "${id}".`);
    entry.status = 'managed';
    entry.approvedBy = by;
    entry.approvedAt = now();
    this.write(all);
    return entry;
  }

  /** Records (or clears) how the application is run, after an approved runtime action. Not a material change: the action itself was approved. */
  setRuntime(id: string, runtime: AppRuntime | undefined): AppEntry {
    const all = this.all();
    const entry = all.find((a) => a.id === id);
    if (!entry) throw new Error(`No application "${id}".`);
    const old = entry.runtime?.taskName;
    entry.runtime = runtime;
    const tasks = (entry.tasks ?? []).filter((t) => t.name !== old);
    if (runtime) tasks.push({ name: runtime.taskName, path: runtime.taskFolder, action: `${runtime.entry}${runtime.arguments ? ` ${runtime.arguments}` : ''}`, workingDirectory: entry.publishedPath, schedule: runtime.kind === 'service' ? 'service (kept running)' : describeSchedule(runtime.schedule) });
    entry.tasks = tasks.length ? tasks : undefined;
    entry.updatedAt = now();
    this.write(all);
    return entry;
  }

  setSuggested(id: string, suggested: Record<string, unknown>): void {
    const all = this.all();
    const entry = all.find((a) => a.id === id);
    if (!entry) return;
    entry.suggested = suggested;
    entry.updatedAt = now();
    this.write(all);
  }

  remove(id: string): void {
    this.write(this.all().filter((a) => a.id !== id));
  }

  // ---- Application profiles: what an analysis job learned about a codebase ----

  profile(id: string): string {
    try {
      return fs.readFileSync(this.store.p('knowledge', 'apps', id, 'profile.md'), 'utf8');
    } catch {
      return '';
    }
  }

  saveProfile(id: string, markdown: string): void {
    writeAtomic(this.store.p('knowledge', 'apps', id, 'profile.md'), markdown);
  }
}

export function describeSchedule(s?: Schedule): string {
  if (!s || s.type === 'none') return 'on demand only';
  if (s.type === 'startup') return 'when the server starts';
  if (s.type === 'daily') return `daily at ${s.at}`;
  if (s.type === 'weekly') return `weekly on ${(s.days ?? []).join(', ')} at ${s.at}`;
  return `every ${s.every} minutes`;
}

/** Compact description of an entry for the model. */
export function describeApp(a: AppEntry): string {
  const lines = [
    `- ID: ${a.id} · name: ${a.name} · type: ${a.type} · environment: ${a.environment} · catalog status: ${a.status}`,
    `- Source folder: ${a.sourcePath ?? 'unmapped'}`,
    `- Published folder: ${a.publishedPath ?? 'unmapped'}`,
  ];
  if (a.iis?.site) lines.push(`- IIS: site "${a.iis.site}"${a.iis.application ? `, application ${a.iis.application}` : ''}, app pool "${a.iis.appPool ?? 'unknown'}"${a.iis.dedicatedAppPool ? ' (dedicated)' : ' (not confirmed dedicated)'}${a.iis.bindings?.length ? `, bindings ${a.iis.bindings.join(', ')}` : ''}`);
  for (const t of a.tasks ?? []) lines.push(`- Scheduled task: ${t.path ?? ''}${t.name}${t.schedule ? ` · ${t.schedule}` : ''}${t.action ? ` · runs ${t.action}` : ''}`);
  if (a.buildCommands.length) lines.push(`- Build: ${a.buildCommands.join(' ; ')}`);
  if (a.testCommands.length) lines.push(`- Tests: ${a.testCommands.join(' ; ')}`);
  if (a.healthCheck?.url) lines.push(`- Health check: ${a.healthCheck.url}`);
  if (a.runtime) lines.push(`- Runtime: ${a.runtime.kind}, runs ${a.runtime.entry}${a.runtime.arguments ? ` ${a.runtime.arguments}` : ''}${a.runtime.port ? ` on port ${a.runtime.port}` : ''} · ${a.runtime.kind === 'service' ? 'kept running' : describeSchedule(a.runtime.schedule)} · task ${a.runtime.taskFolder}${a.runtime.taskName}`);
  lines.push(`- Allowed actions: ${a.allowedActions.join(', ') || 'none'}`);
  if (a.notes) lines.push(`- Notes: ${a.notes}`);
  return lines.join('\n');
}
