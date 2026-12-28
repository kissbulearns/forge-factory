import * as fs from 'node:fs';
import type { Tool, ToolContext } from '../core/tools';
import { truncateMiddle } from '../core/tools';
import type { Audit } from './audit';
import { Catalog, describeApp } from './catalog';
import type { FactoryConfig } from './config';
import { deployments, healthCheck, listSnapshots } from './deploy';
import { analyse, collect, latestInventory, saveInventory, summarise, withCatalog } from './inventory';
import type { Job, JobStore } from './jobs';
import { pgDescribe, pgRun, pgSelect, statement } from './postgres';
import { provisionApp, RUNTIME_ACTIONS, RuntimeAction, runtimeAction, runtimeState } from './runtime';
import { sfDescribe, sfQuery } from './salesforce';
import type { Skills } from './skills';
import type { Store } from './store';

/** What the worker hands to every factory tool through ctx.ext. */
export interface FactoryExt {
  cfg: FactoryConfig;
  store: Store;
  catalog: Catalog;
  skills: Skills;
  jobs: JobStore;
  job: Job;
  audit: Audit;
  /** Whether the job's owner may see this application. */
  canSee(appId: string): boolean;
}

const ext = (ctx: ToolContext): FactoryExt => ctx.ext as FactoryExt;
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });

const catalogList: Tool = {
  name: 'catalog_list',
  kind: 'read',
  description: 'List the applications in the catalog: ID, name, type, environment, whether an administrator has approved the entry, and its source and published folders. This is the authority on what the factory manages.',
  parameters: obj({}),
  title: () => ({ title: 'Read application catalog' }),
  async run(_a, ctx) {
    const x = ext(ctx);
    const apps = x.catalog.all().filter((a) => x.canSee(a.id));
    if (!apps.length) return { result: 'The catalog is empty. Nothing is managed yet. Run an inventory and approve entries on the Catalog page.', display: 'empty' };
    return { result: apps.map(describeApp).join('\n\n'), display: `${apps.length} application${apps.length === 1 ? '' : 's'}` };
  },
};

const catalogGet: Tool = {
  name: 'catalog_get',
  kind: 'read',
  description: 'Read one catalog entry in full, with the application profile recorded by an earlier analysis if there is one.',
  parameters: obj({ app_id: { type: 'string' } }, ['app_id']),
  title: (a) => ({ title: `Read catalog entry ${a.app_id ?? ''}` }),
  async run(a, ctx) {
    const x = ext(ctx);
    const app = x.catalog.get(String(a.app_id));
    if (!app || !x.canSee(app.id)) throw new Error(`No application "${a.app_id}" in the catalog. Use catalog_list for the IDs.`);
    const profile = x.catalog.profile(app.id);
    return {
      result: `${describeApp(app)}\n\nFull entry:\n${JSON.stringify({ ...app, suggested: undefined }, null, 1)}${profile ? `\n\n# Application profile (recorded by an earlier analysis; verify what you rely on)\n${truncateMiddle(profile, 30_000)}` : '\n\nNo application profile yet.'}`,
      display: app.name,
    };
  },
};

const appStatus: Tool = {
  name: 'app_status',
  kind: 'read',
  description: 'Current status of a catalogued application: whether its folders exist, a live health check if one is configured, recent deployments, and available backup snapshots. Reads only.',
  parameters: obj({ app_id: { type: 'string' } }, ['app_id']),
  title: (a) => ({ title: `Check status of ${a.app_id ?? ''}` }),
  async run(a, ctx) {
    const x = ext(ctx);
    const app = x.catalog.get(String(a.app_id));
    if (!app || !x.canSee(app.id)) throw new Error(`No application "${a.app_id}" in the catalog.`);
    return { result: JSON.stringify(await statusOf(x.store, app, latestInventory(x.store)), null, 1), display: app.name };
  },
};

