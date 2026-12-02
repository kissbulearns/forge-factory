import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { Audit, verifyAudit } from '../src/factory/audit';
import { Catalog, type AppEntry } from '../src/factory/catalog';
import { defaultConfig, isAllowedPath, type FactoryConfig } from '../src/factory/config';
import { buildPreview, createSnapshot, deployments, listSnapshots, manifestOf, prepareWorkspace, publish, recordDeployment, restoreSnapshot } from '../src/factory/deploy';
import { analyse, type RawInventory } from '../src/factory/inventory';
import { JobStore } from '../src/factory/jobs';
import { checkSelect, pgDescribe, pgPrompt, pgRun, pgSelect } from '../src/factory/postgres';
import { redact, redactDeep } from '../src/factory/redact';
import { forgetSecrets as secretsReset } from '../src/factory/secrets';
import { checkOrg, checkSoql, connectionMode, forgetSessions, net, sfDescribe, sfQuery } from '../src/factory/salesforce';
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
  publish(app, work, preview.changes);
  recordDeployment(store, { appId: app.id, action: 'publish', at: new Date().toISOString(), added: preview.changes.added, changed: preview.changes.changed } as any);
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
