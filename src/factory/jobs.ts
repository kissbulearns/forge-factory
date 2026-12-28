import * as fs from 'node:fs';
import type { ApprovalKind, Attachments, Todo, UiItem, Usage } from '../core/types';
import { emptyUsage } from '../core/types';
import { redactDeep } from './redact';
import type { Role } from './users';
import { appendLine, isSafeId, newId, now, readJson, readLines, sha256, Store, writeAtomic, writeJsonAtomic } from './store';

export const JOB_STATES = ['queued', 'running', 'waiting_for_approval', 'waiting_for_retry', 'succeeded', 'failed', 'cancelled', 'rollback_required', 'rolled_back'] as const;
export type JobState = (typeof JOB_STATES)[number];
export type JobKind = 'chat' | 'inventory' | 'analyze' | 'change' | 'rollback' | 'operation';
export const STAGES = ['intake', 'spec', 'build', 'gate', 'review', 'approval', 'publish', 'done'] as const;
export type Stage = (typeof STAGES)[number];

/** The legal moves. JobStore.transition refuses anything else. */
const TRANSITIONS: Record<JobState, JobState[]> = {
  queued: ['running', 'cancelled'],
  running: ['waiting_for_approval', 'waiting_for_retry', 'succeeded', 'failed', 'cancelled', 'rollback_required'],
  waiting_for_approval: ['running', 'waiting_for_retry', 'failed', 'cancelled'],
  waiting_for_retry: ['queued', 'running', 'failed', 'cancelled'],
  succeeded: ['queued'],
  failed: ['queued'],
  cancelled: ['queued'],
  rollback_required: ['queued', 'rolled_back', 'failed'],
  rolled_back: ['queued'],
};

export const isActive = (s: JobState): boolean => s === 'queued' || s === 'running' || s === 'waiting_for_approval' || s === 'waiting_for_retry';

export interface Job {
  schema: 1;
  /** Also the correlation ID carried by every event, approval, adapter call and audit record of the job. */
  id: string;
  kind: JobKind;
  title: string;
  owner: string;
  appId?: string;
  mode: 'ask' | 'agent';
  state: JobState;
  stage?: Stage;
  step?: string;
  attempt: number;
  /** Lines of the inbox already handled. */
  inboxCursor: number;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  endedAt?: string;
  lease?: { worker: string; expiresAt: number };
  worker?: string;
  model?: string;
  usage: Usage;
  costUsd?: number;
  requirementId?: string;
  round?: number;
  risk?: string;
  sourceHash?: string;
  artifactHash?: string;
  backupId?: string;
  error?: string;
  result?: string;
  params?: Record<string, unknown>;
}

export interface Approval {
  id: string;
  jobId: string;
  kind: ApprovalKind;
  needsRole: Role;
  createdAt: string;
  expiresAt: string;
  status: 'pending' | 'approved' | 'rejected' | 'expired';
  decidedBy?: string;
  decidedAt?: string;
  feedback?: string;
  always?: boolean;
}

export type JobEvent = { seq: number; ts: string } & (
  | { t: 'item'; item: UiItem }
  | { t: 'delta'; id: string; text: string }
  | { t: 'todos'; todos: Todo[] }
  | { t: 'job'; job: Job }
  | { t: 'stage'; stage: Stage; status: 'started' | 'passed' | 'failed' | 'changes' | 'skipped'; summary?: string; round?: number }
  | { t: 'progress'; text: string }
);

/** Least role that may answer each kind of approval. */
export const APPROVAL_ROLE: Record<ApprovalKind, Role> = {
  input: 'investigator',
  continue: 'investigator',
  command: 'developer',
  edit: 'developer',
  skill: 'developer',
  catalog: 'admin',
  provision: 'developer',
  publish: 'releaser',
  rollback: 'releaser',
  runtime: 'releaser',
};

export class JobStore {
  constructor(readonly store: Store) {
    store.dir('jobs');
    store.dir('queue');
    store.dir('active');
    store.dir('idempotency');
  }

  dir(id: string, ...parts: string[]): string {
    if (!isSafeId(id)) throw new Error('Bad job ID.');
    return this.store.p('jobs', id, ...parts);
  }

  /** Called by the control plane. An idempotency key makes a repeated submit return the first job. */
  create(input: { kind: JobKind; title: string; owner: string; appId?: string; mode: 'ask' | 'agent'; prompt: string; params?: Record<string, unknown>; idempotencyKey?: string; attachments?: Attachments }): Job {
    const keyFile = input.idempotencyKey ? this.store.p('idempotency', sha256(`${input.owner}:${input.idempotencyKey}`)) : undefined;
    if (keyFile && fs.existsSync(keyFile)) {
      const prior = this.get(fs.readFileSync(keyFile, 'utf8').trim());
      if (prior) return prior;
    }
    const job: Job = {
      schema: 1,
      id: newId('job'),
      kind: input.kind,
      title: input.title.slice(0, 120),
      owner: input.owner,
      appId: input.appId,
      mode: input.mode,
      state: 'queued',
      attempt: 0,
      inboxCursor: 0,
      createdAt: now(),
      updatedAt: now(),
      usage: emptyUsage(),
      params: input.params,
    };
    fs.mkdirSync(this.dir(job.id, 'approvals'), { recursive: true });
    writeJsonAtomic(this.dir(job.id, 'job.json'), job);
    this.addMessage(job.id, input.owner, input.prompt, input.attachments);
    if (keyFile) fs.writeFileSync(keyFile, job.id);
    return job;
  }