export async function statusOf(store: Store, app: NonNullable<ReturnType<Catalog['get']>>, inv: ReturnType<typeof latestInventory>) {
  const site = inv?.sites.find((s) => s.catalogId === app.id || (app.iis?.site === s.site && (app.iis.application ?? '/') === s.application));
  const tasks = inv?.tasks.filter((t) => t.catalogId === app.id || app.tasks?.some((x) => x.name.toLowerCase() === t.name.toLowerCase())) ?? [];
  return {
    app: app.id,
    environment: app.environment,
    catalogStatus: app.status,
    sourceFolder: app.sourcePath ? { path: app.sourcePath, exists: fs.existsSync(app.sourcePath) } : 'unmapped',
    publishedFolder: app.publishedPath ? { path: app.publishedPath, exists: fs.existsSync(app.publishedPath) } : 'unmapped',
    health: await healthCheck(app),
    iis: site ? { site: site.site, application: site.application, state: site.state, appPool: site.appPool, appPoolState: site.appPoolState, appPoolSharedWith: site.appPoolSharedWith, asOf: inv!.collectedAt } : app.iis?.site ? 'In the catalog, but not seen in the last inventory.' : undefined,
    scheduledTasks: tasks.map((t) => ({ name: t.name, state: t.state, lastRunTime: t.lastRunTime, lastResult: t.lastResult, nextRunTime: t.nextRunTime, asOf: inv!.collectedAt })),
    inventoryIsSample: inv?.sample || undefined,
    runtime: app.runtime ? { ...app.runtime, lastKnown: runtimeState(store, app.id) } : undefined,
    lastDeployments: deployments(store, app.id).slice(0, 5).map((d) => ({ at: d.at, action: d.action, by: d.by, outcome: d.outcome, job: d.jobId, snapshot: d.snapshotId, filesAdded: d.added.length, filesChanged: d.changed.length })),
    backups: listSnapshots(store, app).slice(0, 10).map((s) => ({ id: s.id, createdAt: s.createdAt, files: s.files.length, sourceFiles: s.source?.files.length, verified: s.verified, job: s.jobId })),
  };
}

const getInventory: Tool = {
  name: 'get_inventory',
  kind: 'read',
  description: 'The server inventory: IIS sites, applications, bindings, folders and app pools, and non-system scheduled tasks, each marked with its catalog entry or UNMAPPED. Returns the last stored scan; set refresh to true to scan now. The scan is read-only.',
  parameters: obj({ refresh: { type: 'boolean', description: 'Scan the server now instead of using the stored result.' } }),
  title: (a) => ({ title: a.refresh ? 'Scan server inventory' : 'Read server inventory' }),
  async run(a, ctx) {
    const x = ext(ctx);
    const stored = a.refresh ? undefined : latestInventory(x.store);
    let inv = stored && withCatalog(stored, x.catalog.all());
    if (!inv) {
      const { raw, sample } = await collect(x.cfg, (text) => ctx.update({ progress: text }), ctx.signal);
      inv = analyse(raw, x.cfg, x.catalog.all(), sample);
      saveInventory(x.store, inv);
      x.audit.record(x.job.owner, 'inventory.scan', { correlationId: x.job.id, detail: { inventory: inv.id, sites: inv.sites.length, tasks: inv.tasks.length, sample } });
    }
    return { result: summarise(inv), display: summarise(inv).split('\n')[0].replace('SUMMARY: ', '') };
  },
};

const useSkill: Tool = {
  name: 'use_skill',
  kind: 'read',
  description: 'Load a skill from the library: its documented schema, procedures and proven queries. Pass file to read one of the skill\'s attached files.',
  parameters: obj({ id: { type: 'string', description: 'Skill ID from the skills index.' }, file: { type: 'string', description: 'Attached file to read, for example queries.soql.' } }, ['id']),
  title: (a) => ({ title: `Use skill ${a.id ?? ''}`, detail: a.file }),
  async run(a, ctx) {
    const x = ext(ctx);
    const skill = x.skills.get(String(a.id));
    if (!skill) throw new Error(`No skill "${a.id}". Available: ${x.skills.list().map((s) => s.slug).join(', ') || 'none'}.`);
    if (a.file) {
      const text = x.skills.readFile(skill.slug, String(a.file));
      if (text === undefined) throw new Error(`Skill ${skill.slug} has no file "${a.file}". Files: ${skill.files.join(', ') || 'none'}.`);
      return { result: truncateMiddle(text, 60_000), display: `${skill.slug}/${a.file}` };
    }
    return {
      result: `# Skill: ${skill.name} [${skill.status}]\n${skill.description}\nLast updated ${skill.updatedAt || 'unknown'} by ${skill.updatedBy || 'unknown'}.${skill.files.length ? `\nAttached files (read with use_skill and file): ${skill.files.join(', ')}` : ''}\n\n${truncateMiddle(skill.body, 60_000)}`,
      display: `${skill.name} · ${skill.status}`,
    };
  },
};

