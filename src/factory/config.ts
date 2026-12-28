import * as fs from 'node:fs';
import * as path from 'node:path';

export interface FactoryConfig {
  dataDir: string;
  /** Interface to bind. Use the server's private address, never 0.0.0.0 on a machine with a public interface. */
  host: string;
  port: number;
  /** HTTPS when set. Without it the service runs plain HTTP and says so on every page. */
  tls?: { pfx?: string; passphraseEnv?: string; cert?: string; key?: string };
  /** File with the Azure OpenAI connection values. Read only by the worker. */
  envFile?: string;
  /** Folders a codebase, published folder or backup may live in. Anything else is refused. */
  allowedRoots: string[];
  /**
   * The outer limit for folders a releaser approves from the browser (e.g. ["D:\\"]). Approved folders add to
   * allowedRoots, must be inside one of these, and can never be or contain a protected folder. Unset: no browser approvals.
   */
  folderLimit?: string[];
  concurrency: number;
  sessionMinutes: number;
  approvalTtlMinutes: number;
  /** Build/review rounds before a change request is handed to a person. */
  maxRounds: number;
  backupRetention: number;
  /**
   * orgs: registered aliases. loginUrls: sign-in address per alias (My Domain). extraHosts: further host suffixes, each starting with a dot.
   * credentialStatement: a named PostgreSQL statement that returns one row of credentials for the alias passed as $1.
   */
  salesforce: { orgs: string[]; maxRows: number; apiVersion?: string; loginUrls?: Record<string, string>; extraHosts?: string[]; credentialStatement?: string };
  /** Registered databases and the named statements that may run on them. Connection details are in the worker's secrets file. */
  postgres?: { connections?: Record<string, import('./postgres').PgConnection>; statements?: Record<string, import('./postgres').PgStatement> };
  /** Where a new application created from the browser gets its source and published folders. Both must be inside allowedRoots. */
  newApps?: { sourceRoot: string; publishedRoot: string };
  /**
   * Running and scheduling catalogued applications. The factory manages tasks only inside taskFolder, and they
   * run as the worker's own account without a stored password (S4U). portRange: the ports services may use, opened
   * once in the firewall by an administrator. bindHost: the address services are told to listen on.
   */
  /** python: the interpreter that creates an application's .venv (default "python" on the worker's PATH). */
  runtime: { taskFolder: string; portRange?: [number, number]; bindHost?: string; runTimeoutMinutes: number; python?: string };
  /** taskAuthors: when set, only scheduled tasks whose author matches one of these (DOMAIN\* style) are read. */
  inventory: { excludeTaskPaths: string[]; excludeTaskNames: string[]; taskAuthors?: string[] };
  pricing: { inputPerMillion: number; cachedInputPerMillion: number; outputPerMillion: number };
  /** fastReasoningEffort: reasoning effort for fast-track change requests (default "low"). */
  model: { maxCompletionTokens: number; reasoningEffort: string; contextWindow: number; fastReasoningEffort?: string };
  /** Simulated model and sample server data, for rehearsal on a machine with no Azure access. */
  demo: boolean;
}

export const defaultConfig = (): FactoryConfig => ({
  dataDir: './data',
  host: '127.0.0.1',
  port: 8787,
  allowedRoots: [],
  concurrency: 3,
  sessionMinutes: 60,
  approvalTtlMinutes: 24 * 60,
  maxRounds: 3,
  backupRetention: 5,
  salesforce: { orgs: [], maxRows: 200 },
  runtime: { taskFolder: '\\ForgeFactory\\Apps\\', runTimeoutMinutes: 30 },
  inventory: {
    excludeTaskPaths: ['\\Microsoft\\', '\\MicrosoftEdgeUpdate', '\\GoogleSystem\\', '\\Mozilla\\'],
    excludeTaskNames: ['MicrosoftEdgeUpdateTaskMachine*', 'GoogleUpdateTask*', 'OneDrive*', 'User_Feed_Synchronization*', 'CreateExplorerShellUnelevatedTask', 'npcapwatchdog', 'Optimize Start Menu Cache*'],
  },
  pricing: { inputPerMillion: 0, cachedInputPerMillion: 0, outputPerMillion: 0 },
  model: { maxCompletionTokens: 32000, reasoningEffort: 'default', contextWindow: 200000 },
  demo: false,
});

