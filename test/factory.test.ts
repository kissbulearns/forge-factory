import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { parseEnv } from '../src/core/env';
import { mergePath } from '../src/core/exec';
import { ALL_TOOLS, newSessionState, type ToolContext } from '../src/core/tools';
import { cleanFiles, defaultPolicy, filesBlock, type Policy } from '../src/core/types';
import { Audit, verifyAudit } from '../src/factory/audit';
import { Catalog, type AppEntry } from '../src/factory/catalog';
import { approvedFoldersFile, defaultConfig, folderProblem, isAllowedPath, type FactoryConfig } from '../src/factory/config';
import { applyToSource, buildPreview, changeExcludes, changeFiles, copyFiles, createSnapshot, deployments, listSnapshots, manifestOf, prepareWorkspace, publish, recordDeployment, restoreSnapshot } from '../src/factory/deploy';
import { analyse, summarise, withCatalog, type RawInventory } from '../src/factory/inventory';
import { APPROVAL_ROLE, JobStore } from '../src/factory/jobs';
import { checkSelect, pgDescribe, pgPrompt, pgRun, pgSelect, planFindings, protectedRules } from '../src/factory/postgres';
import { afterPublish, launcher, nextFreePort, provisionApp, readManifest, relaxRequirements, runtimeAction, runtimePrompt, runtimeState, settingsKeys, startAfterBoot, taskPreview, validateRuntime, validateSchedule, writeAppSettings } from '../src/factory/runtime';
import { redact, redactDeep } from '../src/factory/redact';
import { forgetSecrets as secretsReset } from '../src/factory/secrets';
import { checkOrg, checkSoql, connectionMode, forgetSessions, net, sfDescribe, sfQuery } from '../src/factory/salesforce';
import { Skills } from '../src/factory/skills';
import { Store } from '../src/factory/store';
import { atLeast, canSeeApp, passwordProblem, Users } from '../src/factory/users';

const tmp = (): string => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-factory-test-')));
const put = (root: string, rel: string, text: string): void => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
};
const cfgFor = (root: string): FactoryConfig => ({ ...defaultConfig(), dataDir: path.join(root, 'data'), allowedRoots: [path.join(root, 'apps')] });

test('SOQL: only a single bounded SELECT gets through', () => {
  assert.equal(checkSoql('SELECT Id FROM Account', 200), 'SELECT Id FROM Account LIMIT 200');
  assert.equal(checkSoql('select Id from Account limit 5;', 200), 'select Id from Account limit 5');
  assert.equal(checkSoql('SELECT COUNT() FROM Case', 200), 'SELECT COUNT() FROM Case');
  // A LIMIT inside a subquery is not the outer bound.
  assert.match(checkSoql('SELECT Id, (SELECT Id FROM Contacts LIMIT 5) FROM Account', 200), / LIMIT 200$/);
  // A keyword inside a string literal is data.
  assert.match(checkSoql("SELECT Id FROM Case WHERE Subject = 'please delete me; --'", 200), /LIMIT 200$/);
  for (const bad of ['DELETE FROM Account', 'SELECT Id FROM Account LIMIT 5000', 'SELECT Id FROM Account; SELECT Id FROM Case', 'SELECT Id FROM Account FOR UPDATE', 'SELECT Id FROM Account -- x', '', 42]) {
    assert.throws(() => checkSoql(bad, 200), Error, String(bad));
  }
});

test('Salesforce: only registered org aliases are accepted', () => {
  const cfg = { ...defaultConfig(), salesforce: { orgs: ['finance-prod'], maxRows: 200 } };
  assert.equal(checkOrg(cfg, 'finance-prod'), 'finance-prod');
  assert.throws(() => checkOrg(cfg, 'other-org'));
  assert.throws(() => checkOrg(cfg, 'finance-prod --json; whoami'));
  assert.throws(() => checkOrg(cfg, undefined));
});

test('Redaction removes credentials in the common shapes', () => {
  const samples = [
    'Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345',
    'Server=db;Database=x;Password=Sup3rSecretValue;',
    'postgres://app_user:hunter2hunter2@db.internal:5432/app',
    'https://example.test/cb?access_token=abcdef123456&x=1',
    'client_secret = "0123456789abcdef"',
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.c2lnbmF0dXJlLXZhbHVl',
  ];
  for (const s of samples) {
    const out = redact(s);
    assert.match(out, /REDACTED/, s);
    for (const secret of ['abcdefghijklmnopqrstuvwxyz012345', 'Sup3rSecretValue', 'hunter2hunter2', 'abcdef123456', '0123456789abcdef', 'c2lnbmF0dXJlLXZhbHVl']) assert.ok(!out.includes(secret), s);
  }
  assert.equal(redact('The build passed in 4 seconds.'), 'The build passed in 4 seconds.');
  assert.deepEqual(redactDeep({ a: ['password=abcd1234'], n: 3 }), { a: ['password=[REDACTED]'], n: 3 });
});

test('Audit: an edited record breaks the chain', () => {
  const store = new Store(tmp());
  const audit = new Audit(store, 'unit');
  audit.record('alice', 'job.created', { target: 'app-a' });
  audit.record('alice', 'approval.approved', { detail: { kind: 'publish' } });
  audit.record('worker', 'publish.succeeded');
  assert.deepEqual(verifyAudit(store), [{ chain: 'unit', records: 3, ok: true }]);
  // A second writer process continues the same chain.
  new Audit(store, 'unit').record('worker', 'job.succeeded');
  assert.equal(verifyAudit(store)[0].ok, true);

  const file = store.p('audit', 'unit.jsonl');
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
  lines[1] = lines[1].replace('"alice"', '"mallory"');
  fs.writeFileSync(file, lines.join('\n') + '\n');
  const res = verifyAudit(store)[0];
  assert.equal(res.ok, false);
  assert.equal(res.brokenAt, 2);
});

test('Jobs: illegal state moves are refused and submits are idempotent', () => {
  const jobs = new JobStore(new Store(tmp()));
  const input = { kind: 'chat' as const, title: 't', owner: 'alice', mode: 'ask' as const, prompt: 'hello', idempotencyKey: 'k1' };
  const job = jobs.create(input);
  assert.equal(job.state, 'queued');
  assert.equal(jobs.create(input).id, job.id);
  assert.notEqual(jobs.create({ ...input, owner: 'bob' }).id, job.id);
  assert.throws(() => jobs.transition(job, 'succeeded'));
  jobs.transition(job, 'running');
  jobs.transition(job, 'waiting_for_approval');
  assert.throws(() => jobs.transition(job, 'succeeded'));
  jobs.transition(job, 'running');
  jobs.transition(job, 'succeeded');
  assert.equal(jobs.get(job.id)!.state, 'succeeded');
  assert.throws(() => jobs.transition(job, 'running'));
  assert.throws(() => jobs.dir('../escape'));
});

test('Paths: only folders inside the allowed roots are accepted', () => {
  const root = tmp();
  const cfg = cfgFor(root);
  fs.mkdirSync(path.join(root, 'apps', 'one'), { recursive: true });
  fs.mkdirSync(path.join(root, 'elsewhere'), { recursive: true });
  assert.equal(isAllowedPath(cfg, path.join(root, 'apps', 'one')), true);
  assert.equal(isAllowedPath(cfg, path.join(root, 'apps', 'not-there-yet')), true);
  assert.equal(isAllowedPath(cfg, path.join(root, 'elsewhere')), false);
  assert.equal(isAllowedPath(cfg, path.join(root, 'apps-sibling')), false);
  assert.equal(isAllowedPath(cfg, path.join(root, 'apps', '..', 'elsewhere')), false);
  assert.equal(isAllowedPath(cfg, 'relative/path'), false);
  assert.equal(isAllowedPath({ ...cfg, allowedRoots: [] }, path.join(root, 'apps', 'one')), false);
  if (process.platform !== 'win32') {
    fs.symlinkSync(path.join(root, 'elsewhere'), path.join(root, 'apps', 'link'));
    assert.equal(isAllowedPath(cfg, path.join(root, 'apps', 'link')), false);
  }
});

function appFixture(): { root: string; store: Store; cfg: FactoryConfig; catalog: Catalog; app: AppEntry } {
  const root = tmp();
  const cfg = cfgFor(root);
  const store = new Store(cfg.dataDir);
  const src = path.join(root, 'apps', 'portal', 'src');
  const site = path.join(root, 'apps', 'portal', 'site');
  put(src, 'app.py', 'v1\n');
  put(src, 'tests/test_app.py', 'test\n');
  put(src, '.env', 'SECRET=1\n');
  put(site, 'app.py', 'v1\n');
  put(site, 'uploads/keep.txt', 'user data\n');
  put(site, 'orphan.txt', 'only in target\n');
  const catalog = new Catalog(store, cfg);
  const app = catalog.create({ name: 'Portal', type: 'python-iis', environment: 'test', sourcePath: src, publishedPath: site, allowedActions: ['analyze', 'modify', 'publish', 'rollback'], rules: { publishExclude: ['tests/**'], alwaysRetain: ['uploads/**'] } });
  return { root, store, cfg, catalog, app };
}