const saveSkill: Tool = {
  name: 'save_skill',
  kind: 'meta',
  description: 'Create or update a skill in the library so later jobs can reuse what this one established: a schema with exact object and field names, queries that ran successfully, a procedure, pitfalls. Send the complete body each time (it replaces the old one). Set verified true only if every name and query in it was confirmed against the live system in this job, and say in the body how and when. Never include credentials, tokens or personal data. Needs operator approval.',
  parameters: obj(
    {
      id: { type: 'string', description: 'Existing skill ID to update, or a short new ID such as case-management.' },
      name: { type: 'string' },
      description: { type: 'string', description: 'One or two sentences on what the skill covers and when to use it. This is what a later job sees in the index.' },
      tags: { type: 'array', items: { type: 'string' } },
      body: { type: 'string', description: 'Markdown.' },
      files: { type: 'array', description: 'Attached files, for example queries.soql or schema.md.', items: obj({ name: { type: 'string' }, content: { type: 'string' } }, ['name', 'content']) },
      verified: { type: 'boolean' },
    },
    ['id', 'name', 'description', 'body'],
  ),
  title: (a) => ({ title: `Save skill ${a.id ?? ''}`, detail: a.name }),
  async run(a, ctx) {
    const x = ext(ctx);
    const files: Record<string, string> = {};
    for (const f of Array.isArray(a.files) ? a.files : []) files[String(f.name)] = String(f.content ?? '');
    const preview = `${a.description}\n\n${String(a.body ?? '')}${Object.keys(files).length ? `\n\nFiles: ${Object.keys(files).join(', ')}` : ''}`;
    ctx.update({ diff: preview.split('\n').slice(0, 300).map((l) => `+${l}`).join('\n') });
    await ctx.approve({ kind: 'skill', reason: 'Adds reusable knowledge that every later job will see.' });
    const skill = x.skills.save(String(a.id), { name: String(a.name), description: String(a.description), body: String(a.body), tags: Array.isArray(a.tags) ? a.tags.map(String) : [], status: a.verified ? 'verified' : 'template', files }, `${x.job.owner} via ${x.job.id}`);
    x.audit.record(x.job.owner, 'skill.save', { target: skill.slug, correlationId: x.job.id, detail: { status: skill.status, files: skill.files } });
    return { result: `Saved skill ${skill.slug} [${skill.status}].`, display: `${skill.slug} · ${skill.status}` };
  },
};

const saveProfile: Tool = {
  name: 'save_app_profile',
  kind: 'meta',
  description: 'Record what you learned about a catalogued application\'s codebase so later jobs start from it: purpose, stack and versions, entry points, layout, configuration (names only, never values), how it is built, tested and run, external systems it talks to, deployment shape, and risks. Send the complete profile; it replaces the previous one. You may also suggest catalog values (type, build and test commands, artifact folder, health-check URL); suggestions are shown to the operator and take effect only if they accept them.',
  parameters: obj(
    {
      app_id: { type: 'string' },
      profile: { type: 'string', description: 'Markdown. Cite file paths for what you state.' },
      suggested: obj({
        type: { type: 'string', enum: ['python-iis', 'python-batch', 'dotnet-iis', 'salesforce', 'other'] },
        buildCommands: { type: 'array', items: { type: 'string' } },
        testCommands: { type: 'array', items: { type: 'string' } },
        artifactDir: { type: 'string' },
        healthCheckUrl: { type: 'string' },
        notes: { type: 'string' },
      }),
    },
    ['app_id', 'profile'],
  ),
  title: (a) => ({ title: `Save application profile for ${a.app_id ?? ''}` }),
  async run(a, ctx) {
    const x = ext(ctx);
    const app = x.catalog.get(String(a.app_id));
    if (!app || !x.canSee(app.id)) throw new Error(`No application "${a.app_id}" in the catalog.`);
    const text = String(a.profile ?? '').trim();
    if (text.length < 200) throw new Error('The profile is too short to be useful. Record what you actually found, with file paths.');
    if (text.length > 120_000) throw new Error('The profile is too long. Keep it to what a later job needs.');
    x.catalog.saveProfile(app.id, `<!-- Recorded by ${x.job.id} on ${new Date().toISOString()} -->\n${text}\n`);
    if (a.suggested && typeof a.suggested === 'object') x.catalog.setSuggested(app.id, { ...a.suggested, fromJob: x.job.id });
    x.audit.record(x.job.owner, 'catalog.profile', { target: app.id, correlationId: x.job.id });
    return { result: `Profile saved for ${app.id}.${a.suggested ? ' The suggested catalog values are waiting for the operator on the Catalog page.' : ''}`, display: `${text.length} characters` };
  },
};

