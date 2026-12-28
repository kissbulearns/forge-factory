import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { globToRegExp } from '../core/glob';
import type { AppEntry } from './catalog';
import type { FactoryConfig } from './config';
import SCRIPT from './inventory.ps1';
import { redactDeep } from './redact';
import { newId, Store, writeAtomic } from './store';

export interface RawInventory {
  host: string;
  collectedAt: string;
  iisAvailable: boolean;
  sites: { name: string; id: number; state: string; physicalPath: string; appPool: string; bindings: string[]; applications: { path: string; physicalPath: string; appPool: string }[] }[];
  appPools: { name: string; state: string; runtime: string; pipeline: string; identityType: string; identityUser: string }[];
  /** Tasks whose author is not in inventory.taskAuthors: counted, nothing else read. */
  tasksNotRead?: number;
  tasks: { name: string; path: string; state: string; author: string; principal: string; actions: { execute: string; arguments: string; workingDirectory: string }[]; triggers: string[]; lastRunTime: string; nextRunTime: string; lastResult: number | null }[];
  errors: string[];
}

export interface Candidate {
  /** What the scan could establish, each with the evidence for it. Nothing here is a fact until an operator approves a catalog entry. */
  type?: AppEntry['type'];
  publishedPath?: string;
  sourcePath?: string;
  evidence: string[];
  uncertain: string[];
}

export interface SiteRecord {
  kind: 'iis';
  key: string;
  site: string;
  application: string;
  state: string;
  bindings: string[];
  physicalPath: string;
  appPool: string;
  appPoolState?: string;
  appPoolSharedWith: string[];
  catalogId?: string;
  candidate: Candidate;
}

export interface TaskRecord {
  kind: 'task';
  key: string;
  name: string;
  path: string;
  state: string;
  principal: string;
  actions: { execute: string; arguments: string; workingDirectory: string }[];
  triggers: string[];
  lastRunTime: string;
  nextRunTime: string;
  lastResult: number | null;
  catalogId?: string;
  candidate: Candidate;
}

export interface InventoryResult {
  id: string;
  host: string;
  collectedAt: string;
  /** True when this is built-in sample data, not a scan of this machine. */
  sample: boolean;
  iisAvailable: boolean;
  errors: string[];
  sites: SiteRecord[];
  appPools: (RawInventory['appPools'][number] & { usedBy: string[] })[];
  tasks: TaskRecord[];
  excluded: { name: string; path: string; reason: string }[];
  /** How many tasks were not read because their author is not in inventory.taskAuthors. */
  tasksNotRead: number;
  taskAuthors: string[];
  unmapped: { kind: string; name: string; why: string }[];
}

/**
 * Runs the fixed read-only script from a file the worker owns, rewritten whenever it differs from the
 * bundled copy. (Piped to "powershell -Command -", a script is read line by line and multi-line blocks never run.)
 */
const AUTHOR_PATTERN = /^[A-Za-z0-9 _.\-\\*?$@]{1,100}$/;

function inventoryScript(cfg: FactoryConfig): string {
  const file = path.join(cfg.dataDir, 'inventory', 'forge-inventory.ps1');
  const text = SCRIPT.replace(/\r?\n/g, '\r\n');
  if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== text) writeAtomic(file, text);
  return file;
}