  get(id: string): Job | undefined {
    if (!isSafeId(id)) return undefined;
    return readJson<Job | undefined>(this.dir(id, 'job.json'), undefined);
  }

  list(): Job[] {
    let ids: string[] = [];
    try {
      ids = fs.readdirSync(this.store.p('jobs'));
    } catch {
      return [];
    }
    return ids
      .map((id) => this.get(id))
      .filter((j): j is Job => !!j)
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  }

  /** The worker is the only caller after creation, so job.json has one writer. */
  save(job: Job): void {
    job.updatedAt = now();
    writeJsonAtomic(this.dir(job.id, 'job.json'), job);
  }

  transition(job: Job, to: JobState, patch: Partial<Job> = {}): void {
    if (job.state !== to && !TRANSITIONS[job.state].includes(to)) {
      throw new Error(`Illegal job transition ${job.state} -> ${to} for ${job.id}.`);
    }
    Object.assign(job, patch, { state: to });
    if (to === 'running' && !job.startedAt) job.startedAt = now();
    if (!isActive(to)) {
      job.endedAt = now();
      job.lease = undefined;
    }
    this.save(job);
  }

  // ---- Control files written by the control plane, read by the worker ----

  /**
   * Attachments are written before the message line, so the worker never sees a message without them.
   * Each attached file is also kept as a job file, where the transcript can open it.
   */
  addMessage(id: string, from: string, text: string, att?: Attachments): void {
    let attachments: number | undefined;
    let files: string[] | undefined;
    if (att && (att.images.length || att.files.length)) {
      attachments = this.inbox(id).length;
      files = att.files.map((f, i) => `attachment-${attachments}-${i + 1}-${f.name.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 50)}${/\.(txt|md|csv|log)$/i.test(f.name) ? '' : '.txt'}`);
      att.files.forEach((f, i) => this.writeFile(id, files![i], f.text));
      writeJsonAtomic(this.dir(id, 'attachments', `${attachments}.json`), att);
    }
    appendLine(this.dir(id, 'inbox.jsonl'), { ts: now(), from, text, attachments, files });
    fs.writeFileSync(this.store.p('queue', id), now());
  }

  inbox(id: string): { ts: string; from: string; text: string; attachments?: number; files?: string[] }[] {
    return readLines(this.dir(id, 'inbox.jsonl'));
  }

  /** The images and file texts sent with one inbox message. */
  attachmentsOf(id: string, msg: { attachments?: number }): Attachments {
    if (msg.attachments === undefined || !Number.isInteger(msg.attachments)) return { images: [], files: [] };
    return readJson<Attachments>(this.dir(id, 'attachments', `${msg.attachments}.json`), { images: [], files: [] });
  }

  queued(): string[] {
    try {
      return fs.readdirSync(this.store.p('queue')).filter(isSafeId);
    } catch {
      return [];
    }
  }

  dequeue(id: string): void {
    fs.rmSync(this.store.p('queue', id), { force: true });
  }

  markActive(id: string, on: boolean): void {
    if (on) fs.writeFileSync(this.store.p('active', id), String(process.pid));
    else fs.rmSync(this.store.p('active', id), { force: true });
  }

  active(): string[] {
    try {
      return fs.readdirSync(this.store.p('active')).filter(isSafeId);
    } catch {
      return [];
    }
  }

  requestCancel(id: string, by: string): void {
    fs.writeFileSync(this.dir(id, 'cancel'), by);
    fs.writeFileSync(this.store.p('queue', id), now());
  }

  cancelRequested(id: string): string | undefined {
    try {
      return fs.readFileSync(this.dir(id, 'cancel'), 'utf8');
    } catch {
      return undefined;
    }
  }

  clearCancel(id: string): void {
    fs.rmSync(this.dir(id, 'cancel'), { force: true });
  }

  // ---- Approvals: the worker writes the request, the control plane writes the decision ----

  writeApproval(a: Approval): void {
    writeJsonAtomic(this.dir(a.jobId, 'approvals', `${a.id}.json`), a);
  }

  approval(jobId: string, id: string): Approval | undefined {
    if (!isSafeId(id)) return undefined;
    return readJson<Approval | undefined>(this.dir(jobId, 'approvals', `${id}.json`), undefined);
  }

