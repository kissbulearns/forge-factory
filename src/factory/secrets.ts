import * as fs from 'node:fs';
import * as os from 'node:os';
import { parseEnv, userEnvPath } from '../core/env';
import type { FactoryConfig } from './config';

let cache: { file: string; mtime: number; vars: Record<string, string> } | undefined;

/**
 * The worker's secrets file as key/value pairs. Only adapters call this; nothing here is ever
 * placed in a prompt, a tool result, an event or an audit record. Re-read when the file changes.
 */
export function secretVars(cfg: FactoryConfig): Record<string, string> {
  const file = cfg.envFile ? cfg.envFile.replace(/^~(?=$|[\\/])/, os.homedir()) : userEnvPath();
  try {
    const mtime = fs.statSync(file).mtimeMs;
    if (cache?.file !== file || cache.mtime !== mtime) cache = { file, mtime, vars: parseEnv(fs.readFileSync(file, 'utf8')) };
    return cache.vars;
  } catch {
    return {};
  }
}

/** "finance-prod" -> "FINANCE_PROD", for SF_<ALIAS>_ and PG_<ALIAS>_ keys. */
export const aliasKey = (alias: string): string => alias.toUpperCase().replace(/[^A-Z0-9]/g, '_');

export const forgetSecrets = (): void => {
  cache = undefined;
};
