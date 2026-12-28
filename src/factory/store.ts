import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

/** File-backed state. Every fact lives in a file under the data directory, so a restart loses nothing. */
export class Store {
  constructor(readonly root: string) {
    fs.mkdirSync(root, { recursive: true });
  }

  p(...parts: string[]): string {
    return path.join(this.root, ...parts);
  }

  dir(...parts: string[]): string {
    const d = this.p(...parts);
    fs.mkdirSync(d, { recursive: true });
    return d;
  }

  exists(...parts: string[]): boolean {
    return fs.existsSync(this.p(...parts));
  }

  readJson<T>(file: string, fallback: T): T {
    return readJson(this.p(file), fallback);
  }

  writeJson(file: string, value: unknown): void {
    writeJsonAtomic(this.p(file), value);
  }
}

export function readJson<T>(abs: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(abs, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

/** Write to a temporary file, then rename, so a reader never sees half a file. */
export function writeJsonAtomic(abs: string, value: unknown): void {
  writeAtomic(abs, JSON.stringify(value, null, 2));
}

export function writeAtomic(abs: string, text: string): void {
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const tmp = `${abs}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, text, 'utf8');
  // On Windows a rename fails while another process (a reader, the antivirus) has the target open; retry with a growing pause, about 2 s in all.
  for (let i = 0; ; i++) {
    try {
      fs.renameSync(tmp, abs);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (i >= 25 || !['EPERM', 'EACCES', 'EBUSY'].includes(code ?? '')) {
        fs.rmSync(tmp, { force: true });
        throw e;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(15 + i * 10, 150));
    }
  }
}

export function appendLine(abs: string, value: unknown): void {
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.appendFileSync(abs, JSON.stringify(value) + '\n', 'utf8');
}

export function readLines<T>(abs: string): T[] {
  let text: string;
  try {
    text = fs.readFileSync(abs, 'utf8');
  } catch {
    return [];
  }
  const out: T[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as T);
    } catch {
      // A torn last line from a crash mid-append: skip it.
    }
  }
  return out;
}

export const sha256 = (data: string | Buffer): string => crypto.createHash('sha256').update(data).digest('hex');

export const newId = (prefix: string): string =>
  `${prefix}_${Date.now().toString(36)}${crypto.randomBytes(4).toString('hex')}`;

export const now = (): string => new Date().toISOString();

/** IDs arrive in URLs; only these characters ever reach the file system. */
export const isSafeId = (s: unknown): s is string => typeof s === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,80}$/.test(s) && !s.includes('..');

export const slugify = (s: string): string =>
  s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'item';