test('Attachments: file texts are bounded and named safely, stored with the message, and read back by the worker', () => {
  const files = cleanFiles([
    { name: 'C:\\Users\\me\\error<1>.log', text: 'Traceback: boom' },
    { name: 'big.csv', text: 'x'.repeat(250_000) },
    { name: 'empty.txt', text: '   ' },
    { name: 42, text: 'no name' },
    'junk',
  ]);
  assert.deepEqual(files.map((f) => f.name), ['error_1_.log', 'big.csv']);
  assert.match(files[1].text, /\[cut at 200000 characters\]$/);
  assert.equal(cleanFiles(Array.from({ length: 9 }, (_, i) => ({ name: `f${i}.txt`, text: 'a' }))).length, 5);
  assert.match(filesBlock([{ name: 'a"b.txt', text: 'hello' }]), /<attachment name="a'b.txt">\nhello\n<\/attachment>/);
  const pastedEnv = redact('PG_HOST=db\nPG_PASSWORD=s3cretValue\nexport API_KEY="abc12345"\nPG_PASSWORD = os.environ["PG_PASSWORD"]');
  assert.ok(!pastedEnv.includes('s3cretValue') && !pastedEnv.includes('abc12345'), 'a pasted .env loses its secrets');
  assert.ok(pastedEnv.includes('PG_HOST=db') && pastedEnv.includes('PG_PASSWORD = os.environ["PG_PASSWORD"]'), 'other lines and code stay readable');

  const root = tmp();
  const jobs = new JobStore(new Store(path.join(root, 'data')));
  const png = `data:image/png;base64,${Buffer.from('fake').toString('base64')}`;
  const job = jobs.create({ kind: 'chat', title: 't', owner: 'dev', mode: 'ask', prompt: 'See this', attachments: { images: [png], files: [{ name: 'error.log', text: 'boom' }] } });
  jobs.addMessage(job.id, 'dev', 'no attachments');
  const [first, second] = jobs.inbox(job.id);
  assert.deepEqual(jobs.attachmentsOf(job.id, first), { images: [png], files: [{ name: 'error.log', text: 'boom' }] });
  assert.deepEqual(first.files, ['attachment-0-1-error.log']);
  assert.equal(jobs.readFile(job.id, 'attachment-0-1-error.log'), 'boom', 'the file can be opened from the transcript');
  assert.deepEqual(jobs.attachmentsOf(job.id, second), { images: [], files: [] });
  assert.ok(!fs.readFileSync(jobs.dir(job.id, 'inbox.jsonl'), 'utf8').includes('base64'), 'images stay out of the inbox file');
});

