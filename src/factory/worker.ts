import * as fs from 'node:fs';
import * as os from 'node:os';
import { Agent } from '../core/agent';
import { loadConnection, missingSettings } from '../core/env';
import { execCommand } from '../core/exec';
import { AzureOpenAIClient, LlmClient } from '../core/llm';
import { systemPrompt } from '../core/prompt';
import { loadRules, Rule } from '../core/rules';
import { newSessionState, RejectedError, Tool } from '../core/tools';
import { AbortError, ApprovalDecision, ApprovalKind, ApprovalRequest, ChatMessage, CommandResult, defaultPolicy, filesBlock, Host, newId, Policy, Todo, UiItem, Usage } from '../core/types';
import { Audit } from './audit';
import { AppEntry, Catalog, describeApp } from './catalog';
import type { FactoryConfig } from './config';
import { DemoLlm } from './demoLlm';
import { FACTORY_TOOLS, FactoryExt } from './factoryTools';
import { analyse, collect, saveInventory, summarise } from './inventory';
import { APPROVAL_ROLE, EventLog, isActive, Job, JobStore, Requirements, Stage, Tracker } from './jobs';
import { runChange, runRollback } from './pipeline';
import { pgPrompt } from './postgres';
import { redact } from './redact';
import { provisionApp, runtimeAction, runtimePrompt, runtimeState, startAfterBoot, writeAppSettings } from './runtime';
import { connectionMode } from './salesforce';
import { Skills } from './skills';
import { isSafeId, now, readJson, Store, writeJsonAtomic } from './store';
import { OperatorRules } from './userRules';
import { canSeeApp, Users } from './users';

const LEASE_MS = 20_000;
const MAX_ATTEMPTS = 3;