function evidence(ctx: ToolContext, kind: string, record: unknown): string {
  const x = ext(ctx);
  const name = `evidence-${kind}-${Date.now().toString(36)}.json`;
  x.jobs.writeFile(x.job.id, name, JSON.stringify(record, null, 1));
  return name;
}

const sfDescribeTool: Tool = {
  name: 'sf_describe',
  kind: 'read',
  description: 'Describe a Salesforce object in a registered org: fields with type, references and picklist values, child relationships and record types. Read-only.',
  parameters: obj({ org: { type: 'string', description: 'Registered org alias.' }, sobject: { type: 'string', description: 'Object API name.' }, purpose: { type: 'string', description: 'Why you need it, for the audit record.' } }, ['org', 'sobject', 'purpose']),
  title: (a) => ({ title: `Describe ${a.sobject ?? ''}`, detail: `org ${a.org ?? ''}` }),
  async run(a, ctx) {
    const x = ext(ctx);
    const r = await sfDescribe(x.cfg, a, ctx.signal);
    const file = evidence(ctx, 'describe', { purpose: a.purpose, ...r });
    x.audit.record(x.job.owner, 'salesforce.describe', { target: `${a.org}:${a.sobject}`, correlationId: x.job.id, detail: { purpose: String(a.purpose ?? ''), evidence: file } });
    return { result: truncateMiddle(JSON.stringify(r), 80_000), display: `${(r.fields as unknown[]).length} fields · evidence ${file}` };
  },
};

const sfQueryTool: Tool = {
  name: 'sf_query',
  kind: 'read',
  description: 'Run one read-only SOQL SELECT against a registered org. A LIMIT is added if you leave it out, and a LIMIT above the row cap is refused. Set tooling true for metadata objects such as CustomField, ValidationRule or ApexClass.',
  parameters: obj({ org: { type: 'string' }, soql: { type: 'string' }, tooling: { type: 'boolean' }, purpose: { type: 'string', description: 'Why you need it, for the audit record.' } }, ['org', 'soql', 'purpose']),
  title: (a) => ({ title: 'Query Salesforce', detail: `${a.org ?? ''}: ${String(a.soql ?? '').slice(0, 200)}` }),
  async run(a, ctx) {
    const x = ext(ctx);
    const r = await sfQuery(x.cfg, a, ctx.signal);
    const fields = /^select\s+([\s\S]+?)\s+from\s/i.exec(r.soql)?.[1].slice(0, 800) ?? '';
    const file = evidence(ctx, 'query', { purpose: a.purpose, ...r });
    x.audit.record(x.job.owner, 'salesforce.query', { target: String(a.org), correlationId: x.job.id, detail: { purpose: String(a.purpose ?? ''), fields, rows: r.records.length, totalSize: r.totalSize, evidence: file } });
    return {
      result: `${r.records.length} row(s) returned of ${r.totalSize} matching. Query run: ${r.soql}\n${truncateMiddle(JSON.stringify(r.records), 80_000)}`,
      display: `${r.records.length} rows · evidence ${file}`,
    };
  },
};