  writeDecision(jobId: string, id: string, d: { decision: 'approve' | 'always' | 'reject'; feedback?: string; by: string }): void {
    writeJsonAtomic(this.dir(jobId, 'approvals', `${id}.decision.json`), { ...d, at: now() });
  }

  decision(jobId: string, id: string): { decision: 'approve' | 'always' | 'reject'; feedback?: string; by: string; at: string } | undefined {
    return readJson(this.dir(jobId, 'approvals', `${id}.decision.json`), undefined);
  }

  pendingApprovals(jobId: string): Approval[] {
    try {
      return fs
        .readdirSync(this.dir(jobId, 'approvals'))
        .filter((f) => f.endsWith('.json') && !f.endsWith('.decision.json'))
        .map((f) => readJson<Approval | undefined>(this.dir(jobId, 'approvals', f), undefined))
        .filter((a): a is Approval => !!a && a.status === 'pending');
    } catch {
      return [];
    }
  }

  // ---- Events ----

  eventsFile(id: string): string {
    return this.dir(id, 'events.jsonl');
  }

  events(id: string, after = 0): JobEvent[] {
    return readLines<JobEvent>(this.eventsFile(id)).filter((e) => e.seq > after);
  }

  // ---- Files a job leaves behind: one per stage, plus evidence ----

  writeFile(id: string, name: string, text: string): void {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,80}$/.test(name)) throw new Error('Bad file name.');
    writeAtomic(this.dir(id, 'files', name), text);
  }

  readFile(id: string, name: string): string | undefined {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,80}$/.test(name)) return undefined;
    try {
      return fs.readFileSync(this.dir(id, 'files', name), 'utf8');
    } catch {
      return undefined;
    }
  }

  files(id: string): string[] {
    try {
      return fs.readdirSync(this.dir(id, 'files')).sort();
    } catch {
      return [];
    }
  }
}

/** Appends a job's events. One instance per running job; redacts everything it writes. */
export class EventLog {
  private seq: number;

  constructor(
    private readonly jobs: JobStore,
    private readonly jobId: string,
  ) {
    const existing = readLines<JobEvent>(jobs.eventsFile(jobId));
    this.seq = existing.length ? existing[existing.length - 1].seq : 0;
  }

  emit(e: Record<string, unknown> & { t: JobEvent['t'] }): void {
    appendLine(this.jobs.eventsFile(this.jobId), redactDeep({ seq: ++this.seq, ts: now(), ...e }));
  }
}

// ---- Requirements and the automation tracker ----

export interface Requirement {
  id: string;
  title: string;
  description: string;
  appId?: string;
  status: 'open' | 'accepted' | 'in_progress' | 'done' | 'rejected';
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  jobIds: string[];
  acceptance?: string;
}

/**
 * Requirements are kept in the factory's own store behind this small class. It is the seam where an
 * adapter for an external task application goes: same methods, different backing.
 */
export class Requirements {
  constructor(private readonly store: Store) {}

  all(): Requirement[] {
    return this.store.readJson<Requirement[]>('requirements/requirements.json', []);
  }

  create(input: { title: string; description: string; appId?: string; createdBy: string; jobId?: string }): Requirement {
    const all = this.all();
    const req: Requirement = {
      id: `REQ-${String(all.length + 1).padStart(4, '0')}`,
      title: input.title.slice(0, 160),
      description: input.description.slice(0, 8000),
      appId: input.appId,
      status: 'open',
      createdBy: input.createdBy,
      createdAt: now(),
      updatedAt: now(),
      jobIds: input.jobId ? [input.jobId] : [],
    };
    this.store.writeJson('requirements/requirements.json', [...all, req]);
    return req;
  }

  update(id: string, patch: Partial<Pick<Requirement, 'status' | 'acceptance'>>): void {
    const all = this.all();
    const req = all.find((r) => r.id === id);
    if (!req) return;
    Object.assign(req, patch, { updatedAt: now() });
    this.store.writeJson('requirements/requirements.json', all);
  }
}

export interface TrackerEvent {
  eventId: string;
  idempotencyKey: string;
  ts: string;
  jobId: string;
  requirementId?: string;
  appId?: string;
  actor: string;
  worker: string;
  action: string;
  target?: string;
  artifactHash?: string;
  backupId?: string;
  outcome: 'succeeded' | 'failed' | 'rolled_back';
  error?: string;
}

/** Append-only record of execution events. A repeated idempotency key is ignored. */
export class Tracker {
  constructor(private readonly store: Store) {}

  append(e: Omit<TrackerEvent, 'eventId' | 'ts'>): boolean {
    const file = this.store.p('tracker', 'events.jsonl');
    if (readLines<TrackerEvent>(file).some((x) => x.idempotencyKey === e.idempotencyKey)) return false;
    appendLine(file, redactDeep({ eventId: newId('evt'), ts: now(), ...e }));
    return true;
  }

  all(): TrackerEvent[] {
    return readLines<TrackerEvent>(this.store.p('tracker', 'events.jsonl'));
  }
}