/** Bridges the agent core to a durable job: every UI update becomes a stored event, every approval a file. */
export class JobHost implements Host {
  private pending = new Map<string, string>();
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly w: Worker,
    private readonly job: Job,
    private readonly log: EventLog,
    private readonly signal: AbortSignal,
  ) {}

  upsert(item: UiItem): void {
    this.flush();
    if (item.kind === 'tool' && item.status === 'approval') {
      const kind: ApprovalKind = item.approvalKind ?? 'continue';
      item = { ...item, approvalKind: kind, needsRole: APPROVAL_ROLE[kind] };
    }
    this.log.emit({ t: 'item', item });
  }

  delta(id: string, text: string): void {
    this.pending.set(id, (this.pending.get(id) ?? '') + text);
    this.timer ??= setTimeout(() => this.flush(), 70);
  }

  flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    for (const [id, text] of this.pending) this.log.emit({ t: 'delta', id, text });
    this.pending.clear();
  }

  setTodos(todos: Todo[]): void {
    this.log.emit({ t: 'todos', todos });
  }

  setUsage(usage: Usage): void {
    const p = this.w.cfg.pricing;
    this.job.usage = usage;
    const fresh = Math.max(0, usage.input - usage.cachedInput);
    this.job.costUsd = p.inputPerMillion || p.outputPerMillion ? (fresh * p.inputPerMillion + usage.cachedInput * p.cachedInputPerMillion + usage.output * p.outputPerMillion) / 1e6 : undefined;
  }

  progress(text: string): void {
    this.log.emit({ t: 'progress', text });
  }

  emitJob(): void {
    this.log.emit({ t: 'job', job: { ...this.job, lease: undefined } });
  }

  /** Writes the request, parks the job, and waits for the control plane to write a decision. */
  async requestApproval(req: ApprovalRequest): Promise<ApprovalDecision> {
    const { jobs, audit, cfg } = this.w;
    const job = this.job;
    const id = req.toolItemId;
    const approval = { id, jobId: job.id, kind: req.kind, needsRole: APPROVAL_ROLE[req.kind], createdAt: now(), expiresAt: new Date(Date.now() + cfg.approvalTtlMinutes * 60_000).toISOString(), status: 'pending' as const };
    jobs.writeApproval(approval);
    jobs.transition(job, 'waiting_for_approval', { step: `Waiting for ${req.kind} approval` });
    this.flush();
    this.emitJob();
    audit.record('worker', 'approval.requested', { target: id, correlationId: job.id, detail: { kind: req.kind, needsRole: approval.needsRole } });
    let result: ApprovalDecision;
    let by = '';
    for (;;) {
      if (this.signal.aborted) {
        jobs.writeApproval({ ...approval, status: 'expired' });
        throw new AbortError();
      }
      const d = jobs.decision(job.id, id);
      if (d) {
        result = { decision: d.decision, feedback: d.feedback };
        by = d.by;
        break;
      }
      if (Date.now() > Date.parse(approval.expiresAt)) {
        result = { decision: 'reject', feedback: 'The approval request expired without an answer.' };
        break;
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    jobs.writeApproval({ ...approval, status: by ? (result.decision === 'reject' ? 'rejected' : 'approved') : 'expired', decidedBy: by || undefined, decidedAt: now(), feedback: result.feedback });
    audit.record(by || 'worker', `approval.${by ? (result.decision === 'reject' ? 'rejected' : 'approved') : 'expired'}`, { target: id, correlationId: job.id, detail: { kind: req.kind } });
    jobs.transition(job, 'running', { step: undefined });
    this.emitJob();
    return result;
  }

  runCommand(command: string, opts: { cwd: string; timeoutMs: number; signal: AbortSignal; onOutput?: (chunk: string) => void }): Promise<CommandResult> {
    return execCommand(command, opts);
  }

  async beforeWrite(): Promise<void> {}
  async afterWrite(): Promise<void> {}
}

/** Everything one running job needs. Passed to the pipeline. */
export interface Run {
  w: Worker;
  job: Job;
  log: EventLog;
  host: JobHost;
  signal: AbortSignal;
  notice(level: 'info' | 'warn' | 'error', text: string): void;
  say(markdown: string): void;
  stage(stage: Stage, status: 'started' | 'passed' | 'failed' | 'changes' | 'skipped', summary?: string): void;
  /** A stand-alone approval card. Resolves to the decision; never throws on reject. */
  ask(kind: ApprovalKind, card: { title: string; detail?: string; output?: string; danger?: boolean; reason?: string }): Promise<ApprovalDecision & { by: string }>;
  agent(opts: { root: string; mode: 'agent' | 'ask'; app?: AppEntry; role?: string; context?: string; policy?: Partial<Policy>; extraTools?: Tool[]; messages?: ChatMessage[]; onCheckpoint?: (m: ChatMessage[]) => void; reasoningEffort?: string }): Agent;
}

export class Worker {
  readonly identity = `${os.hostname()}:${process.pid}`;
  readonly jobs: JobStore;
  readonly catalog: Catalog;
  readonly skills: Skills;
  readonly rules: OperatorRules;
  readonly audit: Audit;
  readonly requirements: Requirements;
  readonly tracker: Tracker;
  private readonly users: Users;
  private readonly running = new Map<string, AbortController>();
  private timers: NodeJS.Timeout[] = [];
  private client: LlmClient | undefined;
  private modelName = '';

  constructor(
    readonly cfg: FactoryConfig,
    readonly store: Store,
  ) {
    this.jobs = new JobStore(store);
    this.catalog = new Catalog(store, cfg);
    this.skills = new Skills(store);
    this.rules = new OperatorRules(store);
    this.audit = new Audit(store, 'worker');
    this.requirements = new Requirements(store);
    this.tracker = new Tracker(store);
    this.users = new Users(store, cfg.sessionMinutes);
  }

  /** The model client is created on first use, so a missing connection fails the job that needs it, not the worker. */
  llm(): { client: LlmClient; model: string } {
    if (!this.client) {
      if (this.cfg.demo) {
        this.client = new DemoLlm();
        this.modelName = 'demo (scripted, no model)';
      } else {
        const conn = loadConnection({ explicitFile: this.cfg.envFile });
        const missing = missingSettings(conn);
        if (missing.length) throw new Error(`The model connection is not configured. Missing: ${missing.join(', ')}. Put the Azure OpenAI values in ${this.cfg.envFile || '~/.forge-factory/.env'} (readable only by the worker identity), or start with --demo.`);
        this.client = new AzureOpenAIClient(conn, { maxCompletionTokens: this.cfg.model.maxCompletionTokens, reasoningEffort: this.cfg.model.reasoningEffort });
        this.modelName = conn.deployment;
      }
    }
    return { client: this.client, model: this.modelName };
  }

  start(): void {
    this.recover(true);
    this.heartbeat();
    // A timer callback that throws would end the worker; a missed beat or tick is retried on the next one.
    const every = (name: string, ms: number, fn: () => void) =>
      setInterval(() => {
        try {
          fn();
        } catch (e) {
          console.error(`[worker] ${name} failed, retrying on the next interval: ${(e as Error).message}`);
        }
      }, ms);
    this.timers.push(every('tick', 400, () => this.tick()), every('heartbeat', 3000, () => this.heartbeat()), every('recovery', 10_000, () => this.recover(false)));
    this.audit.record('worker', 'worker.started', { detail: { identity: this.identity, demo: this.cfg.demo } });
    startAfterBoot(this.cfg, this.store, this.catalog, this.audit)
      .then((ids) => ids.length && console.log(`Started after the server restart: ${ids.join(', ')}`))
      .catch((e) => console.error(`Starting applications after the server restart failed: ${(e as Error).message}`));
  }

  stop(): void {
    for (const t of this.timers) clearInterval(t);
    for (const c of this.running.values()) c.abort();
  }

  private heartbeat(): void {
    writeJsonAtomic(this.store.p('worker', 'heartbeat.json'), { identity: this.identity, ts: now(), running: [...this.running.keys()], queued: this.jobs.queued().length, demo: this.cfg.demo });
    for (const id of this.running.keys()) {
      if (this.jobs.cancelRequested(id)) this.running.get(id)!.abort();
    }
  }

  /** Settings submitted for a job that never ran must not stay on disk. */
  private sweepSecretInbox(): void {
    const dir = this.store.p('inbox-secrets');
    let names: string[] = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return;
    }
    for (const n of names) {
      try {
        if (Date.now() - fs.statSync(`${dir}/${n}`).mtimeMs > 24 * 3600_000) fs.rmSync(`${dir}/${n}`, { force: true });
      } catch {
        // Gone already.
      }
    }
  }

  /** A job left running by a worker that is gone goes to waiting_for_retry and back on the queue. */
  private recover(boot: boolean): void {
    this.sweepSecretInbox();
    for (const id of this.jobs.active()) {
      if (this.running.has(id)) continue;
      const job = this.jobs.get(id);
      if (!job || !(job.state === 'running' || job.state === 'waiting_for_approval')) {
        this.jobs.markActive(id, false);
        continue;
      }
      const [host, pid] = (job.lease?.worker ?? '').split(':');
      let ownerAlive = false;
      if (host === os.hostname() && Number(pid) !== process.pid) {
        try {
          process.kill(Number(pid), 0);
          ownerAlive = true;
        } catch {
          ownerAlive = false;
        }
      }
      const expired = !job.lease || job.lease.expiresAt < Date.now();
      if (ownerAlive && !expired) continue;
      if (!boot && !expired) continue;
      for (const a of this.jobs.pendingApprovals(id)) this.jobs.writeApproval({ ...a, status: 'expired' });
      const log = new EventLog(this.jobs, id);
      job.attempt++;
      if (job.attempt >= MAX_ATTEMPTS) {
        this.jobs.transition(job, 'failed', { error: `The worker stopped ${job.attempt} times while running this job.` });
      } else {
        this.jobs.transition(job, 'waiting_for_retry', { step: 'Recovering after a worker restart' });
        fs.writeFileSync(this.store.p('queue', id), now());
      }
      log.emit({ t: 'item', item: { kind: 'notice', id: newId('n'), level: 'warn', text: (job.state as string) === 'failed' ? job.error! : 'The worker restarted while this job was running. Resuming from the last checkpoint; an approval that was waiting must be answered again.' } });
      log.emit({ t: 'job', job: { ...job, lease: undefined } });
      this.audit.record('worker', 'job.recovered', { correlationId: id, detail: { attempt: job.attempt, state: job.state } });
      this.jobs.markActive(id, false);
    }
  }

  private tick(): void {
    for (const id of this.jobs.queued()) {
      if (this.running.has(id)) continue;
      if (this.running.size >= this.cfg.concurrency) break;
      void this.runJob(id);
    }
  }

  private async runJob(id: string): Promise<void> {
    const { jobs } = this;
    const job = jobs.get(id);
    jobs.dequeue(id);
    if (!job) return;
    const log = new EventLog(jobs, id);
    const cancelBy = jobs.cancelRequested(id);
    if (cancelBy) {
      jobs.clearCancel(id);
      if (isActive(job.state)) {
        jobs.transition(job, 'cancelled', { step: undefined });
        log.emit({ t: 'job', job });
        this.audit.record(cancelBy, 'job.cancelled', { correlationId: id });
      }
      return;
    }
    if (job.state === 'running' || job.state === 'waiting_for_approval') return; // Owned by a live worker; recover() handles the rest.
    const hasWork = job.inboxCursor < jobs.inbox(id).length || job.state === 'queued' || job.state === 'waiting_for_retry';
    if (!hasWork) return;

    const controller = new AbortController();
    this.running.set(id, controller);
    jobs.markActive(id, true);
    const host = new JobHost(this, job, log, controller.signal);
    const lease = () => {
      job.lease = { worker: this.identity, expiresAt: Date.now() + LEASE_MS };
      jobs.save(job);
    };
    const beat = setInterval(lease, 4000);
    const run: Run = {
      w: this,
      job,
      log,
      host,
      signal: controller.signal,
      notice: (level, text) => host.upsert({ kind: 'notice', id: newId('n'), level, text }),
      say: (text) => host.upsert({ kind: 'assistant', id: newId('a'), text }),
      stage: (stage, status, summary) => {
        if (status === 'started') {
          job.stage = stage;
          job.step = `Stage: ${stage}`;
          jobs.save(job);
        }
        log.emit({ t: 'stage', stage, status, summary, round: job.round });
        host.emitJob();
      },
      ask: async (kind, card) => {
        const item: Extract<UiItem, { kind: 'tool' }> = { kind: 'tool', id: newId('t'), name: kind, title: card.title, detail: card.detail, output: card.output, status: 'approval', danger: card.danger, reason: card.reason, approvalKind: kind };
        host.upsert(item);
        const d = await host.requestApproval({ toolItemId: item.id, kind });
        if (controller.signal.aborted) throw new AbortError();
        host.upsert({ ...item, status: d.decision === 'reject' ? 'rejected' : 'done', reason: undefined });
        return { ...d, by: jobs.approval(job.id, item.id)?.decidedBy ?? '' };
      },
      agent: (o) => this.makeAgent(run, o),
    };

    try {
      if (job.state !== 'queued') jobs.transition(job, 'queued', { error: undefined, endedAt: undefined });
      jobs.transition(job, 'running', { worker: this.identity, error: undefined, endedAt: undefined });
      lease();
      host.emitJob();
      this.audit.record('worker', 'job.started', { correlationId: id, detail: { kind: job.kind, attempt: job.attempt, app: job.appId } });

      if (job.kind === 'inventory') await this.runInventory(run);
      else if (job.kind === 'change') await runChange(run);
      else if (job.kind === 'rollback') await runRollback(run);
      else if (job.kind === 'operation') await this.runOperation(run);
      else await this.runChat(run);

      host.flush();
      if ((job.state as string) === 'running') jobs.transition(job, 'succeeded', { step: undefined, attempt: 0 });
    } catch (e) {
      host.flush();
      const cancelled = e instanceof AbortError || controller.signal.aborted;
      const message = redact((e as Error).message || String(e));
      if (!cancelled) run.notice('error', message);
      if (isActive(job.state)) jobs.transition(job, cancelled ? 'cancelled' : 'failed', { step: undefined, error: cancelled ? undefined : message });
      const by = jobs.cancelRequested(id);
      jobs.clearCancel(id);
      this.audit.record(cancelled ? by || 'worker' : 'worker', cancelled ? 'job.cancelled' : 'job.failed', { correlationId: id, detail: cancelled ? {} : { error: message } });
    } finally {
      clearInterval(beat);
      job.lease = undefined;
      jobs.save(job);
      host.emitJob();
      if (job.state === 'succeeded') this.audit.record('worker', 'job.succeeded', { correlationId: id });
      jobs.markActive(id, false);
      this.running.delete(id);
    }
  }

  private makeAgent(run: Run, o: Parameters<Run['agent']>[0]): Agent {
    const { job } = run;
    const { client, model } = this.llm();
    job.model = model;
    const owner = this.users.get(job.owner) ?? { role: 'viewer' as const, apps: [] as string[] };
    const app = o.app;
    const projectRules: Rule[] = loadRules(o.root).map((r) => ({ ...r, source: 'project' as const }));
    const rules = [...this.rules.forApp(app?.id), ...projectRules];
    const profile = app ? this.catalog.profile(app.id) : '';
    const context = [
      app
        ? `# Application in scope\n${describeApp(app)}${profile ? `\n\n## Application profile (recorded by an earlier analysis; verify what you rely on)\n${profile.slice(0, 24_000)}` : '\n\nNo application profile has been recorded yet.'}`
        : '# Application in scope\nNone selected. This workspace is an empty scratch folder for the job. Use catalog_list to see the applications the factory knows.',
      this.skills.indexPrompt(),
      this.cfg.salesforce.orgs.length ? `# Salesforce\nRegistered read-only org aliases: ${this.cfg.salesforce.orgs.map((o) => `${o} (via ${connectionMode(this.cfg, o)})`).join(', ')}. Use sf_describe and sf_query; whether the Salesforce CLI is installed does not matter to you.` : '# Salesforce\nNo org alias is registered, so sf_describe and sf_query will refuse.',
      pgPrompt(this.cfg),
      runtimePrompt(this.cfg),
      o.context ?? '',
    ].filter(Boolean).join('\n\n');
    const policy: Policy = { ...defaultPolicy(), contextWindow: this.cfg.model.contextWindow, protectedPaths: app?.rules.protectedPaths ?? [], ...o.policy };
    const ext: FactoryExt = { cfg: this.cfg, store: this.store, catalog: this.catalog, skills: this.skills, jobs: this.jobs, job, audit: this.audit, canSee: (appId) => canSeeApp(owner, appId) };
    const effort = o.reasoningEffort;
    return new Agent({
      llm: effort ? { chat: (req) => client.chat({ ...req, reasoningEffort: effort }) } : client,
      host: run.host,
      root: o.root,
      policy,
      rules,
      mode: o.mode,
      system: systemPrompt({ root: o.root, mode: o.mode, rules, context, role: o.role }),
      session: newSessionState(),
      usage: job.usage,
      signal: run.signal,
      messages: o.messages,
      extraTools: [...FACTORY_TOOLS, ...(o.extraTools ?? [])],
      ext,
      redact,
      onCheckpoint: o.onCheckpoint,
    });
  }

  /** Chat and analysis jobs: one agent, one conversation, checkpointed after every step. */
  private async runChat(run: Run): Promise<void> {
    const { job } = run;
    const app = job.appId ? this.catalog.get(job.appId) : undefined;
    if (job.appId && !app) throw new Error(`Application "${job.appId}" is no longer in the catalog.`);
    let root: string;
    let mode = job.mode;
    if (app) {
      if (!app.sourcePath || !fs.existsSync(app.sourcePath)) throw new Error(`The source folder of ${app.name} is not recorded or cannot be read by the worker.`);
      root = app.sourcePath;
      // A conversation never edits a real source folder. Changes go through a change request, in a copy.
      mode = 'ask';
    } else {
      root = this.store.dir('jobs', job.id, 'work');
    }
    const file = this.jobs.dir(job.id, 'messages.json');
    const agent = run.agent({ root, mode, app, messages: readJson<ChatMessage[]>(file, []), onCheckpoint: (m) => writeJsonAtomic(file, m), policy: { shell: app ? 'readonly' : 'approval' } });
    for (;;) {
      const inbox = this.jobs.inbox(job.id);
      if (job.inboxCursor >= inbox.length) break;
      const msg = inbox[job.inboxCursor];
      const att = this.jobs.attachmentsOf(job.id, msg);
      run.host.upsert({ kind: 'user', id: `u_${job.inboxCursor}`, text: msg.text, images: att.images.length ? att.images : undefined, files: msg.files });
      const reply = await agent.run(msg.text + filesBlock(att.files), att.images);
      job.inboxCursor++;
      job.result = reply.replace(/\s+/g, ' ').slice(0, 300);
      this.jobs.save(job);
    }
  }

  /** Operations started from the browser: create an application, a runtime action, or the application's settings. No model. */
  private async runOperation(run: Run): Promise<void> {
    const { job } = run;
    const p = (job.params ?? {}) as Record<string, any>;
    job.inboxCursor = this.jobs.inbox(job.id).length;
    run.host.upsert({ kind: 'user', id: 'u_0', text: job.title });
    if (p.op === 'provision') {
      const app = provisionApp(this.cfg, this.catalog, { ...p.input, owner: job.owner });
      this.audit.record(job.owner, 'catalog.provisioned', { target: app.id, correlationId: job.id, detail: { sourcePath: app.sourcePath, publishedPath: app.publishedPath } });
      job.appId = app.id;
      job.result = `Created draft entry ${app.id}.`;
      run.say(`**Created ${app.name}** as a draft catalog entry \`${app.id}\`.\n\n- Source folder: \`${app.sourcePath}\`\n- Published folder: \`${app.publishedPath}\`\n\nNext: an administrator approves the entry on its [catalog page](#/catalog/${app.id}); then raise a change request on it describing what to build.`);
      return;
    }
    const app = job.appId ? this.catalog.get(job.appId) : undefined;
    if (!app) throw new Error('This operation has no application, or it is no longer in the catalog.');
    if (p.op === 'runtime') {
      try {
        const { text } = await runtimeAction(
          {
            cfg: this.cfg, store: this.store, catalog: this.catalog, audit: this.audit, actor: job.owner, jobId: job.id, signal: run.signal,
            progress: (t) => run.host.progress(t),
            approve: async (preview, reason, danger) => {
              const d = await run.ask('runtime', { title: `${String(p.action).replace(/^./, (c) => c.toUpperCase())} ${app.name}`, output: preview, reason, danger });
              if (d.decision === 'reject') throw new RejectedError(`Rejected by ${d.by || 'the approver'}${d.feedback ? `: ${d.feedback}` : ''}.`);
            },
          },
          app.id,
          p.action,
          p.input ?? {},
        );
        job.result = text.split('\n')[0].slice(0, 300);
        run.say(text);
      } catch (e) {
        if (!(e instanceof RejectedError)) throw e;
        job.result = e.feedback ?? 'Rejected.';
        run.say(`**Not done.** ${job.result}`);
      }
      return;
    }
    if (p.op === 'settings') {
      if (!isSafeId(p.token)) throw new Error('Bad settings reference.');
      const file = this.store.p('inbox-secrets', `${p.token}.json`);
      try {
        const body = readJson<{ set?: Record<string, string>; remove?: string[] } | null>(file, null);
        if (!body) throw new Error('The submitted settings are gone (already applied, or the worker restarted). Submit them again.');
        const keys = writeAppSettings(this.cfg, app, body.set ?? {}, body.remove ?? []);
        this.audit.record(job.owner, 'app.settings', { target: app.id, correlationId: job.id, detail: { set: Object.keys(body.set ?? {}), removed: body.remove ?? [] } });
        const st = runtimeState(this.store, app.id);
        writeJsonAtomic(this.store.p('runtime', `${app.id}.json`), { ...(st ?? { at: now(), by: job.owner, action: 'status' }), settingsKeys: keys });
        job.result = `Saved ${Object.keys(body.set ?? {}).length} setting(s) for ${app.name}.`;
        run.say(`**Saved the settings of ${app.name}** in \`${app.publishedPath}\\.env\`. Values are not shown or logged. Settings there now: ${keys.map((k) => `\`${k}\``).join(', ') || 'none'}.${app.runtime?.kind === 'service' ? ' A running service reads them when it starts: stop and start it to apply them.' : ''}`);
      } finally {
        fs.rmSync(file, { force: true });
      }
      return;
    }
    throw new Error(`Unknown operation "${p.op}".`);
  }

  /** Inventory jobs use no model: the fixed read-only scan, then stored, bounded results. */
  private async runInventory(run: Run): Promise<void> {
    const { job } = run;
    job.inboxCursor = this.jobs.inbox(job.id).length;
    run.host.upsert({ kind: 'user', id: 'u_0', text: 'Inventory this server.' });
    const { raw, sample } = await collect(this.cfg, (text) => run.host.progress(text), run.signal);
    run.host.progress('Matching what was found against the application catalog…');
    const inv = analyse(raw, this.cfg, this.catalog.all(), sample);
    saveInventory(this.store, inv);
    this.jobs.writeFile(job.id, 'inventory.json', JSON.stringify(inv, null, 1));
    this.audit.record(job.owner, 'inventory.scan', { correlationId: job.id, detail: { inventory: inv.id, sites: inv.sites.length, tasks: inv.tasks.length, excluded: inv.excluded.length, sample } });
    const s = summarise(inv);
    job.result = s.split('\n')[0].replace('SUMMARY: ', '');
    run.say(`${inv.sample ? '**Sample data — not a scan of this machine.** ' : ''}${job.result}\n\nNothing on the server was changed. Open **Inventory** to review each item and add the ones you want managed to the catalog.\n\n\`\`\`\n${s.split('\n').slice(1).join('\n')}\n\`\`\``);
  }
}