const PURPOSE = { type: 'string', description: 'Why you need it, for the audit record.' };

const pgDescribeTool: Tool = {
  name: 'pg_describe',
  kind: 'read',
  description: 'List the tables of a registered PostgreSQL connection, or, with table, the columns, keys and foreign keys of one table. Read-only. Only for connections that allow ad-hoc reads.',
  parameters: obj({ connection: { type: 'string', description: 'Registered connection name.' }, schema: { type: 'string' }, table: { type: 'string' }, purpose: PURPOSE }, ['connection', 'purpose']),
  title: (a) => ({ title: a.table ? `Describe table ${a.table}` : 'List database tables', detail: `connection ${a.connection ?? ''}` }),
  async run(a, ctx) {
    const x = ext(ctx);
    const r = await pgDescribe(x.cfg, a, ctx.signal);
    x.audit.record(x.job.owner, 'postgres.describe', { target: `${a.connection}:${a.table ?? '*'}`, correlationId: x.job.id, detail: { purpose: String(a.purpose ?? '') } });
    return { result: truncateMiddle(JSON.stringify(r), 60_000), display: a.table ? `${(r.columns as unknown[]).length} columns` : `${(r.tables as unknown[]).length} tables` };
  },
};

const pgQueryTool: Tool = {
  name: 'pg_query',
  kind: 'read',
  description: 'Run one SELECT against a registered PostgreSQL connection that allows ad-hoc reads. It runs in a read-only transaction with a row cap and a time limit; values in columns that look like credentials come back redacted. Name the columns you need and filter narrowly.',
  parameters: obj({ connection: { type: 'string' }, sql: { type: 'string', description: 'A single SELECT or WITH ... SELECT. No comments, no second statement.' }, purpose: PURPOSE }, ['connection', 'sql', 'purpose']),
  title: (a) => ({ title: 'Query PostgreSQL', detail: `${a.connection ?? ''}: ${String(a.sql ?? '').slice(0, 200)}` }),
  async run(a, ctx) {
    const x = ext(ctx);
    const r = await pgSelect(x.cfg, a, ctx.signal);
    const file = evidence(ctx, 'pg-query', { purpose: a.purpose, ...r });
    x.audit.record(x.job.owner, 'postgres.query', { target: r.connection, correlationId: x.job.id, detail: { purpose: String(a.purpose ?? ''), sql: r.sql.slice(0, 1000), rows: r.rowCount, truncated: r.truncated, evidence: file } });
    return { result: `${r.rowCount} row(s)${r.truncated ? ' (more exist; the row cap was reached — narrow the query)' : ''}.\n${truncateMiddle(JSON.stringify(r.rows), 80_000)}`, display: `${r.rowCount} rows · evidence ${file}` };
  },
};

const pgRunTool: Tool = {
  name: 'pg_run',
  kind: 'read',
  description: 'Run a named read statement that an administrator registered for a PostgreSQL connection. The names, what each returns and its parameters are listed in your context.',
  parameters: obj({ statement: { type: 'string' }, params: { type: 'array', description: 'Values for $1, $2 ... in order.', items: { type: ['string', 'number', 'boolean', 'null'] } }, purpose: PURPOSE }, ['statement', 'purpose']),
  title: (a) => ({ title: `Run statement ${a.statement ?? ''}`, detail: Array.isArray(a.params) && a.params.length ? `params: ${JSON.stringify(a.params).slice(0, 200)}` : undefined }),
  async run(a, ctx) {
    const x = ext(ctx);
    const r = await pgRun(x.cfg, a, 'model-read', ctx.signal);
    const file = evidence(ctx, 'pg-run', { purpose: a.purpose, params: a.params ?? [], ...r });
    x.audit.record(x.job.owner, 'postgres.run', { target: `${r.connection}:${r.statement}`, correlationId: x.job.id, detail: { purpose: String(a.purpose ?? ''), params: a.params ?? [], rows: r.rowCount, evidence: file } });
    return { result: `${r.rowCount} row(s)${r.truncated ? ' (row cap reached)' : ''}.\n${truncateMiddle(JSON.stringify(r.rows), 80_000)}`, display: `${r.rowCount} rows · evidence ${file}` };
  },
};

