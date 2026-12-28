import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import * as path from 'node:path';
import { Audit, readAudit, verifyAudit } from './audit';
import { Catalog } from './catalog';
import { approvedFolders, approvedFoldersFile, folderProblem, isAllowedPath, isInside, type FactoryConfig } from './config';
import { listSnapshots } from './deploy';
import { statusOf } from './factoryTools';
import { latestInventory, withCatalog } from './inventory';
import { isActive, Job, JobKind, JobStore, Requirements, Tracker } from './jobs';
import { Skills } from './skills';
import { RUNTIME_ACTIONS } from './runtime';
import { isSafeId, readJson, Store, writeJsonAtomic } from './store';
import { BUILT_IN_GUARDRAILS, OperatorRules } from './userRules';
import { atLeast, canSeeApp, Role, ROLES, User, Users } from './users';
import { cleanFiles, cleanImages, type Attachments } from '../core/types';
import { redact } from './redact';

/** Images and file texts sent with a message. File text is redacted before it is stored or shown to the model. */
function attachmentsFrom(body: any): Attachments {
  return { images: cleanImages(body?.images), files: cleanFiles(body?.files).map((f) => ({ name: f.name, text: redact(f.text) })) };
}

/** Routes that carry attachments get a larger body limit; everything else keeps the small one. */
const ATTACHMENT_ROUTE = /^\/api\/jobs(\/[A-Za-z0-9_-]+\/messages)?$/;

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

interface Ctx {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  url: URL;
  params: string[];
  user: User;
  body: any;
  requestId: string;
}

type Handler = (c: Ctx) => unknown | Promise<unknown>;

const MIME: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.map': 'application/json', '.svg': 'image/svg+xml' };

export class ControlPlane {
  readonly jobs: JobStore;
  readonly catalog: Catalog;
  readonly skills: Skills;
  readonly rules: OperatorRules;
  readonly users: Users;
  readonly audit: Audit;
  private readonly requirements: Requirements;
  private readonly tracker: Tracker;
  private readonly routes: { method: string; re: RegExp; role: Role; handler: Handler }[] = [];
  private readonly hits = new Map<string, { n: number; reset: number }>();
  private readonly webDir = path.join(__dirname, 'web');
  readonly tls: boolean;

  constructor(
    readonly cfg: FactoryConfig,
    readonly store: Store,
  ) {
    this.jobs = new JobStore(store);
    this.catalog = new Catalog(store, cfg);
    this.skills = new Skills(store);
    this.rules = new OperatorRules(store);
    this.users = new Users(store, cfg.sessionMinutes);
    this.audit = new Audit(store, 'control-plane');
    this.requirements = new Requirements(store);
    this.tracker = new Tracker(store);
    this.tls = !!(cfg.tls?.pfx || (cfg.tls?.cert && cfg.tls?.key));
    this.defineRoutes();
  }

  listen(): http.Server {
    const handler = (req: http.IncomingMessage, res: http.ServerResponse) => void this.handle(req, res);
    let server: http.Server;
    if (this.tls) {
      const t = this.cfg.tls!;
      const options: https.ServerOptions = t.pfx
        ? { pfx: fs.readFileSync(t.pfx), passphrase: t.passphraseEnv ? process.env[t.passphraseEnv] : undefined }
        : { cert: fs.readFileSync(t.cert!), key: fs.readFileSync(t.key!) };
      server = https.createServer({ ...options, minVersion: 'TLSv1.2' }, handler);
    } else {
      server = http.createServer(handler);
    }
    server.listen(this.cfg.port, this.cfg.host);
    this.audit.record('control-plane', 'server.started', { detail: { host: this.cfg.host, port: this.cfg.port, tls: this.tls, demo: this.cfg.demo } });
    return server;
  }

  private route(method: string, pattern: string, role: Role, handler: Handler): void {
    this.routes.push({ method, re: new RegExp(`^${pattern.replace(/:\w+/g, '([^/]+)')}$`), role, handler });
  }

  private workerHealth() {
    const hb = readJson<{ identity: string; ts: string; running: string[]; queued: number } | undefined>(this.store.p('worker', 'heartbeat.json'), undefined);
    const age = hb ? Math.round((Date.now() - Date.parse(hb.ts)) / 1000) : undefined;
    return { alive: age !== undefined && age < 15, heartbeatAgeSeconds: age, running: hb?.running.length ?? 0, queueDepth: this.jobs.queued().length };
  }

