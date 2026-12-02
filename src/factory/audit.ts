import * as fs from 'node:fs';
import { redactDeep } from './redact';
import { appendLine, now, readLines, sha256, Store } from './store';

export interface AuditRecord {
  seq: number;
  ts: string;
  chain: string;
  actor: string;
  action: string;
  target?: string;
  correlationId?: string;
  detail?: Record<string, unknown>;
  prev: string;
  hash: string;
}

const body = (r: Omit<AuditRecord, 'hash'>): string =>
  JSON.stringify([r.seq, r.ts, r.chain, r.actor, r.action, r.target ?? '', r.correlationId ?? '', r.detail ?? {}, r.prev]);

/**
 * Append-only audit log. Each record carries the hash of the one before it, so an edited or removed
 * record breaks the chain. Each process writes its own chain file, which keeps one writer per file.
 */
export class Audit {
  private seq = 0;
  private prev = '';
  private readonly file: string;

  constructor(
    private readonly store: Store,
    readonly chain: string,
  ) {
    this.file = store.p('audit', `${chain}.jsonl`);
    store.dir('audit');
    const all = readLines<AuditRecord>(this.file);
    const last = all[all.length - 1];
    if (last) {
      this.seq = last.seq;
      this.prev = last.hash;
    }
  }

  record(actor: string, action: string, extra: { target?: string; correlationId?: string; detail?: Record<string, unknown> } = {}): AuditRecord {
    const partial = { seq: ++this.seq, ts: now(), chain: this.chain, actor, action, ...redactDeep(extra), prev: this.prev };
    const rec: AuditRecord = { ...partial, hash: sha256(body(partial)) };
    this.prev = rec.hash;
    appendLine(this.file, rec);
    return rec;
  }
}

export function readAudit(store: Store, limit = 500): AuditRecord[] {
  let files: string[] = [];
  try {
    files = fs.readdirSync(store.p('audit')).filter((f) => f.endsWith('.jsonl'));
  } catch {
    return [];
  }
  return files
    .flatMap((f) => readLines<AuditRecord>(store.p('audit', f)))
    .sort((a, b) => (a.ts < b.ts ? 1 : -1))
    .slice(0, limit);
}

/** Recomputes every chain. Returns the first broken record of each chain, if any. */
export function verifyAudit(store: Store): { chain: string; records: number; ok: boolean; brokenAt?: number }[] {
  let files: string[] = [];
  try {
    files = fs.readdirSync(store.p('audit')).filter((f) => f.endsWith('.jsonl'));
  } catch {
    return [];
  }
  return files.map((f) => {
    const recs = readLines<AuditRecord>(store.p('audit', f));
    let prev = '';
    for (let i = 0; i < recs.length; i++) {
      const { hash, ...rest } = recs[i];
      if (rest.prev !== prev || rest.seq !== i + 1 || sha256(body(rest)) !== hash) {
        return { chain: f.replace(/\.jsonl$/, ''), records: recs.length, ok: false, brokenAt: i + 1 };
      }
      prev = hash;
    }
    return { chain: f.replace(/\.jsonl$/, ''), records: recs.length, ok: true };
  });
}