export function collect(cfg: FactoryConfig, onProgress: (text: string) => void, signal?: AbortSignal): Promise<{ raw: RawInventory; sample: boolean }> {
  if (process.platform !== 'win32') {
    if (cfg.demo) {
      onProgress('Demo mode: using built-in sample data, not a scan of this machine.');
      return Promise.resolve({ raw: SAMPLE(), sample: true });
    }
    return Promise.reject(new Error('The inventory reads IIS and Task Scheduler, so it runs only on Windows. Start the factory with --demo to see sample data on another system.'));
  }
  onProgress('Reading IIS sites, application pools and scheduled tasks (read-only)…');
  const file = inventoryScript(cfg);
  const authors = cfg.inventory.taskAuthors ?? [];
  for (const a of authors) if (!AUTHOR_PATTERN.test(a)) return Promise.reject(new Error(`inventory.taskAuthors: "${a}" is not a plain author pattern such as DOMAIN\\*.`));
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-NoLogo', '-File', file], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdin.end(JSON.stringify({ taskAuthors: authors, taskFolders: [cfg.runtime.taskFolder.replace(/[*?[\]]/g, '')] }));
    let out = '';
    let err = '';
    const timer = setTimeout(() => child.kill(), 180_000);
    signal?.addEventListener('abort', () => child.kill(), { once: true });
    child.stdout.on('data', (b: Buffer) => {
      if (out.length < 20_000_000) out += b.toString('utf8');
    });
    child.stderr.on('data', (b: Buffer) => (err += b.toString('utf8').slice(0, 4000)));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(new Error(`Could not start PowerShell: ${e.message}`));
    });
    child.on('close', () => {
      clearTimeout(timer);
      const start = out.indexOf('{');
      try {
        resolve({ raw: JSON.parse(out.slice(start)) as RawInventory, sample: false });
      } catch {
        reject(new Error(`The inventory script returned no usable result. ${err.trim().split('\n')[0] ?? ''}`.trim()));
      }
    });
  });
}

const fold = (p: string): string => path.normalize(p || '').replace(/[\\/]+$/, '').toLowerCase();
const arr = <T>(v: T[] | T | null | undefined): T[] => (Array.isArray(v) ? v : v == null ? [] : [v]);

function probeFolder(dir: string): { type?: AppEntry['type']; evidence: string[]; looksLikeSource: boolean } {
  const evidence: string[] = [];
  let type: AppEntry['type'] | undefined;
  let looksLikeSource = false;
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return { evidence: [`Folder ${dir} could not be read by the worker identity.`], looksLikeSource: false };
  }
  const has = (re: RegExp) => names.find((n) => re.test(n));
  if (has(/^\.git$/)) {
    looksLikeSource = true;
    evidence.push('Contains a .git folder.');
  }
  const py = has(/^(requirements\.txt|pyproject\.toml|app\.py|wsgi\.py|manage\.py)$/i);
  const net = has(/\.(csproj|sln)$/i);
  if (py) evidence.push(`Contains ${py}.`);
  if (net) {
    looksLikeSource = true;
    evidence.push(`Contains ${net}.`);
  }
  const webConfig = has(/^web\.config$/i);
  if (webConfig) {
    try {
      const text = fs.readFileSync(path.join(dir, webConfig), 'utf8').slice(0, 200_000);
      if (/wfastcgi|httpPlatform[\s\S]{0,400}python|python\.exe/i.test(text)) {
        type = 'python-iis';
        evidence.push('web.config points IIS at Python.');
      } else if (/aspNetCore|AspNetCoreModule/i.test(text)) {
        type = 'dotnet-iis';
        evidence.push('web.config loads the ASP.NET Core module.');
      } else if (has(/^bin$/i)) {
        type = 'dotnet-iis';
        evidence.push('web.config with a bin folder suggests ASP.NET.');
      }
    } catch {
      evidence.push('web.config exists but could not be read.');
    }
  }
  if (!type && py) type = 'python-iis';
  return { type, evidence, looksLikeSource };
}