test('Paths: folders approved from the browser stay inside the limit and never reach protected folders', () => {
  const root = tmp();
  const cfg = cfgFor(root);
  const site = path.join(root, 'sites', 'training');
  put(site, 'index.html', 'x\n');
  assert.equal(isAllowedPath(cfg, path.join(site, 'index.html')), false);
  assert.match(folderProblem(cfg, site) ?? '', /switched off/);

  cfg.folderLimit = [path.join(root, 'sites')];
  assert.equal(folderProblem(cfg, site), undefined);
  assert.match(folderProblem(cfg, path.join(root, 'elsewhere')) ?? '', /outside the factory's limit/);
  assert.match(folderProblem(cfg, path.parse(root).root) ?? '', /whole drive/);
  cfg.folderLimit = [root];
  assert.match(folderProblem(cfg, root) ?? '', /protected folder/, 'a folder that contains the data folder is refused');
  assert.match(folderProblem(cfg, path.join(cfg.dataDir, 'backups')) ?? '', /protected folder/);

  fs.mkdirSync(path.dirname(approvedFoldersFile(cfg)), { recursive: true });
  fs.writeFileSync(approvedFoldersFile(cfg), JSON.stringify([{ path: site, by: 'rel', at: new Date().toISOString() }, { path: cfg.dataDir, by: 'tamper', at: new Date().toISOString() }]));
  assert.equal(isAllowedPath(cfg, path.join(site, 'index.html')), true, 'an approved folder is usable at once');
  assert.equal(isAllowedPath(cfg, path.join(cfg.dataDir, 'users.json')), false, 'a protected folder written into the file directly is still refused');
  cfg.folderLimit = [path.join(root, 'other')];
  assert.equal(isAllowedPath(cfg, path.join(site, 'index.html')), false, 'narrowing the limit withdraws approvals outside it');
});

test('Catalog: new entries are drafts, and a material edit returns a managed entry to draft', () => {
  const { root, catalog, app } = appFixture();
  assert.equal(app.status, 'draft');
  assert.throws(() => catalog.create({ name: 'Outside', type: 'other', environment: 'test', sourcePath: path.join(root, 'elsewhere') }));
  assert.equal(catalog.approve(app.id, 'admin').status, 'managed');
  // An update replaces the whole entry, as the editor sends it.
  const managed = catalog.get(app.id)!;
  assert.equal(catalog.update(app.id, { ...managed, notes: 'a note' }).status, 'managed');
  assert.equal(catalog.update(app.id, { ...managed, publishedPath: path.join(root, 'apps', 'portal', 'site2') }).status, 'draft');
});

test('Deploy: publish, snapshot and rollback keep to the rules', () => {
  const { root, store, cfg, app } = appFixture();
  const site = app.publishedPath!;
  const work = path.join(root, 'work');
  const sourceManifest = prepareWorkspace(app, work);
  assert.ok(fs.existsSync(path.join(work, 'tests', 'test_app.py')), 'tests are in the workspace so the gate can run them');
  assert.ok(!fs.existsSync(path.join(work, '.env')), 'secrets never enter the workspace');

  put(work, 'app.py', 'v2\n');
  put(work, 'new.py', 'new\n');
  put(work, 'uploads/keep.txt', 'overwritten by the change\n');
  const preview = buildPreview(app, work, sourceManifest);
  assert.deepEqual(preview.changes.changed.filter((f) => f === 'app.py'), ['app.py']);
  assert.ok(preview.changes.added.includes('new.py'));
  assert.ok(![...preview.changes.added, ...preview.changes.changed].some((f) => f.startsWith('tests/')), 'tests are not published');
  assert.ok(preview.changes.onlyInTarget.includes('orphan.txt'));

  const snap = createSnapshot(store, app, 'job_abcdef', sourceManifest.hash);
  assert.equal(snap.verified, true);
  assert.deepEqual(snap.source?.files.map((f) => f.path), ['app.py', 'tests/test_app.py'], 'the separate source folder is backed up in full, without secrets');
  publish(app, work, preview.changes);
  applyToSource(app, work, preview.sourceChanges, path.join(root, 'source-before'));
  put(app.sourcePath!, 'notes.md', 'added by hand\n');
  recordDeployment(store, { appId: app.id, action: 'publish', at: new Date().toISOString(), added: preview.changes.added, changed: preview.changes.changed, sourceAdded: preview.sourceChanges.added } as any);
  assert.equal(fs.readFileSync(path.join(app.sourcePath!, 'app.py'), 'utf8'), 'v2\n');
  assert.equal(fs.readFileSync(path.join(site, 'app.py'), 'utf8'), 'v2\n');
  assert.equal(fs.readFileSync(path.join(site, 'uploads', 'keep.txt'), 'utf8'), 'user data\n', 'retained files are never overwritten');
  assert.ok(fs.existsSync(path.join(site, 'orphan.txt')), 'files only in the target are left alone');
  assert.ok(!fs.existsSync(path.join(site, 'tests')));
  assert.equal(deployments(store, app.id).length, 1);

  const out = restoreSnapshot(store, app, snap.id);
  assert.equal(fs.readFileSync(path.join(site, 'app.py'), 'utf8'), 'v1\n');
  assert.ok(!fs.existsSync(path.join(site, 'new.py')), 'files the publish added are removed');
  assert.deepEqual(out.removed, ['new.py']);
  assert.ok(fs.existsSync(path.join(site, 'orphan.txt')));
  assert.equal(manifestOf(site, []).files.length, 3);
  const src = app.sourcePath!;
  assert.equal(fs.readFileSync(path.join(src, 'app.py'), 'utf8'), 'v1\n', 'the source folder is restored with the published one');
  assert.ok(!fs.existsSync(path.join(src, 'new.py')), 'files the publish added to the source are removed');
  assert.ok(fs.existsSync(path.join(src, 'notes.md')), 'files added by hand are left alone');
  assert.ok(fs.existsSync(path.join(src, '.env')), 'excluded files in the source are never touched');
  assert.equal(out.sourceRestored, 2);

  // A damaged snapshot restores nothing.
  put(site, 'app.py', 'v3\n');
  fs.writeFileSync(path.join(store.p('backups', app.id), snap.id, 'files', 'app.py'), 'tampered\n');
  assert.throws(() => restoreSnapshot(store, app, snap.id), /does not match/);
  assert.equal(fs.readFileSync(path.join(site, 'app.py'), 'utf8'), 'v3\n');
  assert.equal(listSnapshots(store, app).length, 1);
  void cfg;
});

test('Inventory: system tasks are set aside and nothing is mapped by guesswork', () => {
  const raw: RawInventory = {
    host: 'UNIT',
    collectedAt: new Date().toISOString(),
    iisAvailable: true,
    sites: [
      { name: 'Portal', id: 1, state: 'Started', physicalPath: 'D:\\Apps\\portal', appPool: 'Shared', bindings: ['http *:80:'], applications: [] },
      { name: 'Other', id: 2, state: 'Started', physicalPath: 'D:\\Apps\\other', appPool: 'Shared', bindings: ['http *:81:'], applications: [] },
    ],
    appPools: [{ name: 'Shared', state: 'Started', runtime: 'v4.0', pipeline: 'Integrated', identityType: 'SpecificUser', identityUser: 'svc' }],
    tasks: [
      { name: 'Nightly export', path: '\\Apps\\', state: 'Ready', author: 'ops', principal: 'svc', actions: [{ execute: 'python.exe', arguments: 'export.py --password=abcd1234', workingDirectory: 'D:\\Apps\\portal' }], triggers: ['Daily 02:00'], lastRunTime: '', nextRunTime: '', lastResult: 0 },
      { name: 'Defrag', path: '\\Microsoft\\Windows\\Defrag\\', state: 'Ready', author: 'Microsoft', principal: 'SYSTEM', actions: [], triggers: [], lastRunTime: '', nextRunTime: '', lastResult: 0 },
    ],
    errors: [],
  };
  const inv = analyse(raw, defaultConfig(), [], true);
  assert.equal(inv.sites.length, 2);
  assert.deepEqual(inv.tasks.map((t) => t.name), ['Nightly export']);
  assert.equal(inv.excluded.length, 1);
  assert.ok(inv.sites.every((s) => !s.catalogId), 'nothing is mapped to the catalog without an entry');
  assert.deepEqual(inv.sites[0].appPoolSharedWith, ['Other']);
  assert.ok(!JSON.stringify(inv).includes('abcd1234'), 'task arguments are redacted');
  assert.equal(inv.tasksNotRead, 0);

  const cfg = defaultConfig();
  cfg.inventory.taskAuthors = ['QAMR-ACCOUNTS\\*'];
  const filtered = analyse({ ...raw, tasksNotRead: 204 }, cfg, [], true);
  assert.equal(filtered.tasksNotRead, 204);
  assert.match(summarise(filtered), /204 task\(s\) by other authors were not read \(only QAMR-ACCOUNTS\\\*\)/);

  // An entry added after the scan maps its item when the stored scan is read, with what the entry records.
  const entry = { id: 'portal', name: 'Portal', status: 'draft', sourcePath: 'D:\\Src\\portal', publishedPath: 'D:\\Apps\\portal', discoveredFrom: `${inv.id} iis:Portal` } as AppEntry;
  const now = withCatalog(inv, [entry]);
  const portal = now.sites.find((s) => s.site === 'Portal')!;
  assert.equal(portal.catalogId, 'portal');
  assert.ok(portal.candidate.evidence.some((e) => e.includes('D:\\Src\\portal')));
  assert.ok(!portal.candidate.uncertain.some((u) => /source folder is unknown/i.test(u)));
  assert.equal(now.sites.find((s) => s.site === 'Other')!.catalogId, undefined);
  assert.ok(!now.unmapped.some((u) => u.name === 'Portal' && u.kind === 'IIS application'));
});

test('Users: roles are ordered, passwords are hashed, and lockout follows repeated failures', () => {
  const store = new Store(tmp());
  const users = new Users(store, 60);
  assert.equal(users.needsSetup(), true);
  assert.ok(passwordProblem('short'));
  users.upsert('alice', 'correct horse battery', 'developer', ['portal']);
  assert.ok(!fs.readFileSync(store.p('users.json'), 'utf8').includes('correct horse'));
  assert.equal(atLeast('developer', 'investigator'), true);
  assert.equal(atLeast('developer', 'releaser'), false);
  const alice = users.get('ALICE')!;
  assert.equal(canSeeApp(alice, 'portal'), true);
  assert.equal(canSeeApp(alice, 'other'), false);

  const ok = users.login('alice', 'correct horse battery', '10.0.0.1');
  assert.ok(ok.session);
  assert.equal(users.session(ok.session!.id)!.user.name, 'alice');
  users.logout(ok.session!.id);
  assert.equal(users.session(ok.session!.id), undefined);

  let last: ReturnType<Users['login']> = {};
  for (let i = 0; i < 12; i++) last = users.login('alice', 'wrong password!!', '10.0.0.2');
  assert.ok(last.error);
  assert.ok(last.retryAfter, 'repeated failures lock the account for a while');
  assert.ok(!users.login('alice', 'correct horse battery', '10.0.0.2').session, 'the right password does not bypass a lockout');
});

test('Salesforce: a direct connection signs in, stays on Salesforce hosts and never returns a credential', async () => {
  const root = tmp();
  const envFile = path.join(root, 'secrets.env');
  fs.writeFileSync(
    envFile,
    ['SF_FINANCE_PROD_LOGIN_URL = "https://acme.my.salesforce.com"', 'SF_FINANCE_PROD_CLIENT_ID = "the-client-id"', 'SF_FINANCE_PROD_CLIENT_SECRET = "the-client-secret-value"', 'SF_LEGACY_USERNAME = "svc@example.test"', 'SF_LEGACY_PASSWORD = "p&ss<word>"', 'SF_LEGACY_SECURITY_TOKEN = "TOKEN123"', 'SF_EVIL_LOGIN_URL = "https://login.salesforce.com.attacker.test"', 'SF_EVIL_CLIENT_ID = "x"', 'SF_EVIL_CLIENT_SECRET = "y"'].join('\n'),
  );
  const cfg: FactoryConfig = { ...defaultConfig(), envFile, salesforce: { orgs: ['finance-prod', 'legacy', 'evil', 'cli-only'], maxRows: 50 } };
  assert.equal(connectionMode(cfg, 'finance-prod'), 'connected app (client credentials)');
  assert.equal(connectionMode(cfg, 'legacy'), 'user name and password');
  assert.equal(connectionMode(cfg, 'cli-only'), 'Salesforce CLI');

  const calls: { url: string; init?: RequestInit }[] = [];
  let expireOnce = true;
  const real = net.fetch;
  net.fetch = async (url, init) => {
    calls.push({ url, init });
    const reply = (status: number, body: unknown) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
    if (url.endsWith('/services/oauth2/token')) return reply(200, { access_token: 'ACCESS-TOKEN-1', instance_url: 'https://acme.my.salesforce.com' });
    if (url.includes('/services/Soap/u/')) return reply(200, '<result><serverUrl>https://na1.salesforce.com/services/Soap/u/60.0/00D</serverUrl><sessionId>SESSION&amp;ID</sessionId></result>');
    if (url.includes('/query?q=')) {
      if (expireOnce) {
        expireOnce = false;
        return reply(401, [{ message: 'Session expired or invalid', errorCode: 'INVALID_SESSION_ID' }]);
      }
      return reply(200, { totalSize: 1, done: true, records: [{ attributes: { type: 'Account' }, Id: '001', Name: 'Acme' }] });
    }
    if (url.includes('/sobjects/Account/describe')) return reply(200, { name: 'Account', label: 'Account', fields: [{ name: 'Id', label: 'Id', type: 'id' }], childRelationships: [], recordTypeInfos: [] });
    return reply(404, [{ message: 'not found' }]);
  };
  try {
    forgetSessions();
    const q = await sfQuery(cfg, { org: 'finance-prod', soql: 'SELECT Id, Name FROM Account' });
    assert.deepEqual(q.records, [{ Id: '001', Name: 'Acme' }]);
    assert.equal(q.soql, 'SELECT Id, Name FROM Account LIMIT 50');
    // Signed in, was told the session had expired, signed in again, then succeeded.
    assert.deepEqual(calls.map((c) => new URL(c.url).pathname), ['/services/oauth2/token', '/services/data/v60.0/query', '/services/oauth2/token', '/services/data/v60.0/query']);
    assert.match(String(calls[0].init?.body), /grant_type=client_credentials/);
    assert.ok(calls.every((c) => c.init?.method === 'GET' || /\/services\/(oauth2\/token|Soap\/u\/)/.test(c.url)), 'only GET reaches the data API');
    assert.ok(!JSON.stringify(q).includes('the-client-secret-value') && !JSON.stringify(q).includes('ACCESS-TOKEN-1'));

    const d = await sfDescribe(cfg, { org: 'legacy', sobject: 'Account' });
    assert.equal(d.name, 'Account');
    const soap = calls.find((c) => c.url.includes('/services/Soap/u/'))!;
    assert.match(String(soap.init?.body), /p&amp;ss&lt;word&gt;TOKEN123/);
    assert.equal((calls[calls.length - 1].init?.headers as Record<string, string>).Authorization, 'Bearer SESSION&ID');

    const before = calls.length;
    await assert.rejects(sfQuery(cfg, { org: 'evil', soql: 'SELECT Id FROM Account' }), /Salesforce host/);
    assert.equal(calls.length, before, 'nothing is sent to a host that is not Salesforce');
    await assert.rejects(sfQuery(cfg, { org: 'finance-prod', soql: 'DELETE FROM Account' }), /Only SELECT/);
    await assert.rejects(sfQuery(cfg, { org: 'unregistered', soql: 'SELECT Id FROM Account' }), /not a registered/);
  } finally {
    net.fetch = real;
    forgetSessions();
  }
});

test('PostgreSQL: only a single SELECT passes the ad-hoc check, and the model is told nothing about internal items', () => {
  assert.equal(checkSelect('select a from t where b = \'x;y\' ;'), "select a from t where b = 'x;y'");
  assert.equal(checkSelect('WITH x AS (SELECT 1) SELECT * FROM x'), 'WITH x AS (SELECT 1) SELECT * FROM x');
  for (const bad of ['UPDATE t SET a = 1', 'select 1; drop table t', 'select 1 -- x', 'select 1 /* x */', 'select $$;$$', 'delete from t', '', 7]) {
    assert.throws(() => checkSelect(bad), Error, String(bad));
  }
  const cfg: FactoryConfig = {
    ...defaultConfig(),
    postgres: {
      connections: { main: { access: 'named' }, vault: { access: 'internal' } },
      statements: { 'list-things': { connection: 'main', sql: 'select 1', params: ['kind'] }, 'fix-thing': { connection: 'main', sql: 'update t set a = $1', write: true }, 'org-credentials': { connection: 'vault', sql: 'select secret from hidden_table', internal: true }, hidden: { connection: 'main', sql: 'select 2', internal: true } },
    },
  };
  const text = pgPrompt(cfg);
  assert.match(text, /list-things \[main, read\] \(kind\)/);
  assert.match(text, /fix-thing \[main, WRITE, needs approval\]/);
  assert.ok(!/vault|org-credentials|hidden/.test(text));
  assert.match(pgPrompt(defaultConfig()), /will refuse/);
});

// Runs only when a throwaway database is supplied: FORGE_TEST_PG_URL=postgresql://... npm test
test('PostgreSQL: live reads, approved-style writes, masking and the credential lookup', { skip: !process.env.FORGE_TEST_PG_URL }, async () => {
  const root = tmp();
  const envFile = path.join(root, 'secrets.env');
  fs.writeFileSync(envFile, `PG_MAIN_URL = "${process.env.FORGE_TEST_PG_URL}"\nPG_VAULT_URL = "${process.env.FORGE_TEST_PG_URL}"\n`);
  const cfg: FactoryConfig = {
    ...defaultConfig(),
    envFile,
    salesforce: { orgs: ['db-org'], maxRows: 50, credentialStatement: 'org-credentials' },
    postgres: {
      connections: { main: { access: 'select', maxRows: 3 }, named: { access: 'named' }, vault: { access: 'internal' } },
      statements: {
        setup: { connection: 'vault', internal: true, write: true, sql: 'CREATE TABLE IF NOT EXISTS forge_test_runs (id int primary key, name text, api_token text, done boolean default false)' },
        clear: { connection: 'vault', internal: true, write: true, sql: 'TRUNCATE forge_test_runs' },
        seed: { connection: 'vault', internal: true, write: true, sql: "INSERT INTO forge_test_runs (id, name, api_token) SELECT g, 'run ' || g, 'tok-' || g FROM generate_series(1, 5) g" },
        drop: { connection: 'vault', internal: true, write: true, sql: 'DROP TABLE forge_test_runs' },
        'by-id': { connection: 'main', params: ['id'], sql: 'SELECT id, name, api_token FROM forge_test_runs WHERE id = $1' },
        'sneaky-read': { connection: 'main', sql: 'UPDATE forge_test_runs SET done = true RETURNING id' },
        'mark-done': { connection: 'main', write: true, params: ['id'], sql: 'UPDATE forge_test_runs SET done = true WHERE id = $1' },
        'org-credentials': { connection: 'vault', internal: true, sql: "SELECT 'https://acme.my.salesforce.com' AS login_url, 'cid' AS client_id, 'db-held-secret' AS client_secret WHERE $1 = 'db-org'" },
      },
    },
  };
  secretsReset();
  for (const s of ['setup', 'clear', 'seed']) await pgRun(cfg, { statement: s }, 'factory');
  try {
    const q = await pgSelect(cfg, { connection: 'main', sql: 'SELECT id, name, api_token FROM forge_test_runs ORDER BY id' });
    assert.equal(q.rows.length, 3);
    assert.equal(q.truncated, true);
    assert.deepEqual(q.rows[0], { id: 1, name: 'run 1', api_token: '[REDACTED]' });
    await assert.rejects(pgSelect(cfg, { connection: 'main', sql: 'WITH d AS (DELETE FROM forge_test_runs RETURNING id) SELECT * FROM d' }), /data-modifying|read-only/);
    await assert.rejects(pgSelect(cfg, { connection: 'named', sql: 'SELECT 1' }), /not enabled/);
    await assert.rejects(pgSelect(cfg, { connection: 'vault', sql: 'SELECT 1' }), /not enabled/);

    const d = await pgDescribe(cfg, { connection: 'main', table: 'forge_test_runs' });
    assert.deepEqual(d.primaryKey, ['id']);
    assert.ok((d.columns as { name: string }[]).some((c) => c.name === 'api_token'));

    assert.equal((await pgRun(cfg, { statement: 'by-id', params: [2] }, 'model-read')).rows[0].name, 'run 2');
    await assert.rejects(pgRun(cfg, { statement: 'by-id', params: [{ a: 1 }] }, 'model-read'), /parameter/);
    // A statement that is not marked as a write cannot change anything.
    await assert.rejects(pgRun(cfg, { statement: 'sneaky-read' }, 'model-read'), /read-only/);
    await assert.rejects(pgRun(cfg, { statement: 'mark-done', params: [2] }, 'model-read'), /pg_write/);
    await assert.rejects(pgRun(cfg, { statement: 'org-credentials', params: ['db-org'] }, 'model-read'), /No named statement/);
    await assert.rejects(pgRun(cfg, { statement: 'drop' }, 'model-write'), /No named statement/);
    assert.equal((await pgRun(cfg, { statement: 'mark-done', params: [2] }, 'model-write')).rowCount, 1);
    assert.equal((await pgSelect(cfg, { connection: 'main', sql: 'SELECT id FROM forge_test_runs WHERE done' })).rows.length, 1);

    // Org credentials come from the database, reach the sign-in request, and never reach the result.
    const bodies: string[] = [];
    const real = net.fetch;
    net.fetch = async (url, init) => {
      bodies.push(String(init?.body ?? ''));
      if (url.endsWith('/services/oauth2/token')) return new Response(JSON.stringify({ access_token: 'T', instance_url: 'https://acme.my.salesforce.com' }), { status: 200 });
      return new Response(JSON.stringify({ totalSize: 0, records: [] }), { status: 200 });
    };
    try {
      forgetSessions();
      assert.equal(connectionMode(cfg, 'db-org'), 'credentials from PostgreSQL');
      const r = await sfQuery(cfg, { org: 'db-org', soql: 'SELECT Id FROM Account' });
      assert.match(bodies[0], /client_secret=db-held-secret/);
      assert.ok(!JSON.stringify(r).includes('db-held-secret'));
    } finally {
      net.fetch = real;
      forgetSessions();
    }
  } finally {
    await pgRun(cfg, { statement: 'drop' }, 'factory');
  }
});

// ---- Protected columns ----

/** Plans shaped like PostgreSQL 16 EXPLAIN (VERBOSE, FORMAT JSON) output, captured against a real table. */
const scan = (alias: string, output: string[], extra: Record<string, unknown> = {}) => ({ 'Node Type': 'Seq Scan', 'Relation Name': 'crm_org', Schema: 'public', Alias: alias, Output: output, ...extra });
const limit = (output: string[], child: unknown) => ({ 'Node Type': 'Limit', Output: output, Plans: [child] });
const RULES = ['public.crm_org.password', 'public.crm_org.connect_app_*_plain', 'crm_org.security_token'];

test('PostgreSQL: the plan check finds protected columns however the query reaches them', () => {
  const rules = protectedRules({ access: 'select', protectedColumns: RULES });
  const found = (plan: unknown) => planFindings(plan, rules).columns;
  assert.deepEqual(found(limit(['crm_org.org_id'], scan('crm_org', ['crm_org.org_id', 'crm_org.org_name']))), []);
  // Renamed in the select list: the plan still names the real column.
  assert.deepEqual(found(limit(['o.connect_app_password_plain'], scan('o', ['o.connect_app_password_plain']))), ['public.crm_org.connect_app_password_plain']);
  // Whole-row references, directly or inside a function.
  assert.deepEqual(found(limit(['o.*'], scan('o', ['o.*']))), ['public.crm_org.*']);
  assert.deepEqual(found(limit(['(row_to_json(o.*))'], scan('o', ['row_to_json(o.*)']))), ['public.crm_org.*']);
  // Inside an expression, a filter, a sort key.
  assert.deepEqual(found(limit(['x'], scan('crm_org', ['upper((crm_org.password)::text)']))), ['public.crm_org.password']);
  assert.deepEqual(found(limit(['count(*)'], { 'Node Type': 'Aggregate', Output: ['count(*)'], Plans: [scan('crm_org', [], { Filter: "((crm_org.connect_app_consumer_secret_plain)::text ~~ 'a%'::text)" })] })), ['public.crm_org.connect_app_consumer_secret_plain']);
  assert.deepEqual(found(limit(['forge_q.org_id'], { 'Node Type': 'Sort', Output: ['crm_org.org_id', 'crm_org.security_token'], 'Sort Key': ['crm_org.security_token'], Plans: [scan('crm_org', ['crm_org.org_id', 'crm_org.security_token'])] })), ['public.crm_org.security_token']);
  // Quoted identifiers keep their case; a string literal that looks like a column is data.
  assert.deepEqual(found(limit(['"O".password'], scan('O', ['"O".password']))), ['public.crm_org.password']);
  assert.deepEqual(found(limit(['crm_org.org_id'], scan('crm_org', ['crm_org.org_id'], { Filter: "((crm_org.comment)::text = 'crm_org.password'::text)" }))), []);
  // A rule without a schema matches any schema; a different table is not affected.
  assert.deepEqual(found(limit(['t.security_token'], { 'Node Type': 'Seq Scan', 'Relation Name': 'crm_org', Schema: 'archive', Alias: 't', Output: ['t.security_token'] })), ['archive.crm_org.security_token']);
  assert.deepEqual(found(limit(['t.password'], { 'Node Type': 'Seq Scan', 'Relation Name': 'users', Schema: 'public', Alias: 't', Output: ['t.password'] })), []);
  // Function calls are collected so they can be checked against the database's own functions.
  assert.deepEqual(planFindings(limit(['my_fn(crm_org.org_id)'], scan('crm_org', ['my_fn(crm_org.org_id)', 'lower((crm_org.org_name)::text)'])), rules).calls, ['lower', 'my_fn']);
  for (const bad of ['password', 'a.b.c.d', 'crm_org.pass word', 'x;y.z']) assert.throws(() => protectedRules({ access: 'select', protectedColumns: [bad] }), Error, bad);
  const prompt = pgPrompt({ ...defaultConfig(), postgres: { connections: { db: { access: 'select', protectedColumns: RULES } } } });
  assert.match(prompt, /Protected columns .*connect_app_\*_plain/);
});

// ---- Running, scheduling and creating applications ----

function runtimeFixture(opts: { portRange?: [number, number] } = {}) {
  const root = tmp();
  const cfg: FactoryConfig = { ...cfgFor(root), demo: true, host: '127.0.0.1', runtime: { taskFolder: '\\ForgeFactory\\Apps\\', runTimeoutMinutes: 1, portRange: opts.portRange }, newApps: { sourceRoot: path.join(root, 'apps', 'src'), publishedRoot: path.join(root, 'apps', 'pub') } };
  const store = new Store(cfg.dataDir);
  const catalog = new Catalog(store, cfg);
  const audit = new Audit(store, 'unit');
  return { root, cfg, store, catalog, audit };
}

test('Runtime: schedules, launchers, ports and arguments are validated before anything is registered', () => {
  const { cfg, catalog } = runtimeFixture({ portRange: [8801, 8803] });
  assert.deepEqual(validateSchedule(undefined), { type: 'none' });
  assert.deepEqual(validateSchedule({ type: 'daily', at: '02:30' }), { type: 'daily', at: '02:30' });
  assert.deepEqual(validateSchedule({ type: 'weekly', at: '06:00', days: ['mon', 'Friday'] }), { type: 'weekly', at: '06:00', days: ['Monday', 'Friday'] });
  assert.deepEqual(validateSchedule({ type: 'minutes', every: 15 }), { type: 'minutes', every: 15 });
  for (const bad of [{ type: 'daily', at: '25:00' }, { type: 'daily' }, { type: 'weekly', at: '06:00', days: ['someday'] }, { type: 'weekly', at: '06:00', days: [] }, { type: 'minutes', every: 2 }, { type: 'hourly' }]) {
    assert.throws(() => validateSchedule(bad), Error, JSON.stringify(bad));
  }

  const app = provisionApp(cfg, catalog, { name: 'Org Check', type: 'python-batch' });
  assert.throws(() => validateRuntime(cfg, catalog.all(), app, { kind: 'batch' }, 'dev'), /not in the published folder/);
  put(app.publishedPath!, 'run.bat', '@echo hello\r\n');
  put(app.publishedPath!, 'tools/other.cmd', '@echo other\r\n');
  const rt = validateRuntime(cfg, catalog.all(), app, { kind: 'batch', schedule: { type: 'daily', at: '01:00' } }, 'dev');
  assert.equal(rt.entry, 'run.bat');
  assert.equal(rt.taskName, 'forge-org-check');
  assert.match(rt.taskName, /^forge-[a-z0-9][a-z0-9-]{0,62}$/);
  assert.equal(validateRuntime(cfg, catalog.all(), app, { kind: 'batch', entry: 'tools/other.cmd' }, 'dev').entry, 'tools\\other.cmd');
  for (const entry of ['..\\run.bat', 'C:\\Windows\\run.bat', 'run.ps1', 'app.py', 'a&b.bat']) {
    assert.throws(() => validateRuntime(cfg, catalog.all(), app, { kind: 'batch', entry }, 'dev'), Error, entry);
  }
  for (const args of ['--x "y"', 'a & b', 'a | b', '%PATH%', 'a > b']) assert.throws(() => validateRuntime(cfg, catalog.all(), app, { kind: 'batch', arguments: args }, 'dev'), Error, args);
  assert.throws(() => validateRuntime(cfg, catalog.all(), app, { kind: 'daemon' }, 'dev'), /kind must be/);

  const svc = validateRuntime(cfg, catalog.all(), app, { kind: 'service' }, 'dev');
  assert.equal(svc.port, 8801);
  assert.throws(() => validateRuntime(cfg, catalog.all(), app, { kind: 'service', port: 9000 }, 'dev'), /range 8801-8803/);
  catalog.setRuntime(app.id, svc);
  const other = provisionApp(cfg, catalog, { name: 'Second' });
  put(other.publishedPath!, 'run.bat', '@echo 2\r\n');
  assert.equal(nextFreePort(cfg, catalog.all(), other.id), 8802);
  assert.throws(() => validateRuntime(cfg, catalog.all(), other, { kind: 'service', port: 8801 }, 'dev'), /already used by Org Check/);
  assert.throws(() => validateRuntime({ ...cfg, runtime: { ...cfg.runtime, portRange: undefined } }, catalog.all(), other, { kind: 'service' }, 'dev'), /No port range/);

  const l = launcher(app, rt);
  assert.match(l.execute, /cmd\.exe$/i);
  assert.equal(l.arguments, `/d /c ""${path.join(app.publishedPath!, 'run.bat')}" >> "${path.join(app.publishedPath!, 'logs', 'forge-runtime.log')}" 2>&1"`);
  assert.equal(l.workingDirectory, app.publishedPath);
  assert.match(taskPreview(cfg, app, rt), /S4U[\s\S]*daily at 01:00[\s\S]*Nothing else on the server is touched/);
});

test('Runtime: app settings are merged into .env without losing other lines, and bad input is refused', () => {
  const { cfg, catalog } = runtimeFixture();
  const app = provisionApp(cfg, catalog, { name: 'Settings App' });
  put(app.publishedPath!, '.env', '# database\nPG_HOST=old\nKEEP = "me"\n');
  const keys = writeAppSettings(cfg, app, { PG_HOST: 'db.internal', PG_PASSWORD: 'p"a\\ss' }, []);
  assert.deepEqual(keys, ['KEEP', 'PG_HOST', 'PG_PASSWORD']);
  const text = fs.readFileSync(path.join(app.publishedPath!, '.env'), 'utf8');
  assert.match(text, /^# database\r\nPG_HOST="db\.internal"\r\nKEEP = "me"\r\nPG_PASSWORD="p\\"a\\\\ss"\r\n$/);
  assert.deepEqual(writeAppSettings(cfg, app, {}, ['KEEP']), ['PG_HOST', 'PG_PASSWORD']);
  assert.deepEqual(settingsKeys(cfg, app), ['PG_HOST', 'PG_PASSWORD']);
  assert.throws(() => writeAppSettings(cfg, app, { 'BAD-NAME': 'x' }), /not a valid setting name/);
  assert.throws(() => writeAppSettings(cfg, app, { A: 'two\nlines' }), /one line/);
  assert.throws(() => writeAppSettings(cfg, app, {}, ['../x']), /not a valid setting name/);
});

test('Runtime: a new application gets empty folders and a draft entry, inside the allowed folders only', () => {
  const { root, cfg, catalog } = runtimeFixture();
  const app = provisionApp(cfg, catalog, { name: 'CRM Connect Test', type: 'python-iis', notes: 'Test tool' });
  assert.equal(app.id, 'crm-connect-test');
  assert.equal(app.status, 'draft');
  assert.deepEqual(app.allowedActions, ['analyze', 'modify', 'publish', 'rollback', 'run', 'schedule']);
  assert.ok(fs.existsSync(app.sourcePath!) && fs.existsSync(app.publishedPath!));
  assert.throws(() => provisionApp(cfg, catalog, { name: 'CRM Connect Test' }), /already exists/);
  put(path.join(cfg.newApps!.sourceRoot, 'taken'), 'x.txt', 'x');
  assert.throws(() => provisionApp(cfg, catalog, { name: 'Taken' }), /not empty/);
  assert.throws(() => provisionApp(cfg, catalog, { name: '' }), /needs a name/);
  assert.throws(() => provisionApp({ ...cfg, newApps: undefined }, catalog, { name: 'X' }), /not enabled/);
  assert.throws(() => provisionApp({ ...cfg, newApps: { sourceRoot: path.join(root, 'elsewhere'), publishedRoot: cfg.newApps!.publishedRoot } }, catalog, { name: 'Y' }), /outside allowedRoots/);
  assert.equal(APPROVAL_ROLE.runtime, 'releaser');
  assert.equal(APPROVAL_ROLE.provision, 'developer');
});

test('Runtime: configure, run, stop and remove go through approval, the catalog and the audit (demo mode)', async () => {
  const { cfg, store, catalog, audit } = runtimeFixture({ portRange: [8801, 8810] });
  const app = provisionApp(cfg, catalog, { name: 'Nightly Export', type: 'python-batch' });
  put(app.publishedPath!, 'run.bat', '@echo exported 3 rows\r\n');
  const previews: string[] = [];
  let answer: 'approve' | 'reject' = 'approve';
  const deps = {
    cfg, store, catalog, audit, actor: 'dev', jobId: 'job_test',
    approve: async (preview: string) => {
      previews.push(preview);
      if (answer === 'reject') throw new Error('Rejected');
    },
  };
  await assert.rejects(runtimeAction(deps, app.id, 'configure', { kind: 'batch' }), /is a draft/);
  catalog.approve(app.id, 'admin');
  catalog.update(app.id, { ...catalog.get(app.id)!, allowedActions: ['analyze'] });
  catalog.approve(app.id, 'admin');
  await assert.rejects(runtimeAction(deps, app.id, 'configure', { kind: 'batch' }), /does not allow "schedule"/);
  catalog.update(app.id, { ...catalog.get(app.id)!, allowedActions: ['analyze', 'run', 'schedule'] });
  catalog.approve(app.id, 'admin');
  await assert.rejects(runtimeAction(deps, app.id, 'run'), /no runtime yet/);

  answer = 'reject';
  await assert.rejects(runtimeAction(deps, app.id, 'configure', { kind: 'batch', schedule: { type: 'daily', at: '02:00' } }), /Rejected/);
  assert.equal(catalog.get(app.id)!.runtime, undefined, 'a rejected configure registers nothing');

  answer = 'approve';
  const c = await runtimeAction(deps, app.id, 'configure', { kind: 'batch', schedule: { type: 'daily', at: '02:00' } });
  assert.match(previews[previews.length - 1], /forge-nightly-export[\s\S]*daily at 02:00/);
  assert.equal(c.state.task!.exists, true);
  const entry = catalog.get(app.id)!;
  assert.equal(entry.runtime!.kind, 'batch');
  assert.equal(entry.status, 'managed', 'an approved runtime action is not a material catalog edit');
  assert.ok(entry.tasks!.some((t) => t.name === 'forge-nightly-export'));
  assert.ok(fs.existsSync(path.join(app.publishedPath!, 'logs')));

  await assert.rejects(runtimeAction(deps, app.id, 'start'), /batch application/);
  if (process.platform === 'win32') {
    const r = await runtimeAction(deps, app.id, 'run');
    assert.match(r.text, /exit code 0[\s\S]*exported 3 rows/);
    assert.equal(r.state.lastRun!.exitCode, 0);
  }
  assert.match((await runtimeAction(deps, app.id, 'disable')).text, /Disabled the schedule/);
  assert.match((await runtimeAction(deps, app.id, 'status')).text, /is Disabled/);
  await runtimeAction(deps, app.id, 'remove');
  assert.equal(catalog.get(app.id)!.runtime, undefined);
  assert.ok(!(catalog.get(app.id)!.tasks ?? []).some((t) => t.name === 'forge-nightly-export'));
  assert.equal(runtimeState(store, app.id)!.action, 'remove');

  const web = provisionApp(cfg, catalog, { name: 'Org Browser' });
  put(web.publishedPath!, 'run.bat', '@echo serving\r\n');
  catalog.approve(web.id, 'admin');
  const s = await runtimeAction(deps, web.id, 'configure', { kind: 'service' });
  assert.equal(catalog.get(web.id)!.runtime!.port, 8801);
  assert.equal(s.state.task!.state, 'Running');
  assert.deepEqual(settingsKeys(cfg, web), ['APP_HOST', 'APP_PORT']);
  await assert.rejects(runtimeAction(deps, web.id, 'run'), /is a service/);
  assert.match((await runtimeAction(deps, web.id, 'stop')).text, /Stopped Org Browser/);

  const actions = readAuditActions(store);
  for (const a of ['runtime.configure', 'runtime.disable', 'runtime.remove', 'runtime.stop']) assert.ok(actions.includes(a), a);
  assert.ok(!actions.includes('runtime.status'), 'a status check changes nothing and is not an audited action');
});

test('Runtime: forge-app.json sets the kind and fills .env from the factory secrets, without showing a value', async () => {
  const fx = runtimeFixture({ portRange: [8801, 8810] });
  const envFile = path.join(fx.root, 'secrets', '.env');
  put(fx.root, 'secrets/.env', 'PG_APPDB_HOST=db.internal\nPG_APPDB_DATABASE=ops\nPG_APPDB_USER=reader\nPG_APPDB_PASSWORD="p@ss:w/rd"\nPG_APPDB_SSL=require\nSF_CRM_CLIENT_ID=cid\nSF_CRM_CLIENT_SECRET=sf-secret-value\n');
  const cfg: FactoryConfig = {
    ...fx.cfg,
    envFile,
    salesforce: { ...fx.cfg.salesforce, orgs: ['crm'] },
    postgres: { connections: { appdb: { access: 'named' }, vault: { access: 'internal' } }, statements: {} },
  };
  const catalog = new Catalog(fx.store, cfg);
  const audit = new Audit(fx.store, 'manifest');
  const app = provisionApp(cfg, catalog, { name: 'Manifest App' });
  catalog.approve(app.id, 'admin');
  put(app.publishedPath!, 'run.bat', '@echo ok\r\n');
  const previews: string[] = [];
  const deps = { cfg, store: fx.store, catalog, audit, actor: 'dev', jobId: 'job_m', approve: async (p: string) => void previews.push(p) };

  await assert.rejects(runtimeAction(deps, app.id, 'configure', { kind: 'auto' }), /does not declare its kind/);
  const manifest = (settings: Record<string, string>, kind = 'service') => put(app.publishedPath!, 'forge-app.json', JSON.stringify({ kind, settings }));
  for (const [settings, why] of [
    [{ X: 'postgres:vault' }, /internal to the factory/],
    [{ X: 'postgres:nope' }, /not a registered PostgreSQL connection/],
    [{ X: 'postgres:appdb:secret' }, /part must be one of/],
    [{ X: 'salesforce:other:client_id' }, /not a registered Salesforce org/],
    [{ APP_PORT: 'value:1' }, /set by the factory/],
    [{ X: 'env:AZURE_OPENAI_API_KEY' }, /not a setting source/],
    [{ X: 'generate:4' }, /16 to 128/],
  ] as const) {
    manifest(settings as Record<string, string>);
    await assert.rejects(runtimeAction(deps, app.id, 'configure', {}), why, JSON.stringify(settings));
  }
  put(app.publishedPath!, 'forge-app.json', '{ not json');
  await assert.rejects(runtimeAction(deps, app.id, 'configure', {}), /not valid JSON/);
  manifest({ DATABASE_URL: 'postgres:appdb', DB_PASSWORD: 'postgres:appdb:password', SF_SECRET: 'salesforce:crm:client_secret', SF_LOGIN: 'salesforce:crm:login_url', FLASK_SECRET_KEY: 'generate', LOG_LEVEL: 'value:INFO' });
  assert.equal(readManifest(cfg, app)!.kind, 'service');

  await runtimeAction(deps, app.id, 'configure', { kind: 'auto' });
  assert.equal(catalog.get(app.id)!.runtime!.kind, 'service');
  const env = parseEnv(fs.readFileSync(path.join(app.publishedPath!, '.env'), 'utf8'));
  assert.equal(env.DATABASE_URL, 'postgresql://reader:p%40ss%3Aw%2Frd@db.internal:5432/ops?sslmode=require');
  assert.equal(env.DB_PASSWORD, 'p@ss:w/rd');
  assert.equal(env.SF_SECRET, 'sf-secret-value');
  assert.equal(env.SF_LOGIN, 'https://login.salesforce.com');
  assert.equal(env.LOG_LEVEL, 'INFO');
  assert.match(env.FLASK_SECRET_KEY, /^[0-9a-f]{64}$/);
  assert.equal(env.APP_PORT, '8801');
  const preview = previews[previews.length - 1];
  assert.match(preview, /`DATABASE_URL` ← the appdb PostgreSQL connection \(connection URL\)/);
  assert.match(preview, /`SF_SECRET` ← the crm Salesforce org \(client secret\)/);
  for (const secret of ['p@ss', 'sf-secret-value', env.FLASK_SECRET_KEY]) assert.ok(!preview.includes(secret), 'the preview never shows a value');

  await runtimeAction(deps, app.id, 'stop');
  await runtimeAction(deps, app.id, 'start');
  assert.equal(parseEnv(fs.readFileSync(path.join(app.publishedPath!, '.env'), 'utf8')).FLASK_SECRET_KEY, env.FLASK_SECRET_KEY, 'a generated value is kept');
  const auditText = fs.readFileSync(fx.store.p('audit', 'manifest.jsonl'), 'utf8');
  assert.match(auditText, /DATABASE_URL <- postgres:appdb/);
  for (const secret of ['p@ss', 'sf-secret-value', env.FLASK_SECRET_KEY]) assert.ok(!auditText.includes(secret), 'the audit never records a value');
  assert.match(runtimePrompt(cfg), /Connections: appdb\./);
  assert.ok(!runtimePrompt(cfg).includes('vault'), 'internal connections are not offered to the model');
});

test('Runtime: smtp: settings come from the secrets file, and arrive empty when no relay is configured', async () => {
  const fx = runtimeFixture({ portRange: [8811, 8820] });
  const envFile = path.join(fx.root, 'secrets', '.env');
  put(fx.root, 'secrets/.env', 'OTHER=1\n');
  secretsReset();
  const cfg: FactoryConfig = { ...fx.cfg, envFile };
  const catalog = new Catalog(fx.store, cfg);
  const app = provisionApp(cfg, catalog, { name: 'Mail App' });
  catalog.approve(app.id, 'admin');
  put(app.publishedPath!, 'run.bat', '@echo ok\r\n');
  const deps = { cfg, store: fx.store, catalog, audit: new Audit(fx.store, 'smtp'), actor: 'dev', jobId: 'job_s', approve: async () => {} };
  const envOf = () => parseEnv(fs.readFileSync(path.join(app.publishedPath!, '.env'), 'utf8'));
  put(app.publishedPath!, 'forge-app.json', JSON.stringify({ kind: 'batch', settings: { X: 'smtp:server' } }));
  await assert.rejects(runtimeAction(deps, app.id, 'configure', {}), /SMTP part must be one of/);
  put(app.publishedPath!, 'forge-app.json', JSON.stringify({ kind: 'batch', settings: { SMTP_HOST: 'smtp:host', SMTP_PORT: 'smtp:port', SMTP_FROM: 'smtp:from', SMTP_PASSWORD: 'smtp:password' } }));
  assert.match(runtimePrompt(cfg), /No relay is configured yet/);
  await runtimeAction(deps, app.id, 'configure', {});
  assert.deepEqual([envOf().SMTP_HOST, envOf().SMTP_FROM], ['', ''], 'an unconfigured relay leaves email off instead of failing');

  put(fx.root, 'secrets/.env', 'SMTP_HOST=relay.internal\nSMTP_FROM=factory@example.com\nSMTP_PASSWORD=mail-secret\n');
  secretsReset();
  assert.match(runtimePrompt(cfg), /A relay is configured\./);
  await runtimeAction(deps, app.id, 'configure', {});
  const env = envOf();
  assert.deepEqual([env.SMTP_HOST, env.SMTP_PORT, env.SMTP_FROM, env.SMTP_PASSWORD], ['relay.internal', '25', 'factory@example.com', 'mail-secret']);
  assert.ok(!fs.readFileSync(fx.store.p('audit', 'smtp.jsonl'), 'utf8').includes('mail-secret'), 'the audit never records a value');
  secretsReset();
});

test('Deploy: generated build output and the artifact folder are never part of a change, at any depth', () => {
  const app = { rules: { exclude: [] }, artifactDir: '_publish_output' } as unknown as AppEntry;
  const m = (paths: string[]): Parameters<typeof changeFiles>[1] => ({ hash: '', files: paths.map((p) => ({ path: p, size: 1, sha256: 'x' })) });
  const kept = changeFiles(app, m(['obj/a.json', 'Web/obj/Release/net10.0/x.txt', 'Web/bin/Release/net10.0/Web.dll', 'Web/bin/Debug/a.dll', '_publish_output/Web.dll', 'pkg/__pycache__/m.pyc', 'Web/Controllers/ToolsController.cs', 'Web/objects/Model.cs', 'bin/Site.dll', 'Migrations/20261218_Add.cs']));
  assert.deepEqual(kept.files.map((f) => f.path), ['Web/Controllers/ToolsController.cs', 'Web/objects/Model.cs', 'bin/Site.dll', 'Migrations/20261218_Add.cs']);
  assert.ok(changeExcludes(app).includes('_publish_output/**'));
});

test('Exec: PATH lists merge without blanks or case-insensitive duplicates, keeping the first', () => {
  assert.equal(mergePath('C:\\Windows;C:\\Program Files\\dotnet\\;', 'C:\\Users\\me\\.dotnet\\tools', ';c:\\windows\\;C:\\Python;C:\\Program Files\\dotnet'), 'C:\\Windows;C:\\Program Files\\dotnet\\;C:\\Users\\me\\.dotnet\\tools;C:\\Python');
});

test('Runtime: requirements pins are relaxed for the retry, keeping minimums, extras and markers', () => {
  const r = relaxRequirements('# web\nFlask==3.0.3\npsycopg2-binary == 2.9.9\nrequests>=2.31\nsimple-salesforce~=1.12\nuvicorn[standard]==0.30 ; python_version >= "3.9"\npandas>=2,<3\n-r other.txt\n');
  assert.equal(r.text, '# web\nFlask\npsycopg2-binary\nrequests>=2.31\nsimple-salesforce\nuvicorn[standard] ; python_version >= "3.9"\npandas>=2,<3\n-r other.txt\n');
  assert.deepEqual(r.changed, ['Flask', 'psycopg2-binary', 'simple-salesforce', 'uvicorn[standard]']);
});

test('Fast track: commands run without asking, and dangerous ones are refused instead of waiting for a person', async () => {
  const run = ALL_TOOLS.find((t) => t.name === 'run_command')!;
  const ran: string[] = [];
  let asked = 0;
  const ctx = (policy: Partial<Policy>): ToolContext => ({
    root: tmp(),
    host: { runCommand: async (c: string) => (ran.push(c), { exitCode: 0, output: 'ok', timedOut: false }) } as unknown as ToolContext['host'],
    policy: { ...defaultPolicy(), ...policy },
    signal: new AbortController().signal,
    readOnly: false,
    itemId: 't',
    rules: {} as ToolContext['rules'],
    session: newSessionState(),
    update: () => {},
    approve: async () => (asked++, { decision: 'approve' as const }),
  });
  const fast = { autoApproveEdits: true, autoApproveAllCommands: true, refuseDangerCommands: true };
  await run.run({ command: 'pip install requests' }, ctx(fast));
  await run.run({ command: 'python -m pytest' }, ctx(fast));
  assert.equal(asked, 0, 'no command waits for a person on the fast track');
  await assert.rejects(run.run({ command: 'rm -rf build' }, ctx(fast)), /Refused without asking/);
  await assert.rejects(run.run({ command: 'git push origin main' }, ctx(fast)), /Refused without asking/);
  assert.deepEqual(ran, ['pip install requests', 'python -m pytest'], 'refused commands never run');
  await run.run({ command: 'rm -rf build' }, ctx({}));
  assert.equal(asked, 1, 'outside the fast track a dangerous command still asks');
});

test('Runtime: after a boot the worker starts services and "startup" batch apps once, and leaves stopped ones alone', async () => {
  const { cfg, store, catalog, audit } = runtimeFixture({ portRange: [8801, 8810] });
  const deps = { cfg, store, catalog, audit, actor: 'dev', jobId: 'job_b', approve: async () => undefined };
  const make = async (name: string, input: Record<string, unknown>) => {
    const app = provisionApp(cfg, catalog, { name });
    catalog.approve(app.id, 'admin');
    put(app.publishedPath!, 'run.bat', '@echo ok\r\n');
    await runtimeAction(deps, app.id, 'configure', input);
    return app.id;
  };
  assert.deepEqual(validateSchedule({ type: 'startup' }), { type: 'startup' });
  const web = await make('Web One', { kind: 'service' });
  const stopped = await make('Web Two', { kind: 'service' });
  const boot = await make('Boot Job', { kind: 'batch', schedule: { type: 'startup' } });
  const nightly = await make('Nightly', { kind: 'batch', schedule: { type: 'daily', at: '02:00' } });
  await runtimeAction(deps, web, 'stop');
  await runtimeAction(deps, web, 'enable');
  await runtimeAction(deps, stopped, 'stop');
  assert.match(taskPreview(cfg, catalog.get(boot)!, catalog.get(boot)!.runtime!), /when the server starts \(an at-startup trigger, .*the factory worker starts the task after a boot instead\)/);

  assert.deepEqual(await startAfterBoot(cfg, store, catalog, audit, 120), catalog.all().map((a) => a.id).filter((id) => id === web || id === boot));
  assert.deepEqual(await startAfterBoot(cfg, store, catalog, audit, 180), [], 'a worker restarted in the same boot does nothing');
  fs.rmSync(store.p('runtime', 'boot.json'));
  assert.deepEqual(await startAfterBoot(cfg, store, catalog, audit, 3 * 3600), [], 'a worker that comes up long after the boot does nothing');
  assert.ok(nightly && stopped);
});

test('Runtime: after a publish the factory configures, restarts or refreshes the application as its manifest says', async () => {
  const { cfg, store, catalog, audit } = runtimeFixture({ portRange: [8801, 8810] });
  const app = provisionApp(cfg, catalog, { name: 'Published App' });
  put(app.publishedPath!, 'run.bat', '@echo ok\r\n');
  assert.equal(afterPublish(cfg, catalog.get(app.id)!), undefined, 'a draft is never set running');
  catalog.approve(app.id, 'admin');
  assert.equal(afterPublish(cfg, catalog.get(app.id)!), undefined, 'no manifest and no runtime: nothing to do');
  put(app.publishedPath!, 'forge-app.json', JSON.stringify({ kind: 'service', settings: { KEY: 'generate' } }));
  assert.deepEqual(afterPublish(cfg, catalog.get(app.id)!)!.action, 'configure');
  const deps = { cfg, store, catalog, audit, actor: 'dev', jobId: 'job_p', approve: async () => undefined };
  await runtimeAction(deps, app.id, 'configure', { kind: 'batch' });
  const next = afterPublish(cfg, catalog.get(app.id)!)!;
  assert.deepEqual([next.action, next.input], ['configure', { kind: 'service' }]);
  assert.match(next.why, /declares itself a service .* set up as a batch/);
  await runtimeAction(deps, app.id, next.action, next.input);
  assert.equal(afterPublish(cfg, catalog.get(app.id)!)!.action, 'restart');
  const r = await runtimeAction(deps, app.id, 'restart');
  assert.match(r.text, /Restarted Published App\. Task state: Running/);
  await assert.rejects(runtimeAction(deps, app.id, 'run'), /is a service/);
  catalog.update(app.id, { ...catalog.get(app.id)!, allowedActions: ['analyze', 'publish'] });
  catalog.approve(app.id, 'admin');
  assert.equal(afterPublish(cfg, catalog.get(app.id)!), undefined, 'without run and schedule the factory leaves it alone');
});

test('Deploy: a target file held open for a moment is waited for, not left half-copied', { skip: process.platform !== 'win32' }, async () => {
  const from = tmp();
  const to = tmp();
  put(from, 'App.dll', 'new');
  put(to, 'App.dll', 'old');
  const q = (p: string) => p.replace(/'/g, "''");
  const signal = path.join(from, 'locked.flag');
  const { spawn } = await import('node:child_process');
  const holder = spawn('powershell.exe', ['-NoProfile', '-Command', `$f = [IO.File]::Open('${q(path.join(to, 'App.dll'))}', 'Open', 'ReadWrite', 'None'); Set-Content -Path '${q(signal)}' -Value 1; Start-Sleep -Milliseconds 2500; $f.Close()`], { stdio: 'ignore' });
  const deadline = Date.now() + 20_000;
  while (!fs.existsSync(signal) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  assert.ok(fs.existsSync(signal), 'the helper process took the lock');
  assert.throws(() => fs.copyFileSync(path.join(from, 'App.dll'), path.join(to, 'App.dll')), /EBUSY|EPERM|EACCES/);
  copyFiles(from, to, ['App.dll']);
  assert.equal(fs.readFileSync(path.join(to, 'App.dll'), 'utf8'), 'new');
  await new Promise((r) => holder.on('exit', r));
});

test('Skills: the web house style ships verified, is added to an existing library once, and stays deleted if removed', () => {
  const root = tmp();
  const store = new Store(path.join(root, 'data'));
  put(path.join(root, 'data'), 'skills/automation-database/SKILL.md', '---\nname: Mine\n---\nbody\n');
  const skills = new Skills(store);
  const style = skills.get('web-app-style')!;
  assert.equal(style.status, 'verified');
  assert.deepEqual(style.files, ['app.css', 'base.html']);
  assert.match(skills.readFile('web-app-style', 'app.css')!, /prefers-color-scheme: dark/);
  assert.equal(skills.get('automation-database')!.name, 'Mine', 'an existing skill is not overwritten');
  assert.equal(skills.get('financial-services-app'), undefined, 'a built-in skill from before this version is not brought back');
  skills.remove('web-app-style');
  assert.equal(new Skills(store).get('web-app-style'), undefined, 'a removed built-in skill stays removed');
  assert.ok(new Skills(new Store(path.join(root, 'fresh'))).get('financial-services-app'), 'a new library gets every built-in skill');
  assert.match(runtimePrompt(defaultConfig()), /web-app-style skill/);
});

const readAuditActions = (store: Store): string[] =>
  fs.readFileSync(store.p('audit', 'unit.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l).action);
