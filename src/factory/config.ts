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
  inventory: { excludeTaskPaths: string[]; excludeTaskNames: string[] };
  pricing: { inputPerMillion: number; cachedInputPerMillion: number; outputPerMillion: number };
  model: { maxCompletionTokens: number; reasoningEffort: string; contextWindow: number };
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
    inventory: { ...cfg.inventory, ...raw.inventory },
    pricing: { ...cfg.pricing, ...raw.pricing },
    model: { ...cfg.model, ...raw.model },
  };
  if (opts.demo) merged.demo = true;
  merged.dataDir = path.resolve(path.dirname(fs.existsSync(file) ? file : '.'), merged.dataDir);
  merged.allowedRoots = merged.allowedRoots.map((r) => path.resolve(r));
  return merged;
}

/** True when abs is inside one of the allowed roots. With no roots configured nothing is allowed. */
export function isAllowedPath(cfg: FactoryConfig, abs: string): boolean {
  if (!abs || !path.isAbsolute(abs)) return false;
  let real = path.resolve(abs);
  try {
    real = fs.realpathSync(real);
  } catch {
    // Not there yet; the resolved path is the best there is.
  }
  const fold = (s: string) => (process.platform === 'win32' ? s.toLowerCase() : s);
  return cfg.allowedRoots.some((root) => {
    let r = root;
    try {
      r = fs.realpathSync(root);
    } catch {
      // Keep as configured.
    }
    const rel = path.relative(fold(r), fold(real));
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  });
}