/** Turns the raw scan into records: system tasks set aside with a reason, mappings marked uncertain, never guessed. */
export function analyse(raw: RawInventory, cfg: FactoryConfig, apps: AppEntry[], sample: boolean): InventoryResult {
  const data = redactDeep(raw);
  const sites = arr(data.sites);
  const pools = arr(data.appPools);
  const poolUsers = new Map<string, string[]>();
  const use = (pool: string, who: string) => poolUsers.set(pool, [...(poolUsers.get(pool) ?? []), who]);
  for (const s of sites) {
    use(s.appPool, s.name);
    for (const a of arr(s.applications)) use(a.appPool, `${s.name}${a.path}`);
  }

  const siteRecords: SiteRecord[] = [];
  for (const s of sites) {
    const entries = [{ application: '/', physicalPath: s.physicalPath, appPool: s.appPool }, ...arr(s.applications).map((a) => ({ application: a.path, physicalPath: a.physicalPath, appPool: a.appPool }))];
    for (const e of entries) {
      const label = `${s.name}${e.application === '/' ? '' : e.application}`;
      const probe = e.physicalPath && !sample ? probeFolder(e.physicalPath) : { evidence: [], looksLikeSource: false, type: undefined };
      const candidate: Candidate = { type: probe.type, publishedPath: e.physicalPath || undefined, evidence: [...probe.evidence], uncertain: [] };
      if (e.physicalPath) candidate.evidence.unshift(`IIS serves ${label} from ${e.physicalPath}.`);
      if (probe.looksLikeSource) {
        candidate.sourcePath = e.physicalPath;
        candidate.uncertain.push('The published folder looks like it is also the source. Confirm before relying on it.');
      } else {
        candidate.uncertain.push('Source folder is unknown. IIS only knows where the application is published.');
      }
      const match = apps.find(
        (a) => (a.publishedPath && fold(a.publishedPath) === fold(e.physicalPath)) || (a.iis?.site === s.name && (a.iis.application ?? '/') === e.application),
      );
      siteRecords.push({
        kind: 'iis',
        key: `iis:${label}`,
        site: s.name,
        application: e.application,
        state: s.state,
        bindings: arr(s.bindings),
        physicalPath: e.physicalPath,
        appPool: e.appPool,
        appPoolState: pools.find((p) => p.name === e.appPool)?.state,
        appPoolSharedWith: (poolUsers.get(e.appPool) ?? []).filter((u) => u !== label),
        catalogId: match?.id,
        candidate,
      });
    }
  }

  const nameRes = cfg.inventory.excludeTaskNames.map((g) => globToRegExp(g.toLowerCase()));
  const excluded: InventoryResult['excluded'] = [];
  const taskRecords: TaskRecord[] = [];
  for (const t of arr(data.tasks)) {
    const byPath = cfg.inventory.excludeTaskPaths.find((p) => `${t.path}`.toLowerCase().startsWith(p.toLowerCase()));
    const byName = nameRes.some((re) => re.test(t.name.toLowerCase()));
    if (byPath || byName) {
      excluded.push({ name: t.name, path: t.path, reason: byPath ? `Task folder ${byPath} is on the system exclusion list.` : 'Task name is on the system exclusion list.' });
      continue;
    }
    const actions = arr(t.actions);
    const candidate: Candidate = { evidence: [], uncertain: [] };
    const first = actions[0];
    if (first) {
      const all = `${first.execute} ${first.arguments}`;
      const script = /(?:"([^"]+\.(?:py|ps1|bat|cmd|exe))"|(\S+\.(?:py|ps1|bat|cmd|exe)))/i.exec(first.arguments) ?? /(?:"([^"]+\.(?:bat|cmd|ps1))"|(\S+\.(?:bat|cmd|ps1)))/i.exec(first.execute);
      const scriptPath = script?.[1] ?? script?.[2];
      if (/python|\.py\b/i.test(all)) candidate.type = 'python-batch';
      candidate.evidence.push(`Task runs: ${all.trim()}`);
      const folder = first.workingDirectory || (scriptPath && path.win32.isAbsolute(scriptPath) ? path.win32.dirname(scriptPath) : '');
      if (folder) {
        candidate.publishedPath = folder;
        candidate.uncertain.push(`The task runs from ${folder}. Whether that is also the source folder is not known.`);
      } else {
        candidate.uncertain.push('No working directory or absolute script path, so the folder it runs from is unknown.');
      }
    } else {
      candidate.uncertain.push('The task has no readable action.');
    }
    const match = apps.find((a) => a.tasks?.some((x) => x.name.toLowerCase() === t.name.toLowerCase()));
    taskRecords.push({ kind: 'task', key: `task:${t.path}${t.name}`, name: t.name, path: t.path, state: t.state, principal: t.principal, actions, triggers: arr(t.triggers), lastRunTime: t.lastRunTime, nextRunTime: t.nextRunTime, lastResult: t.lastResult, catalogId: match?.id, candidate });
  }

  const unmapped: InventoryResult['unmapped'] = [
    ...siteRecords.filter((r) => !r.catalogId).map((r) => ({ kind: 'IIS application', name: `${r.site}${r.application === '/' ? '' : r.application}`, why: 'Not in the application catalog.' })),
    ...taskRecords.filter((r) => !r.catalogId).map((r) => ({ kind: 'Scheduled task', name: `${r.path}${r.name}`, why: 'Not in the application catalog.' })),
    ...apps.filter((a) => !a.sourcePath).map((a) => ({ kind: 'Catalog entry', name: a.name, why: 'No source folder recorded.' })),
    ...apps.filter((a) => !a.publishedPath && a.type !== 'salesforce').map((a) => ({ kind: 'Catalog entry', name: a.name, why: 'No published folder recorded.' })),
  ];

  return {
    id: newId('inv'),
    host: data.host,
    collectedAt: data.collectedAt,
    sample,
    iisAvailable: !!data.iisAvailable,
    errors: arr(data.errors),
    sites: siteRecords,
    appPools: pools.map((p) => ({ ...p, usedBy: poolUsers.get(p.name) ?? [] })),
    tasks: taskRecords,
    excluded,
    tasksNotRead: Number(data.tasksNotRead) || 0,
    taskAuthors: cfg.inventory.taskAuthors ?? [],
    unmapped,
  };
}