export function loadConfig(opts: { file?: string; demo?: boolean } = {}): FactoryConfig {
  const file = opts.file || process.env.FORGE_FACTORY_CONFIG || path.resolve('factory.config.json');
  const cfg = defaultConfig();
  let raw: Partial<FactoryConfig> = {};
  if (fs.existsSync(file)) {
    try {
      raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      throw new Error(`Could not parse ${file}: ${(e as Error).message}`);
    }
  }
  const merged: FactoryConfig = {
    ...cfg,
    ...raw,
    salesforce: { ...cfg.salesforce, ...raw.salesforce },
    runtime: { ...cfg.runtime, ...raw.runtime },
    inventory: { ...cfg.inventory, ...raw.inventory },
    pricing: { ...cfg.pricing, ...raw.pricing },
    model: { ...cfg.model, ...raw.model },
  };
  if (opts.demo) merged.demo = true;
  merged.dataDir = path.resolve(path.dirname(fs.existsSync(file) ? file : '.'), merged.dataDir);
  merged.allowedRoots = merged.allowedRoots.map((r) => path.resolve(r));
  if (merged.folderLimit) merged.folderLimit = merged.folderLimit.map((r) => path.resolve(r));
  if (merged.newApps) merged.newApps = { sourceRoot: path.resolve(merged.newApps.sourceRoot), publishedRoot: path.resolve(merged.newApps.publishedRoot) };
  return merged;
}

const fold = (s: string) => (process.platform === 'win32' ? s.toLowerCase() : s);

function realOf(p: string): string {
  try {
    return fs.realpathSync(path.resolve(p));
  } catch {
    return path.resolve(p);
  }
}

/** True when child is parent or inside it. Both are resolved through links first. */
export function isInside(parent: string, child: string): boolean {
  const rel = path.relative(fold(realOf(parent)), fold(realOf(child)));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export interface ApprovedFolder {
  path: string;
  by: string;
  at: string;
  note?: string;
}

export const approvedFoldersFile = (cfg: FactoryConfig): string => path.join(cfg.dataDir, 'settings', 'approved-folders.json');

const folderCache = new Map<string, { mtimeMs: number; list: ApprovedFolder[] }>();

/** Folders approved from the browser. Re-read when the file changes, so both processes see an approval at once. */
export function approvedFolders(cfg: FactoryConfig): ApprovedFolder[] {
  const file = approvedFoldersFile(cfg);
  let mtimeMs: number;
  try {
    mtimeMs = fs.statSync(file).mtimeMs;
  } catch {
    return [];
  }
  const hit = folderCache.get(file);
  if (hit && hit.mtimeMs === mtimeMs) return hit.list;
  let list: ApprovedFolder[] = [];
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    list = Array.isArray(raw) ? raw.filter((f) => f && typeof f.path === 'string' && path.isAbsolute(f.path)) : [];
  } catch {
    list = [];
  }
  folderCache.set(file, { mtimeMs, list });
  return list;
}

/** Folders no approval can reach: the operating system, installed programs, the factory itself, its data and its secrets. */
export function protectedFolders(cfg: FactoryConfig): string[] {
  const env = process.env;
  return [
    env.SystemRoot || env.windir,
    env.ProgramFiles,
    env['ProgramFiles(x86)'],
    env.ProgramData,
    cfg.dataDir,
    cfg.envFile ? path.dirname(cfg.envFile) : undefined,
    path.resolve(__dirname, '..'),
  ].filter((p): p is string => !!p).map((p) => path.resolve(p));
}

/** Why a folder cannot be approved from the browser, or undefined when it can. */
export function folderProblem(cfg: FactoryConfig, abs: string): string | undefined {
  if (!abs || !path.isAbsolute(abs)) return 'Give a full folder path, such as D:\\Sites\\MyApp.';
  const p = path.resolve(abs);
  if (fold(p) === fold(path.parse(p).root)) return 'A whole drive cannot be approved. Pick the application\'s own folder.';
  if (!cfg.folderLimit?.length) return 'Approving folders from the browser is switched off: factory.config.json has no "folderLimit".';
  if (!cfg.folderLimit.some((l) => isInside(l, p))) return `The folder is outside the factory's limit (${cfg.folderLimit.join(', ')}).`;
  const hit = protectedFolders(cfg).find((x) => isInside(x, p) || isInside(p, x));
  if (hit) return `The folder is, or contains, a protected folder (${hit}).`;
  return undefined;
}

/** True when abs is inside one of the allowed roots or an approved folder. With neither, nothing is allowed. */
export function isAllowedPath(cfg: FactoryConfig, abs: string): boolean {
  if (!abs || !path.isAbsolute(abs)) return false;
  if (cfg.allowedRoots.some((root) => isInside(root, abs))) return true;
  return approvedFolders(cfg).some((f) => !folderProblem(cfg, f.path) && isInside(f.path, abs));
}