const pgWriteTool: Tool = {
  name: 'pg_write',
  kind: 'write',
  description: 'Run a named WRITE statement that an administrator registered for a PostgreSQL connection. An operator sees the statement and your parameters and must approve before it runs. It runs in one transaction and reports how many rows it changed. There is no other way to change data in a database.',
  parameters: obj({ statement: { type: 'string' }, params: { type: 'array', description: 'Values for $1, $2 ... in order.', items: { type: ['string', 'number', 'boolean', 'null'] } }, purpose: { type: 'string', description: 'What this change is for, shown to the approver and recorded.' } }, ['statement', 'purpose']),
  title: (a) => ({ title: `Change data: ${a.statement ?? ''}`, detail: String(a.purpose ?? '').slice(0, 200) }),
  async run(a, ctx) {
    const x = ext(ctx);
    const { name, s } = statement(x.cfg, a.statement);
    if (s.internal || x.cfg.postgres?.connections?.[s.connection]?.access === 'internal') throw new Error(`No named statement "${name}".`);
    if (!s.write) throw new Error(`"${name}" only reads. Use pg_run.`);
    const params = Array.isArray(a.params) ? a.params : [];
    ctx.update({ output: `Connection: ${s.connection}\nStatement: ${name}${s.description ? ` — ${s.description}` : ''}\n\n${s.sql}\n\nParameters:\n${params.map((p: unknown, i: number) => `  $${i + 1}${s.params?.[i] ? ` (${s.params[i]})` : ''} = ${JSON.stringify(p)}`).join('\n') || '  none'}` });
    await ctx.approve({ kind: 'command', danger: true, reason: `Changes data in the database "${s.connection}". ${String(a.purpose ?? '')}`.slice(0, 400) });
    const r = await pgRun(x.cfg, { statement: name, params }, 'model-write', ctx.signal);
    x.audit.record(x.job.owner, 'postgres.write', { target: `${r.connection}:${r.statement}`, correlationId: x.job.id, detail: { purpose: String(a.purpose ?? ''), params, rowsChanged: r.rowCount } });
    return { result: `Committed. ${r.rowCount} row(s) changed.${r.rows.length ? `\nReturned: ${truncateMiddle(JSON.stringify(r.rows), 20_000)}` : ''}`, display: `${r.rowCount} rows changed` };
  },
};

const createApplication: Tool = {
  name: 'create_application',
  kind: 'meta',
  description: 'Create a brand-new application in the factory: makes its empty source and published folders on the server and a DRAFT catalog entry allowing analyze, modify, publish, rollback, run and schedule. A developer approves the creation; an administrator must still approve the entry before code can be built into it. Then raise the code as a change request on the new entry. Use this when the operator asks for a new tool, not for an existing codebase.',
  parameters: obj({ name: { type: 'string', description: 'Human name; the ID and folder names are derived from it.' }, type: { type: 'string', enum: ['python-iis', 'python-batch', 'dotnet-iis', 'salesforce', 'other'] }, environment: { type: 'string', enum: ['development', 'test', 'production'] }, notes: { type: 'string', description: 'What the application is for.' } }, ['name', 'type']),
  title: (a) => ({ title: `Create application ${a.name ?? ''}` }),
  async run(a, ctx) {
    const x = ext(ctx);
    if (!x.cfg.newApps) throw new Error('New applications are not enabled: an administrator sets newApps in factory.config.json.');
    if (!x.canSee('*')) throw new Error('Creating applications is limited to operators with access to all applications.');
    ctx.update({ output: `Name: ${a.name}\nType: ${a.type}\nEnvironment: ${a.environment ?? 'development'}\nFolders: ${x.cfg.newApps.sourceRoot}\\<id> and ${x.cfg.newApps.publishedRoot}\\<id>\n\nThe entry is created as a draft. An administrator approves it before anything is built.` });
    await ctx.approve({ kind: 'provision', reason: 'Creates two empty folders on the server and a draft catalog entry.' });
    const app = provisionApp(x.cfg, x.catalog, { ...a, owner: x.job.owner });
    x.audit.record(x.job.owner, 'catalog.provisioned', { target: app.id, correlationId: x.job.id, detail: { sourcePath: app.sourcePath, publishedPath: app.publishedPath } });
    return { result: `Created draft entry "${app.id}" with source ${app.sourcePath} and published folder ${app.publishedPath}. Next: an administrator approves it on the Catalog page; then raise a change request on it describing the code to build.`, display: app.id };
  },
};