export function saveInventory(store: Store, inv: InventoryResult): void {
  store.dir('inventory');
  store.writeJson(`inventory/${inv.id}.json`, inv);
  store.writeJson('inventory/latest.json', inv);
}

export const latestInventory = (store: Store): InventoryResult | undefined => store.readJson<InventoryResult | undefined>('inventory/latest.json', undefined);

/**
 * The stored scan, matched against the catalog as it is now: an entry added after the scan maps its item,
 * and what the entry records (such as the source folder) replaces what the scan could not know.
 */
export function withCatalog(inv: InventoryResult, apps: AppEntry[]): InventoryResult {
  const fromScan = (key: string) => apps.find((a) => a.discoveredFrom === `${inv.id} ${key}` || (a.discoveredFrom ?? '').endsWith(` ${key}`));
  const describe = <T extends SiteRecord | TaskRecord>(r: T, app: AppEntry | undefined): T => {
    if (!app) return { ...r, catalogId: undefined };
    const evidence = [...r.candidate.evidence, `Catalog entry ${app.id} (${app.status}) records source ${app.sourcePath ?? 'unmapped'} and published ${app.publishedPath ?? 'unmapped'}.`];
    const uncertain = app.sourcePath ? r.candidate.uncertain.filter((u) => !/source folder is unknown|also the source/i.test(u)) : r.candidate.uncertain;
    return { ...r, catalogId: app.id, candidate: { ...r.candidate, evidence, uncertain } };
  };
  const sites = inv.sites.map((s) =>
    describe(
      s,
      apps.find((a) => (a.publishedPath && s.physicalPath && fold(a.publishedPath) === fold(s.physicalPath)) || (a.iis?.site === s.site && (a.iis.application || '/') === s.application)) ?? fromScan(s.key),
    ),
  );
  const tasks = inv.tasks.map((t) => describe(t, apps.find((a) => a.tasks?.some((x) => x.name.toLowerCase() === t.name.toLowerCase())) ?? fromScan(t.key)));
  const unmapped: InventoryResult['unmapped'] = [
    ...sites.filter((r) => !r.catalogId).map((r) => ({ kind: 'IIS application', name: `${r.site}${r.application === '/' ? '' : r.application}`, why: 'Not in the application catalog.' })),
    ...tasks.filter((r) => !r.catalogId).map((r) => ({ kind: 'Scheduled task', name: `${r.path}${r.name}`, why: 'Not in the application catalog.' })),
    ...apps.filter((a) => !a.sourcePath).map((a) => ({ kind: 'Catalog entry', name: a.name, why: 'No source folder recorded.' })),
    ...apps.filter((a) => !a.publishedPath && a.type !== 'salesforce').map((a) => ({ kind: 'Catalog entry', name: a.name, why: 'No published folder recorded.' })),
  ];
  return { ...inv, sites, tasks, unmapped };
}