  private canSeeJob(user: User, job: Job): boolean {
    return user.role === 'admin' || job.owner === user.name || (!!job.appId && atLeast(user.role, 'investigator') && canSeeApp(user, job.appId));
  }

  private job(c: Ctx): Job {
    const job = this.jobs.get(c.params[0]);
    if (!job || !this.canSeeJob(c.user, job)) throw new HttpError(404, 'No such job.');
    return job;
  }

  private app(c: Ctx, id = c.params[0]) {
    const app = isSafeId(id) ? this.catalog.get(id) : undefined;
    if (!app || !canSeeApp(c.user, app.id)) throw new HttpError(404, 'No such application.');
    return app;
  }

  private defineRoutes(): void {
    const { jobs, catalog, skills, rules, users, audit } = this;

    // ---- Jobs ----
    this.route('GET', '/api/jobs', 'viewer', (c) => jobs.list().filter((j) => this.canSeeJob(c.user, j)).slice(0, 300).map((j) => ({ ...j, lease: undefined })));

    this.route('POST', '/api/jobs', 'investigator', (c) => {
      const b = c.body ?? {};
      const kind = b.kind as JobKind;
      const text = typeof b.prompt === 'string' ? b.prompt.trim() : '';
      if (text.length > 40_000) throw new HttpError(400, 'The message is too long.');
      const key = typeof b.idempotencyKey === 'string' && b.idempotencyKey.length <= 100 ? b.idempotencyKey : undefined;
      const app = b.appId ? this.app(c, String(b.appId)) : undefined;
      let prompt = text;
      let mode: 'ask' | 'agent' = 'ask';
      let title = text.replace(/\s+/g, ' ').slice(0, 80);
      let params: Record<string, unknown> | undefined;
      if (kind === 'chat') {
        if (!text) throw new HttpError(400, 'Say what you need.');
        if (b.mode === 'agent' && !app && atLeast(c.user.role, 'developer')) mode = 'agent';
      } else if (kind === 'inventory') {
        if (!canSeeApp(c.user, undefined)) throw new HttpError(403, 'The server inventory is limited to operators with access to all applications.');
        prompt = 'Inventory this server.';
        title = 'Server inventory';
      } else if (kind === 'analyze') {
        if (!app) throw new HttpError(400, 'Choose the application to analyse.');
        if (!app.allowedActions.includes('analyze')) throw new HttpError(403, `The catalog entry of ${app.name} does not allow analysis.`);
        title = `Analyse ${app.name}`;
        prompt = `Analyse the codebase of application "${app.id}" (${app.name}) so that later jobs can support it. Work read-only. Establish, with file paths as evidence: what it is for; the stack and versions; the layout and entry points; how it is configured (names of settings only, never values); how it is built, tested and run; what it stores and which external systems it talks to; how it appears to be deployed on this server; and the risks or oddities a maintainer should know. Then call save_app_profile with the full profile, and suggest catalog values (type, build and test commands, artifact folder, health-check URL) only where the code supports them. Finish with a short summary of what you found and what you could not determine.${text ? `\n\nThe operator added: ${text}` : ''}`;
      } else if (kind === 'change') {
        if (!atLeast(c.user.role, 'developer')) throw new HttpError(403, 'A change request needs the developer role.');
        if (!app) throw new HttpError(400, 'Choose the application to change.');
        if (app.status !== 'managed') throw new HttpError(409, `${app.name} is a draft. An administrator approves the catalog entry before changes can be built.`);
        if (!app.allowedActions.includes('modify')) throw new HttpError(403, `The catalog entry of ${app.name} does not allow changes.`);
        if (!text) throw new HttpError(400, 'Describe the change.');
        mode = 'agent';
        title = typeof b.title === 'string' && b.title.trim() ? b.title.trim().slice(0, 100) : title;
        if (b.fastTrack === true) {
          if (!atLeast(c.user.role, 'releaser')) throw new HttpError(403, 'Fast track needs the releaser role, because no one approves the build before the publish.');
          if (app.environment !== 'development') throw new HttpError(403, `Fast track is for development applications only; ${app.name} is ${app.environment}.`);
          if (!app.allowedActions.includes('publish') || !app.publishedPath) throw new HttpError(409, `${app.name} has no publishing enabled, so a fast track has nothing to end in.`);
          params = { fastTrack: true };
          title = `${title} (fast track)`;
        }
      } else if (kind === 'rollback') {
        if (!atLeast(c.user.role, 'releaser')) throw new HttpError(403, 'A rollback needs the releaser role.');
        if (!app) throw new HttpError(400, 'Choose the application.');
        if (app.status !== 'managed' || !app.allowedActions.includes('rollback')) throw new HttpError(403, `The catalog entry of ${app.name} does not allow rollback.`);
        if (!isSafeId(b.snapshotId) || !listSnapshots(this.store, app).some((s) => s.id === b.snapshotId)) throw new HttpError(400, 'Unknown snapshot.');
        params = { snapshotId: b.snapshotId };
        prompt = `Roll back to ${b.snapshotId}.`;
        title = `Roll back ${app.name}`;
      } else {
        throw new HttpError(400, 'Unknown job kind.');
      }
      const attachments = kind === 'chat' || kind === 'change' || kind === 'analyze' ? attachmentsFrom(c.body) : undefined;
      const job = jobs.create({ kind, title, owner: c.user.name, appId: app?.id, mode, prompt, params, idempotencyKey: key, attachments });
      audit.record(c.user.name, 'job.created', { correlationId: job.id, target: app?.id, detail: { kind, requestId: c.requestId, fastTrack: params?.fastTrack === true || undefined, images: attachments?.images.length || undefined, files: attachments?.files.map((f) => f.name) } });
      return job;
    });

    this.route('GET', '/api/jobs/:id', 'viewer', (c) => {
      const job = this.job(c);
      const events = jobs.events(job.id);
      return { job: { ...job, lease: undefined }, files: jobs.files(job.id), pendingApprovals: jobs.pendingApprovals(job.id), lastSeq: events.length ? events[events.length - 1].seq : 0 };
    });

    this.route('POST', '/api/jobs/:id/messages', 'investigator', (c) => {
      const job = this.job(c);
      if (job.owner !== c.user.name && c.user.role !== 'admin') throw new HttpError(403, 'Only the job owner can add to it.');
      const att = attachmentsFrom(c.body);
      const text = typeof c.body?.text === 'string' ? c.body.text.trim() : '';
      if ((!text && !att.images.length && !att.files.length) || text.length > 40_000) throw new HttpError(400, 'The message is empty or too long.');
      if (job.kind === 'inventory' || job.kind === 'rollback' || job.kind === 'operation') throw new HttpError(409, 'This kind of job takes no follow-up. Start a new one.');
      if (job.kind === 'change' && isActive(job.state)) throw new HttpError(409, 'The change is still running. Answer its approval card, or wait for it to stop.');
      jobs.addMessage(job.id, c.user.name, text || 'See the attachment(s).', att);
      if (att.images.length || att.files.length) audit.record(c.user.name, 'job.attachments', { correlationId: job.id, detail: { images: att.images.length, files: att.files.map((f) => f.name) } });
      return { ok: true };
    });

    this.route('POST', '/api/jobs/:id/cancel', 'investigator', (c) => {
      const job = this.job(c);
      if (job.owner !== c.user.name && c.user.role !== 'admin') throw new HttpError(403, 'Only the job owner or an administrator can stop it.');
      if (!isActive(job.state)) throw new HttpError(409, 'The job is not running.');
      jobs.requestCancel(job.id, c.user.name);
      audit.record(c.user.name, 'job.cancel_requested', { correlationId: job.id });
      return { ok: true };
    });

    this.route('POST', '/api/jobs/:id/approvals/:aid', 'investigator', (c) => {
      const job = this.job(c);
      const approval = jobs.approval(job.id, c.params[1]);
      // The approval must belong to this job, still be pending, and not have expired.
      if (!approval || approval.jobId !== job.id) throw new HttpError(404, 'No such approval.');
      if (approval.status !== 'pending' || jobs.decision(job.id, approval.id)) throw new HttpError(409, 'This approval has already been answered.');
      if (Date.parse(approval.expiresAt) < Date.now()) throw new HttpError(409, 'This approval has expired.');
      if (!atLeast(c.user.role, approval.needsRole)) throw new HttpError(403, `Answering this needs the ${approval.needsRole} role.`);
      if (job.appId && !canSeeApp(c.user, job.appId)) throw new HttpError(403, 'You are not assigned to this application.');
      const decision = c.body?.decision;
      if (!['approve', 'always', 'reject'].includes(decision)) throw new HttpError(400, 'decision must be approve, always or reject.');
      const feedback = typeof c.body?.feedback === 'string' ? c.body.feedback.slice(0, 8000) : undefined;
      jobs.writeDecision(job.id, approval.id, { decision, feedback, by: c.user.name });
      audit.record(c.user.name, `approval.${decision}`, { target: approval.id, correlationId: job.id, detail: { kind: approval.kind, requestId: c.requestId } });
      return { ok: true };
    });

    this.route('GET', '/api/jobs/:id/files/:name', 'viewer', (c) => {
      const job = this.job(c);
      const text = jobs.readFile(job.id, c.params[1]);
      if (text === undefined) throw new HttpError(404, 'No such file.');
      return { name: c.params[1], text };
    });

    // ---- Catalog and inventory ----
    this.route('GET', '/api/catalog', 'viewer', (c) => catalog.all().filter((a) => canSeeApp(c.user, a.id)));
    this.route('GET', '/api/catalog/:id', 'viewer', async (c) => {
      const app = this.app(c);
      return { app, profile: catalog.profile(app.id), status: await statusOf(this.store, app, latestInventory(this.store)) };
    });
    this.route('POST', '/api/catalog', 'developer', (c) => {
      const app = catalog.create(c.body ?? {});
      audit.record(c.user.name, 'catalog.created', { target: app.id, detail: { sourcePath: app.sourcePath, publishedPath: app.publishedPath, discoveredFrom: app.discoveredFrom } });
      return app;
    });
    this.route('PUT', '/api/catalog/:id', 'developer', (c) => {
      const before = this.app(c);
      const app = catalog.update(before.id, c.body ?? {});
      audit.record(c.user.name, 'catalog.updated', { target: app.id, detail: { status: app.status, backToDraft: before.status === 'managed' && app.status === 'draft' } });
      return app;
    });
    this.route('POST', '/api/catalog/:id/approve', 'admin', (c) => {
      const app = catalog.approve(this.app(c).id, c.user.name);
      audit.record(c.user.name, 'catalog.approved', { target: app.id, detail: { environment: app.environment, allowedActions: app.allowedActions, sourcePath: app.sourcePath, publishedPath: app.publishedPath } });
      return app;
    });
    this.route('DELETE', '/api/catalog/:id', 'admin', (c) => {
      const app = this.app(c);
      catalog.remove(app.id);
      audit.record(c.user.name, 'catalog.removed', { target: app.id });
      return { ok: true };
    });
    // ---- Creating, running and configuring applications: done by the worker, as operation jobs ----
    const operation = (c: Ctx, title: string, appId: string | undefined, params: Record<string, unknown>) => {
      const key = typeof c.body?.idempotencyKey === 'string' && c.body.idempotencyKey.length <= 100 ? c.body.idempotencyKey : undefined;
      const job = jobs.create({ kind: 'operation', title, owner: c.user.name, appId, mode: 'ask', prompt: title, params, idempotencyKey: key });
      audit.record(c.user.name, 'job.created', { correlationId: job.id, target: appId, detail: { kind: 'operation', op: params.op, action: params.action, requestId: c.requestId } });
      return job;
    };
    this.route('POST', '/api/catalog/provision', 'developer', (c) => {
      if (!this.cfg.newApps) throw new HttpError(409, 'New applications are not enabled: an administrator sets newApps in factory.config.json.');
      if (!canSeeApp(c.user, undefined)) throw new HttpError(403, 'Creating applications is limited to operators with access to all applications.');
      const b = c.body ?? {};
      const name = typeof b.name === 'string' ? b.name.trim().slice(0, 80) : '';
      if (!name) throw new HttpError(400, 'The application needs a name.');
      return operation(c, `Create application ${name}`, undefined, { op: 'provision', input: { name, type: b.type, environment: b.environment, notes: typeof b.notes === 'string' ? b.notes.slice(0, 4000) : undefined } });
    });
    this.route('POST', '/api/catalog/:id/runtime', 'investigator', (c) => {
      const app = this.app(c);
      const b = c.body ?? {};
      if (!RUNTIME_ACTIONS.includes(b.action)) throw new HttpError(400, `action must be one of ${RUNTIME_ACTIONS.join(', ')}.`);
      if (b.action !== 'status' && !atLeast(c.user.role, 'developer')) throw new HttpError(403, 'Requesting this needs the developer role; a releaser approves it.');
      const input = { kind: b.kind, entry: b.entry, arguments: b.arguments, port: b.port, schedule: b.schedule };
      return operation(c, `${String(b.action).replace(/^./, (x) => x.toUpperCase())} ${app.name}`, app.id, { op: 'runtime', action: b.action, input });
    });
    this.route('POST', '/api/catalog/:id/settings', 'admin', (c) => {
      const app = this.app(c);
      if (!app.publishedPath) throw new HttpError(409, `${app.name} has no published folder.`);
      const set = c.body?.set && typeof c.body.set === 'object' && !Array.isArray(c.body.set) ? c.body.set : {};
      const remove = Array.isArray(c.body?.remove) ? c.body.remove.map(String) : [];
      if (!Object.keys(set).length && !remove.length) throw new HttpError(400, 'Nothing to change.');
      for (const k of [...Object.keys(set), ...remove]) if (!/^[A-Za-z_][A-Za-z0-9_]{0,80}$/.test(k)) throw new HttpError(400, `"${k}" is not a valid setting name.`);
      // The values reach the worker through a one-time file it deletes after writing them; they are never in the job, its events or the audit.
      const token = `s${crypto.randomBytes(16).toString('hex')}`;
      writeJsonAtomic(this.store.p('inbox-secrets', `${token}.json`), { set, remove });
      return operation(c, `Update settings of ${app.name}`, app.id, { op: 'settings', token, keys: Object.keys(set), remove });
    });
    // ---- Approved folders: allowedRoots additions made from the browser, inside cfg.folderLimit ----
    const folderList = () => approvedFolders(this.cfg).map((f) => ({ ...f, problem: folderProblem(this.cfg, f.path), usedBy: catalog.all().filter((a) => [a.sourcePath, a.publishedPath].some((p) => p && isInside(f.path, p))).map((a) => a.id) }));
    this.route('GET', '/api/folders', 'developer', () => ({ fixed: this.cfg.allowedRoots, limit: this.cfg.folderLimit ?? [], approved: folderList() }));
    this.route('POST', '/api/folders', 'releaser', (c) => {
      const b = c.body ?? {};
      const p = typeof b.path === 'string' ? path.resolve(b.path.trim()) : '';
      const problem = folderProblem(this.cfg, p);
      if (problem) throw new HttpError(400, problem);
      let isDir = false;
      try {
        isDir = fs.statSync(p).isDirectory();
      } catch {
        isDir = false;
      }
      if (!isDir) throw new HttpError(400, `${p} does not exist or is not a folder.`);
      if (isAllowedPath(this.cfg, p)) throw new HttpError(409, `${p} is already inside an allowed folder.`);
      const note = typeof b.note === 'string' ? b.note.trim().slice(0, 200) : undefined;
      const list = approvedFolders(this.cfg).filter((f) => !isInside(p, f.path));
      list.push({ path: p, by: c.user.name, at: new Date().toISOString(), note: note || undefined });
      writeJsonAtomic(approvedFoldersFile(this.cfg), list);
      audit.record(c.user.name, 'folder.approved', { target: p, detail: { note } });
      return folderList();
    });
    this.route('POST', '/api/folders/revoke', 'releaser', (c) => {
      const p = typeof c.body?.path === 'string' ? path.resolve(c.body.path) : '';
      const hit = folderList().find((f) => path.resolve(f.path).toLowerCase() === p.toLowerCase());
      if (!hit) throw new HttpError(404, 'That folder is not on the approved list.');
      if (hit.usedBy.length) throw new HttpError(409, `Catalog entries still use this folder: ${hit.usedBy.join(', ')}. Change or remove them first.`);
      writeJsonAtomic(approvedFoldersFile(this.cfg), approvedFolders(this.cfg).filter((f) => path.resolve(f.path).toLowerCase() !== p.toLowerCase()));
      audit.record(c.user.name, 'folder.revoked', { target: hit.path });
      return folderList();
    });

    this.route('GET', '/api/inventory/latest', 'investigator', (c) => {
      if (!canSeeApp(c.user, undefined)) throw new HttpError(403, 'The server inventory is limited to operators with access to all applications.');
      const inv = latestInventory(this.store);
      return inv ? withCatalog(inv, catalog.all()) : null;
    });

    // ---- Skills, rules, guardrails ----
    this.route('GET', '/api/skills', 'viewer', () => skills.list());
    this.route('GET', '/api/skills/:id', 'viewer', (c) => {
      const s = skills.get(c.params[0]);
      if (!s) throw new HttpError(404, 'No such skill.');
      return { ...s, fileContents: Object.fromEntries(s.files.map((f) => [f, skills.readFile(s.slug, f) ?? ''])) };
    });
    this.route('PUT', '/api/skills/:id', 'developer', (c) => {
      const s = skills.save(c.params[0], { ...c.body, files: c.body?.fileContents }, c.user.name);
      audit.record(c.user.name, 'skill.save', { target: s.slug, detail: { status: s.status } });
      return s;
    });
    this.route('DELETE', '/api/skills/:id', 'admin', (c) => {
      skills.remove(c.params[0]);
      audit.record(c.user.name, 'skill.removed', { target: c.params[0] });
      return { ok: true };
    });
    this.route('GET', '/api/rules', 'viewer', () => ({ operator: rules.list(), builtIn: BUILT_IN_GUARDRAILS }));
    this.route('PUT', '/api/rules/:id', 'admin', (c) => {
      const r = rules.save(c.params[0], c.body?.text);
      audit.record(c.user.name, 'rule.save', { target: r.name, detail: { always: r.always, apps: r.apps, globs: r.globs } });
      return r;
    });
    this.route('DELETE', '/api/rules/:id', 'admin', (c) => {
      rules.remove(c.params[0]);
      audit.record(c.user.name, 'rule.removed', { target: c.params[0] });
      return { ok: true };
    });

    // ---- Records ----
    this.route('GET', '/api/requirements', 'viewer', (c) => this.requirements.all().filter((r) => canSeeApp(c.user, r.appId) || r.createdBy === c.user.name).reverse());
    this.route('GET', '/api/audit', 'admin', () => ({ records: readAudit(this.store, 400), chains: verifyAudit(this.store), tracker: this.tracker.all().reverse().slice(0, 200) }));

    // ---- Users ----
    this.route('GET', '/api/users', 'admin', () => users.all().map((u) => ({ name: u.name, role: u.role, apps: u.apps, createdAt: u.createdAt })));
    this.route('POST', '/api/users', 'admin', (c) => {
      const b = c.body ?? {};
      const u = users.upsert(String(b.name ?? ''), b.password ? String(b.password) : undefined, b.role, Array.isArray(b.apps) ? b.apps.map(String) : ['*']);
      audit.record(c.user.name, 'user.saved', { target: u.name, detail: { role: u.role, apps: u.apps } });
      return { name: u.name, role: u.role, apps: u.apps };
    });
    this.route('DELETE', '/api/users/:id', 'admin', (c) => {
      if (c.params[0].toLowerCase() === c.user.name.toLowerCase()) throw new HttpError(409, 'You cannot remove your own account.');
      users.remove(c.params[0]);
      audit.record(c.user.name, 'user.removed', { target: c.params[0] });
      return { ok: true };
    });
  }