const appRuntime: Tool = {
  name: 'app_runtime',
  kind: 'meta',
  description: [
    'Run, serve or schedule a catalogued application on this server, or check how it is doing. Actions:',
    '- status: task state, last and next run, last result, whether a service answers. No approval.',
    '- configure: register its task. kind "batch" (runs and exits; schedule none/daily/weekly/minutes) or "service" (keeps running, e.g. a Flask app; gets a port from the configured range, and APP_HOST and APP_PORT in its .env). A service is started right away. Leave kind out to use the kind declared in the application\'s forge-app.json; its settings are written to .env at configure, start and run.',
    '- run (batch, once now, output returned), start / stop (service), enable / disable (the schedule), remove (unregister).',
    'Everything except status waits for a releaser to approve the exact task. The entry must be approved with "schedule" (configure, enable, disable, remove) or "run" (run, start, stop) allowed.',
    'The launcher must already be published: a .bat in the published folder (default run.bat) that calls the program by absolute path with %~dp0 (for example "%~dp0.venv\\Scripts\\python.exe" "%~dp0app.py"), so the factory can recognise its process. Applications read their settings, including APP_HOST and APP_PORT, from the .env file next to them, which an administrator fills in on the catalog page; you never see or write those values.',
  ].join('\n'),
  parameters: obj(
    {
      app_id: { type: 'string' },
      action: { type: 'string', enum: [...RUNTIME_ACTIONS] },
      kind: { type: 'string', enum: ['batch', 'service'] },
      entry: { type: 'string', description: 'Launcher relative to the published folder. Default run.bat.' },
      arguments: { type: 'string', description: 'Fixed arguments for the launcher. Letters, digits, spaces and _ - . = : , / \\ only.' },
      port: { type: 'integer', description: 'Service only. Leave out to take the next free port in the range.' },
      schedule: obj({ type: { type: 'string', enum: ['none', 'daily', 'weekly', 'minutes'] }, at: { type: 'string', description: 'HH:MM, 24-hour server time, for daily and weekly.' }, days: { type: 'array', items: { type: 'string' }, description: 'Weekdays for weekly.' }, every: { type: 'integer', description: 'Minutes, 5 to 1440, for minutes.' } }, ['type']),
    },
    ['app_id', 'action'],
  ),
  title: (a) => ({ title: `${String(a.action ?? 'status').replace(/^./, (c: string) => c.toUpperCase())} ${a.app_id ?? ''}`, detail: a.action === 'configure' ? `${a.kind ?? ''} ${a.schedule?.type && a.kind !== 'service' ? a.schedule.type : ''}`.trim() : undefined }),
  async run(a, ctx) {
    const x = ext(ctx);
    const id = String(a.app_id ?? '');
    if (!x.catalog.get(id) || !x.canSee(id)) throw new Error(`No application "${id}" in the catalog.`);
    const action = String(a.action ?? 'status') as RuntimeAction;
    const { text } = await runtimeAction(
      {
        cfg: x.cfg, store: x.store, catalog: x.catalog, audit: x.audit, actor: x.job.owner, jobId: x.job.id, signal: ctx.signal,
        progress: (p) => ctx.update({ progress: p }),
        approve: async (preview, reason, danger) => {
          ctx.update({ output: preview });
          await ctx.approve({ kind: 'runtime', reason, danger });
        },
      },
      id,
      action,
      a,
    );
    return { result: text, display: text.split('\n')[0].slice(0, 160) };
  },
};

export const FACTORY_TOOLS: Tool[] = [catalogList, catalogGet, appStatus, getInventory, useSkill, saveSkill, saveProfile, sfDescribeTool, sfQueryTool, pgDescribeTool, pgQueryTool, pgRunTool, pgWriteTool, createApplication, appRuntime];