/** Bounded text for the model and the transcript. */
export function summarise(inv: InventoryResult, max = 60): string {
  const lines = [
    `SUMMARY: ${inv.sites.length} IIS application${inv.sites.length === 1 ? '' : 's'} across ${new Set(inv.sites.map((s) => s.site)).size} site(s), ${inv.appPools.length} application pool(s), ${inv.tasks.length} scheduled task(s) kept and ${inv.excluded.length} system task(s) set aside${inv.tasksNotRead ? `; ${inv.tasksNotRead} task(s) by other authors were not read (only ${inv.taskAuthors.join(', ')})` : ''}; ${inv.unmapped.length} item(s) unmapped.`,
    `Host ${inv.host}, collected ${inv.collectedAt}.${inv.sample ? ' THIS IS BUILT-IN SAMPLE DATA, NOT A SCAN OF THIS MACHINE.' : ''}`,
  ];
  if (!inv.iisAvailable) lines.push('IIS could not be read.');
  for (const e of inv.errors) lines.push(`Error: ${e}`);
  lines.push('', 'IIS applications:');
  for (const s of inv.sites.slice(0, max)) {
    lines.push(`- ${s.site}${s.application === '/' ? '' : s.application} [${s.state}] bindings ${s.bindings.join(', ') || 'none'} · path ${s.physicalPath || 'unknown'} · app pool ${s.appPool}${s.appPoolSharedWith.length ? ` (shared with ${s.appPoolSharedWith.join(', ')})` : ' (used by nothing else)'} · catalog: ${s.catalogId ?? 'UNMAPPED'}${s.candidate.type ? ` · looks like ${s.candidate.type}` : ''}`);
  }
  lines.push('', 'Scheduled tasks (system tasks excluded):');
  for (const t of inv.tasks.slice(0, max)) {
    const a = t.actions[0];
    lines.push(`- ${t.path}${t.name} [${t.state}] ${t.triggers.join('; ') || 'no trigger'} · runs ${a ? `${a.execute} ${a.arguments}`.trim() : 'unknown'} · catalog: ${t.catalogId ?? 'UNMAPPED'}`);
  }
  if (inv.sites.length > max || inv.tasks.length > max) lines.push(`[List cut at ${max} per kind. Open the Inventory page for all of it.]`);
  return lines.join('\n');
}

