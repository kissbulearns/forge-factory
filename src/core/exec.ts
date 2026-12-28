import { execFileSync, spawn } from 'node:child_process';
import type { CommandResult } from './types';

const MAX_OUTPUT = 400_000;

/** Joins PATH lists, dropping blanks and case-insensitive duplicates, keeping the first occurrence. */
export function mergePath(...lists: string[]): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const list of lists) {
    for (const raw of list.split(';')) {
      const p = raw.trim();
      const key = p.replace(/[\\/]+$/, '').toLowerCase();
      if (!p || seen.has(key)) continue;
      seen.add(key);
      out.push(p);
    }
  }
  return out.join(';');
}

let pathReadAt = 0;
/**
 * A long-running process keeps the PATH it started with, so a tool installed later (dotnet, node, git) stays
 * "not recognized". On Windows this re-reads the machine and user PATH from the registry, at most once a
 * minute, and puts them in front of the PATH the process started with.
 */
export function refreshWindowsPath(): void {
  if (process.platform !== 'win32' || Date.now() - pathReadAt < 60_000) return;
  pathReadAt = Date.now();
  const read = (key: string): string => {
    try {
      const out = execFileSync('reg', ['query', key, '/v', 'Path'], { encoding: 'utf8', windowsHide: true, timeout: 10_000 });
      return out.match(/^\s*Path\s+REG_(?:EXPAND_)?SZ\s+(.*)$/im)?.[1]?.trim() ?? '';
    } catch {
      return '';
    }
  };
  const expand = (s: string) => s.replace(/%([^%;]+)%/g, (all, name: string) => process.env[name] ?? all);
  const machine = expand(read('HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment'));
  const user = expand(read('HKCU\\Environment'));
  if (machine || user) process.env.PATH = mergePath(machine, user, process.env.PATH ?? '');
}

export interface ExecOptions {
  cwd: string;
  timeoutMs: number;
  signal: AbortSignal;
  shell?: string;
  onOutput?: (chunk: string) => void;
}

/** Runs a shell command, streaming combined output. Kills the whole process tree on stop or timeout. */
export function execCommand(command: string, opts: ExecOptions): Promise<CommandResult> {
  return new Promise((resolve) => {
    const win = process.platform === 'win32';
    refreshWindowsPath();
    const env: NodeJS.ProcessEnv = { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1', SF_AUTOUPDATE_DISABLE: 'true', SF_DISABLE_TELEMETRY: 'true', CI: '1' };
    let child;
    try {
      child = spawn(command, {
        cwd: opts.cwd,
        shell: opts.shell || true,
        env,
        detached: !win,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      resolve({ exitCode: null, output: `Could not start the command: ${(e as Error).message}`, timedOut: false });
      return;
    }

    let output = '';
    let dropped = 0;
    let timedOut = false;
    let settled = false;

    const onData = (buf: Buffer) => {
      const text = buf.toString('utf8');
      if (output.length < MAX_OUTPUT) output += text;
      else dropped += text.length;
      opts.onOutput?.(text);
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);

    const kill = () => {
      if (!child.pid) return;
      try {
        if (win) spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
        else process.kill(-child.pid, 'SIGKILL');
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {
          // Already gone.
        }
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, opts.timeoutMs);
    const onAbort = () => kill();
    opts.signal.addEventListener('abort', onAbort, { once: true });

    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal.removeEventListener('abort', onAbort);
      if (dropped) output += `\n[... ${dropped} more characters of output dropped ...]`;
      resolve({ exitCode, output, timedOut });
    };
    child.on('error', (e) => {
      output += `\n${e.message}`;
      finish(null);
    });
    child.on('close', (code) => finish(code));
  });
}