  // ---- Request handling ----

  private cookie(req: http.IncomingMessage): string | undefined {
    return /(?:^|;\s*)ff_session=([^;]+)/.exec(req.headers.cookie ?? '')?.[1];
  }

  private send(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
    const text = JSON.stringify(body ?? null);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
    res.end(text);
  }

  private limited(address: string): boolean {
    const t = Date.now();
    const h = this.hits.get(address);
    if (!h || h.reset < t) {
      this.hits.set(address, { n: 1, reset: t + 60_000 });
      if (this.hits.size > 5000) for (const [k, v] of this.hits) if (v.reset < t) this.hits.delete(k);
      return false;
    }
    return ++h.n > 600;
  }

  private async readBody(req: http.IncomingMessage, limit: number): Promise<any> {
    if (req.method === 'GET' || req.method === 'DELETE') return undefined;
    if (!/^application\/json/i.test(req.headers['content-type'] ?? '')) throw new HttpError(415, 'Send JSON.');
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > limit) throw new HttpError(413, limit > 2_000_000 ? 'The attachments are too large. Send fewer or smaller files.' : 'The request is too large.');
      chunks.push(chunk as Buffer);
    }
    try {
      return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    } catch {
      throw new HttpError(400, 'The request body is not valid JSON.');
    }
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const requestId = crypto.randomBytes(6).toString('hex');
    res.setHeader('X-Request-Id', requestId);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    if (this.tls) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    const address = req.socket.remoteAddress ?? '';
    try {
      const url = new URL(req.url ?? '/', 'http://local');
      const p = url.pathname;
      if (!p.startsWith('/api/')) return this.serveStatic(p, res);
      if (this.limited(address)) throw new HttpError(429, 'Too many requests. Slow down.');
      const method = req.method ?? 'GET';

      if (p === '/api/health' && method === 'GET') {
        return this.send(res, 200, { ok: true, controlPlane: 'up', worker: this.workerHealth(), demo: this.cfg.demo, tls: this.tls });
      }
      const found = this.users.session(this.cookie(req));
      const flags = { demo: this.cfg.demo, insecureHttp: !this.tls, needsSetup: this.users.needsSetup() };
      if (p === '/api/session' && method === 'GET') {
        return this.send(res, 200, found ? { user: { name: found.user.name, role: found.user.role, apps: found.user.apps }, csrf: found.session.csrf, flags, salesforceOrgs: this.cfg.salesforce.orgs, allowedRoots: atLeast(found.user.role, 'developer') ? [...this.cfg.allowedRoots, ...approvedFolders(this.cfg).filter((f) => !folderProblem(this.cfg, f.path)).map((f) => f.path)] : undefined, folderLimit: atLeast(found.user.role, 'developer') ? this.cfg.folderLimit ?? [] : undefined, roles: ROLES, newApps: !!this.cfg.newApps, portRange: this.cfg.runtime.portRange ?? null } : { user: null, flags });
      }
      // A state-changing request must come from our own page: same origin, and (once signed in) the session's CSRF token.
      if (method !== 'GET') {
        const origin = req.headers.origin;
        if (origin && new URL(origin).host !== req.headers.host) throw new HttpError(403, 'Cross-site request refused.');
      }
      const body = await this.readBody(req, found && method === 'POST' && ATTACHMENT_ROUTE.test(p) ? 16_000_000 : 2_000_000);
      const cookieFlags = `HttpOnly; SameSite=Strict; Path=/${this.tls ? '; Secure' : ''}`;

      if (p === '/api/setup' && method === 'POST') {
        if (!this.users.needsSetup()) throw new HttpError(409, 'Setup has already been done.');
        const given = Buffer.from(String(body?.token ?? ''));
        const want = Buffer.from(this.users.setupToken);
        if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) throw new HttpError(403, 'The setup token is not right. It is printed in the console of the factory process.');
        const u = this.users.upsert(String(body?.name ?? ''), String(body?.password ?? ''), 'admin', ['*']);
        this.audit.record(u.name, 'setup.admin_created', { detail: { address } });
        return this.send(res, 200, { ok: true });
      }
      if (p === '/api/login' && method === 'POST') {
        const r = this.users.login(String(body?.name ?? ''), String(body?.password ?? ''), address);
        if (!r.session) {
          this.audit.record(String(body?.name ?? '').slice(0, 40) || 'unknown', 'login.failed', { detail: { address } });
          return this.send(res, r.retryAfter ? 429 : 401, { error: r.error }, r.retryAfter ? { 'Retry-After': String(r.retryAfter) } : {});
        }
        this.audit.record(r.session.user, 'login.succeeded', { detail: { address } });
        return this.send(res, 200, { ok: true }, { 'Set-Cookie': `ff_session=${r.session.id}; Max-Age=${this.cfg.sessionMinutes * 60}; ${cookieFlags}` });
      }
      if (!found) throw new HttpError(401, 'Sign in first.');
      if (method !== 'GET') {
        const token = Buffer.from(String(req.headers['x-forge-csrf'] ?? ''));
        const want = Buffer.from(found.session.csrf);
        if (token.length !== want.length || !crypto.timingSafeEqual(token, want)) throw new HttpError(403, 'Missing or wrong CSRF token. Reload the page.');
      }
      if (p === '/api/logout' && method === 'POST') {
        this.users.logout(found.session.id);
        return this.send(res, 200, { ok: true }, { 'Set-Cookie': `ff_session=; Max-Age=0; ${cookieFlags}` });
      }
      const events = /^\/api\/jobs\/([^/]+)\/events$/.exec(p);
      if (events && method === 'GET') {
        const job = this.jobs.get(events[1]);
        if (!job || !this.canSeeJob(found.user, job)) throw new HttpError(404, 'No such job.');
        return this.stream(req, res, job.id, Math.max(Number(url.searchParams.get('after')) || 0, Number(req.headers['last-event-id']) || 0));
      }
      for (const r of this.routes) {
        if (r.method !== method) continue;
        const m = r.re.exec(p);
        if (!m) continue;
        if (!atLeast(found.user.role, r.role)) throw new HttpError(403, `This needs the ${r.role} role.`);
        const params = m.slice(1).map(decodeURIComponent);
        if (!params.every(isSafeId)) throw new HttpError(400, 'Bad identifier.');
        const out = await r.handler({ req, res, url, params, user: found.user, body, requestId });
        return this.send(res, 200, out);
      }
      throw new HttpError(404, 'Not found.');
    } catch (e) {
      if (res.headersSent) return void res.end();
      // Validation in the stores throws plain Errors meant for the operator; anything with a system code is ours.
      const status = e instanceof HttpError ? e.status : e instanceof Error && e.constructor === Error && !('code' in e) ? 400 : 500;
      if (status === 500) console.error(`[${requestId}]`, e);
      this.send(res, status, { error: status === 500 ? `Internal error. Quote request ${requestId} to an administrator.` : (e as Error).message, requestId });
    }
  }

  /** Server-sent events: replays the job's stored events after a sequence number, then follows the file. */
  private stream(req: http.IncomingMessage, res: http.ServerResponse, jobId: string, after: number): void {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write('retry: 2000\n\n');
    const file = this.jobs.eventsFile(jobId);
    let offset = 0;
    let carry = '';
    let lastBeat = Date.now();
    const pump = () => {
      let size = 0;
      try {
        size = fs.statSync(file).size;
      } catch {
        size = 0;
      }
      if (size > offset) {
        const fd = fs.openSync(file, 'r');
        const buf = Buffer.alloc(size - offset);
        fs.readSync(fd, buf, 0, buf.length, offset);
        fs.closeSync(fd);
        offset = size;
        const lines = (carry + buf.toString('utf8')).split('\n');
        carry = lines.pop() ?? '';
        let out = '';
        for (const line of lines) {
          const seq = Number(/^\{"seq":(\d+)/.exec(line)?.[1] ?? 0);
          if (!seq || seq <= after) continue;
          out += `id: ${seq}\ndata: ${line}\n\n`;
        }
        if (out) res.write(out);
        lastBeat = Date.now();
      } else if (Date.now() - lastBeat > 15_000) {
        res.write(': keep-alive\n\n');
        lastBeat = Date.now();
      }
    };
    pump();
    const timer = setInterval(pump, 200);
    req.on('close', () => clearInterval(timer));
  }

  private serveStatic(p: string, res: http.ServerResponse): void {
    const name = p === '/' ? 'index.html' : p.slice(1);
    const file = /^[A-Za-z0-9._-]+$/.test(name) ? path.join(this.webDir, name) : '';
    if (!file || !fs.existsSync(file)) {
      // Unknown paths get the app shell, so a reload on any view works.
      if (path.extname(name)) {
        res.writeHead(404);
        return void res.end();
      }
      res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' });
      return void res.end(fs.readFileSync(path.join(this.webDir, 'index.html')));
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] ?? 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(fs.readFileSync(file));
  }
}