const SAMPLE = (): RawInventory => ({
  host: 'SAMPLE-SERVER',
  collectedAt: new Date().toISOString(),
  iisAvailable: true,
  sites: [
    { name: 'Default Web Site', id: 1, state: 'Started', physicalPath: 'C:\\inetpub\\wwwroot', appPool: 'DefaultAppPool', bindings: ['http *:80:'], applications: [{ path: '/timesheets', physicalPath: 'D:\\Apps\\timesheet-portal\\site', appPool: 'TimesheetPool' }, { path: '/reports', physicalPath: 'D:\\Apps\\reports-api\\publish', appPool: 'SharedDotNet' }] },
    { name: 'TaskBoard', id: 2, state: 'Started', physicalPath: 'D:\\Apps\\task-board', appPool: 'TaskBoardPool', bindings: ['http *:8085:'], applications: [] },
    { name: 'Legacy Intranet', id: 3, state: 'Stopped', physicalPath: 'D:\\Sites\\intranet-old', appPool: 'SharedDotNet', bindings: ['http *:8090:'], applications: [] },
  ],
  appPools: [
    { name: 'DefaultAppPool', state: 'Started', runtime: 'v4.0', pipeline: 'Integrated', identityType: 'ApplicationPoolIdentity', identityUser: '' },
    { name: 'TimesheetPool', state: 'Started', runtime: '', pipeline: 'Integrated', identityType: 'ApplicationPoolIdentity', identityUser: '' },
    { name: 'TaskBoardPool', state: 'Started', runtime: '', pipeline: 'Integrated', identityType: 'ApplicationPoolIdentity', identityUser: '' },
    { name: 'SharedDotNet', state: 'Started', runtime: 'v4.0', pipeline: 'Integrated', identityType: 'SpecificUser', identityUser: 'CORP\\svc-web' },
  ],
  tasks: [
    { name: 'Invoice Sync Nightly', path: '\\Automation\\', state: 'Ready', author: 'CORP\\ops', principal: 'CORP\\svc-batch', actions: [{ execute: 'C:\\Python312\\python.exe', arguments: 'D:\\Jobs\\invoice-sync\\run.py --mode nightly', workingDirectory: 'D:\\Jobs\\invoice-sync' }], triggers: ['Daily from 2026-01-05T01:30:00'], lastRunTime: new Date(Date.now() - 9 * 3600_000).toISOString(), nextRunTime: new Date(Date.now() + 15 * 3600_000).toISOString(), lastResult: 0 },
    { name: 'Ticket Export', path: '\\Automation\\', state: 'Ready', author: 'CORP\\ops', principal: 'CORP\\svc-batch', actions: [{ execute: 'cmd.exe', arguments: '/c D:\\Jobs\\ticket-export\\export.bat', workingDirectory: '' }], triggers: ['Weekly from 2026-01-04T06:00:00'], lastRunTime: new Date(Date.now() - 3 * 86400_000).toISOString(), nextRunTime: new Date(Date.now() + 4 * 86400_000).toISOString(), lastResult: 1 },
    { name: 'Cleanup Temp', path: '\\', state: 'Disabled', author: 'CORP\\ops', principal: 'SYSTEM', actions: [{ execute: 'powershell.exe', arguments: '-File D:\\Scripts\\cleanup.ps1', workingDirectory: '' }], triggers: ['Daily from 2025-06-01T03:00:00 (disabled)'], lastRunTime: '', nextRunTime: '', lastResult: null },
    { name: 'ScheduledDefrag', path: '\\Microsoft\\Windows\\Defrag\\', state: 'Ready', author: 'Microsoft', principal: 'SYSTEM', actions: [{ execute: '%windir%\\system32\\defrag.exe', arguments: '-c -h -o', workingDirectory: '' }], triggers: [], lastRunTime: '', nextRunTime: '', lastResult: 0 },
    { name: 'Windows Defender Scheduled Scan', path: '\\Microsoft\\Windows\\Windows Defender\\', state: 'Ready', author: 'Microsoft', principal: 'SYSTEM', actions: [{ execute: 'MpCmdRun.exe', arguments: 'Scan -ScheduleJob', workingDirectory: '' }], triggers: [], lastRunTime: '', nextRunTime: '', lastResult: 0 },
    { name: 'MicrosoftEdgeUpdateTaskMachineCore', path: '\\', state: 'Ready', author: '', principal: 'SYSTEM', actions: [{ execute: 'MicrosoftEdgeUpdate.exe', arguments: '/c', workingDirectory: '' }], triggers: ['Daily'], lastRunTime: '', nextRunTime: '', lastResult: 0 },
  ],
  errors: [],
});
