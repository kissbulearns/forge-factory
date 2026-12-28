import { attachButton, Tray, trayHtml } from './attach';
import { $, $$, ago, api, appName, attempt, can, cost, esc, ICON, isActive, md, modal, S, stateChip, toast, when } from './core';

const lines = (s: string): string[] => s.split('\n').map((l) => l.trim()).filter(Boolean);
const val = (root: ParentNode, name: string): string => ($<HTMLInputElement>(`[name="${name}"]`, root)?.value ?? '').trim();
const field = (label: string, name: string, value: unknown = '', hint = '', attrs = ''): string =>
  `<label class="f"><span>${esc(label)}${hint ? ` <small>— ${esc(hint)}</small>` : ''}</span><input type="text" name="${name}" value="${esc(value)}" ${attrs}></label>`;
const area = (label: string, name: string, value: unknown = '', hint = '', rows = 3): string =>
  `<label class="f"><span>${esc(label)}${hint ? ` <small>— ${esc(hint)}</small>` : ''}</span><textarea name="${name}" rows="${rows}">${esc(value)}</textarea></label>`;
const select = (label: string, name: string, options: string[], value: string): string =>
  `<label class="f"><span>${esc(label)}</span><select name="${name}">${options.map((o) => `<option ${o === value ? 'selected' : ''}>${esc(o)}</option>`).join('')}</select></label>`;

export async function refreshApps(): Promise<void> {
  S.apps = (await api('GET', '/api/catalog').catch(() => S.apps)) ?? [];
}

// ---------------------------------------------------------------- Factory board

const COLUMNS: [string, string][] = [['intake', 'Intake'], ['spec', 'Spec'], ['build', 'Build'], ['gate', 'Gate'], ['review', 'Review'], ['approval', 'Approval'], ['done', 'Published / done']];

export function factoryView(root: HTMLElement): () => void {
  root.innerHTML = `<div class="page">
    <div class="page-head"><div><h1>Factory</h1><p>Every change request moves through the same line. Scripts decide what can be decided mechanically; agents judge the rest; a person approves every publish.</p></div><span class="spacer"></span>
      <button class="btn primary" id="newChange" ${can('developer') ? '' : 'disabled title="Needs the developer role"'}>${ICON.plus} New change request</button></div>
    <div class="pipeline">
      <div class="step">Intake<small>agent · worth building?</small></div><span class="arrow">→</span>
      <div class="step">Spec<small>agent · what exactly</small></div><span class="arrow">→</span>
      <div class="step">Build<small>agent · isolated copy</small></div><span class="arrow">→</span>
      <div class="step script">Gate<small>script · catalog checks</small></div><span class="arrow">→</span>
      <div class="step">Review<small>agent · reads the diff</small></div><span class="arrow">→</span>
      <div class="step script">Approval<small>person · releaser</small></div><span class="arrow">→</span>
      <div class="step script">Publish<small>script · backup first</small></div>
    </div>
    <div class="tiles" id="tiles"></div><div class="board" id="board"></div>
    <div class="card" style="margin-top:20px"><h2>Requirements</h2><div id="reqs"></div></div></div>`;
  const load = async () => {
    const [jobs, reqs, health] = await Promise.all([api('GET', '/api/jobs'), api('GET', '/api/requirements'), api('GET', '/api/health')]).catch(() => [undefined, undefined, undefined]);
    if (!jobs || !$('#board', root)) return;
    const changes = jobs.filter((j: any) => j.kind === 'change');
    const today = new Date().toISOString().slice(0, 10);
    $('#tiles', root).innerHTML = [
      [jobs.filter((j: any) => isActive(j.state)).length, 'jobs in flight'],
      [jobs.filter((j: any) => j.state === 'waiting_for_approval').length, 'waiting for approval'],
      [changes.filter((j: any) => j.backupId && j.state === 'succeeded' && (j.endedAt ?? '').startsWith(today)).length, 'published today'],
      [jobs.filter((j: any) => j.state === 'rollback_required').length, 'need rollback'],
      [health?.worker.alive ? 'Up' : 'Down', `worker · queue ${health?.worker.queueDepth ?? '?'}`],
    ].map(([n, l]) => `<div class="tile"><b>${esc(n)}</b><span>${esc(l)}</span></div>`).join('');
    $('#board', root).innerHTML = COLUMNS.map(([key, label]) => {
      const here = changes.filter((j: any) => (key === 'done' ? ['done', 'publish'].includes(j.stage) : (j.stage ?? 'intake') === key));
      return `<div class="col"><h3><span>${label}</span><span>${here.length}</span></h3>${here.map((j: any) => `<a class="jobcard" href="#/chat/${esc(j.id)}"><b>${esc(j.title)}</b><div class="meta">${stateChip(j.state)}${j.risk ? `<span class="chip ${j.risk === 'high' ? 'bad' : j.risk === 'medium' ? 'warn' : ''}">${esc(j.risk)} risk</span>` : ''}${j.round ? `<span class="chip">round ${j.round}</span>` : ''}</div><div class="foot"><span>${esc(appName(j.appId))}</span><span>${esc(cost(j) || ago(j.updatedAt))}</span></div></a>`).join('') || '<div class="small faint">—</div>'}</div>`;
    }).join('');
    $('#reqs', root).innerHTML = reqs.length
      ? `<table><tr><th>ID</th><th>Title</th><th>Application</th><th>Status</th><th>Raised</th><th>Job</th></tr>${reqs.slice(0, 30).map((r: any) => `<tr><td class="mono">${esc(r.id)}</td><td>${esc(r.title)}</td><td>${esc(appName(r.appId))}</td><td><span class="chip ${r.status === 'done' ? 'ok' : r.status === 'rejected' ? 'bad' : ''}">${esc(r.status.replace('_', ' '))}</span></td><td>${esc(r.createdBy)} · ${esc(ago(r.createdAt))}</td><td>${r.jobIds.map((id: string) => `<a href="#/chat/${esc(id)}">open</a>`).join(' ')}</td></tr>`).join('')}</table>`
      : '<div class="small muted">No requirements yet. A change request creates one.</div>';
  };
  $('#newChange', root).onclick = () => changeDialog();
  void load();
  const timer = setInterval(load, 3000);
  return () => clearInterval(timer);
}

export function changeDialog(appId?: string): void {
  const apps = S.apps.filter((a) => a.status === 'managed' && a.allowedActions.includes('modify'));
  if (!apps.length) {
    toast('No application allows changes yet. Approve a catalog entry with "modify" allowed first.', true);
    return;
  }
  const m = modal('New change request', `
    <label class="f"><span>Application</span><select name="app">${apps.map((a) => `<option value="${esc(a.id)}" ${a.id === appId ? 'selected' : ''}>${esc(a.name)} — ${esc(a.environment)}</option>`).join('')}</select></label>
    ${field('Title', 'title', '', 'a short name for the board')}
    <label class="f"><span>What should change? <small>— behaviour, not implementation. Intake may narrow the scope or ask a question.</small></span><div class="dropbox"><textarea class="prose" name="prompt" rows="7" placeholder="Paste or drop screenshots, logs, Word, Excel or PDF files here too."></textarea>${trayHtml('crAtts')}</div></label>
    <div class="actions" style="margin:-4px 0 12px">${attachButton('crAttach')}<span class="small muted">Screenshots of the error, logs, or a spec document help intake and the builder.</span></div>
    ${can('releaser') ? `<label class="check" id="fastRow"><input type="checkbox" name="fast"> <span><b>Fast track</b> <small class="muted">— development apps only. One builder and the automated checks, no intake, spec, review or command approvals; only the publish asks. Aims to be ready to publish in about three minutes.</small></span></label>` : ''}
    <div class="note">The change is built in an isolated copy. Nothing reaches the published folder until a releaser approves the deployment preview.</div>`, '<button class="btn primary" id="go">Send to the factory</button>');
  const tray = new Tray($('#crAtts', m.el), $('.dropbox', m.el), $('[name=prompt]', m.el));
  $('#crAttach', m.el).onclick = () => tray.open();
  const fastBox = m.el.querySelector<HTMLInputElement>('[name=fast]');
  const syncFast = () => {
    if (!fastBox) return;
    const a = apps.find((x) => x.id === val(m.el, 'app'));
    const ok = !!a && a.environment === 'development' && a.allowedActions.includes('publish') && !!a.publishedPath;
    fastBox.disabled = !ok;
    if (!ok) fastBox.checked = false;
    fastBox.parentElement!.title = ok ? '' : 'Only for development applications with publishing enabled.';
  };
  syncFast();
  $('[name=app]', m.el).addEventListener('change', syncFast);
  $('#go', m.el).onclick = async () => {
    if (tray.loading) return toast('Still reading an attachment. Send again in a moment.', true);
    const job = await attempt(() => api('POST', '/api/jobs', { kind: 'change', appId: val(m.el, 'app'), title: val(m.el, 'title'), prompt: val(m.el, 'prompt'), fastTrack: !!fastBox?.checked || undefined, ...tray.payload(), idempotencyKey: `${Date.now()}-${Math.random()}` }));
    if (job) {
      m.close();
      location.hash = `#/chat/${job.id}`;
    }
  };
}

// ---------------------------------------------------------------- Inventory

export function inventoryView(root: HTMLElement): () => void {
  root.innerHTML = `<div class="page"><div class="page-head"><div><h1>Server inventory</h1><p>A read-only scan of IIS and Task Scheduler. It suggests; it never decides. An application is managed only after its catalog entry is approved.</p></div><span class="spacer"></span><span class="small muted" id="invMeta"></span><button class="btn primary" id="scan">${ICON.scan} Scan server</button></div><div id="inv"></div></div>`;
  let timer = 0;
  const load = async () => {
    await refreshApps();
    const inv = await api('GET', '/api/inventory/latest').catch((e) => ({ error: (e as Error).message }));
    const box = $('#inv', root);
    if (!box) return;
    if (inv?.error) return void (box.innerHTML = `<div class="empty">${esc(inv.error)}</div>`);
    if (!inv) return void (box.innerHTML = '<div class="empty">No scan yet. Press <b>Scan server</b>. The scan reads IIS sites, application pools and scheduled tasks and changes nothing.</div>');
    $('#invMeta', root).textContent = `${inv.host} · scanned ${ago(inv.collectedAt)}`;
    const cat = (r: any) => (r.catalogId ? `<a class="chip ok" href="#/catalog/${esc(r.catalogId)}">${esc(appName(r.catalogId))}</a>` : `<button class="btn sm" data-add="${esc(r.key)}" ${can('developer') ? '' : 'disabled'}>Add to catalog</button>`);
    const notes = (r: any) => `${r.candidate.evidence.map((e: string) => `<div class="small muted">${esc(e)}</div>`).join('')}${r.candidate.uncertain.map((e: string) => `<div class="small" style="color:var(--warn)">Uncertain: ${esc(e)}</div>`).join('')}`;
    box.innerHTML = `
      ${inv.sample ? '<div class="note warn"><b>Sample data.</b> This is built-in demonstration data, not a scan of this machine.</div>' : ''}
      ${!inv.iisAvailable ? '<div class="note warn">IIS could not be read. The worker identity may lack permission, or IIS is not installed.</div>' : ''}
      ${inv.errors.map((e: string) => `<div class="note bad">${esc(e)}</div>`).join('')}
      <div class="tiles">${[[inv.sites.length, 'IIS applications'], [inv.appPools.length, 'application pools'], [inv.tasks.length, 'scheduled tasks'], [inv.excluded.length, 'system tasks set aside'], ...(inv.tasksNotRead ? [[inv.tasksNotRead, 'tasks by other authors, not read']] : []), [inv.unmapped.length, 'unmapped items']].map(([n, l]) => `<div class="tile"><b>${n}</b><span>${l}</span></div>`).join('')}</div>
      ${inv.taskAuthors?.length ? `<div class="small muted" style="margin:-4px 0 12px">Only scheduled tasks whose author matches ${inv.taskAuthors.map((a: string) => `<span class="mono">${esc(a)}</span>`).join(', ')} are read (<span class="mono">inventory.taskAuthors</span> in factory.config.json).</div>` : ''}
      <div class="card"><h2>IIS applications</h2><table><tr><th>Site / application</th><th>State</th><th>Bindings</th><th>Published folder</th><th>App pool</th><th>Catalog</th></tr>
        ${inv.sites.map((s: any) => `<tr><td><b>${esc(s.site)}</b>${s.application === '/' ? '' : `<span class="mono">${esc(s.application)}</span>`}${s.candidate.type ? `<div><span class="chip">looks like ${esc(s.candidate.type)}</span></div>` : ''}</td><td><span class="chip ${s.state === 'Started' ? 'ok' : ''}">${esc(s.state)}</span></td><td class="mono">${s.bindings.map(esc).join('<br>')}</td><td><span class="mono">${esc(s.physicalPath || 'unknown')}</span>${notes(s)}</td><td>${esc(s.appPool)}<div class="small ${s.appPoolSharedWith.length ? '' : 'muted'}" ${s.appPoolSharedWith.length ? 'style="color:var(--warn)"' : ''}>${s.appPoolSharedWith.length ? `shared with ${s.appPoolSharedWith.map(esc).join(', ')}` : 'used by nothing else'}</div></td><td>${cat(s)}</td></tr>`).join('') || '<tr><td colspan="6" class="muted">None found.</td></tr>'}</table></div>
      <div class="card"><h2>Scheduled tasks <span class="chip">system tasks excluded</span></h2><table><tr><th>Task</th><th>State</th><th>Schedule</th><th>Runs</th><th>Last / next run</th><th>Catalog</th></tr>
        ${inv.tasks.map((t: any) => `<tr><td><b>${esc(t.name)}</b><div class="small mono muted">${esc(t.path)}</div><div class="small muted">as ${esc(t.principal || 'unknown')}</div></td><td><span class="chip ${t.state === 'Ready' || t.state === 'Running' ? 'ok' : ''}">${esc(t.state)}</span></td><td class="small">${t.triggers.map(esc).join('<br>') || '—'}</td><td>${t.actions.map((a: any) => `<span class="mono">${esc(`${a.execute} ${a.arguments}`.trim())}</span>`).join('<br>')}${notes(t)}</td><td class="small">${esc(t.lastRunTime ? ago(t.lastRunTime) : 'never')}${t.lastResult ? ` <span class="chip bad">result ${esc(t.lastResult)}</span>` : ''}<br>${esc(t.nextRunTime ? when(t.nextRunTime) : '—')}</td><td>${cat(t)}</td></tr>`).join('') || '<tr><td colspan="6" class="muted">None found.</td></tr>'}</table></div>
      <div class="card"><h2>Application pools</h2><table><tr><th>Pool</th><th>State</th><th>Runtime</th><th>Identity</th><th>Used by</th></tr>${inv.appPools.map((p: any) => `<tr><td><b>${esc(p.name)}</b></td><td>${esc(p.state)}</td><td>${esc(p.runtime || 'No managed code')} · ${esc(p.pipeline)}</td><td>${esc(p.identityUser || p.identityType)}</td><td>${p.usedBy.map(esc).join(', ') || '<span class="muted">nothing</span>'}</td></tr>`).join('')}</table></div>
      <div class="card"><h2>Unmapped</h2>${inv.unmapped.length ? `<table><tr><th>Kind</th><th>Name</th><th>Why</th></tr>${inv.unmapped.map((u: any) => `<tr><td>${esc(u.kind)}</td><td>${esc(u.name)}</td><td class="muted">${esc(u.why)}</td></tr>`).join('')}</table>` : '<div class="muted">Everything found is in the catalog.</div>'}</div>
      <details class="card"><summary><b>${inv.excluded.length} system task(s) set aside</b> <span class="muted">— click to see each and why</span></summary><table style="margin-top:10px"><tr><th>Task</th><th>Folder</th><th>Reason</th></tr>${inv.excluded.map((x: any) => `<tr><td>${esc(x.name)}</td><td class="mono">${esc(x.path)}</td><td class="muted">${esc(x.reason)}</td></tr>`).join('')}</table></details>`;
    $$('[data-add]', box).forEach((b) => (b.onclick = () => {
      const r = [...inv.sites, ...inv.tasks].find((x: any) => x.key === b.dataset.add);
      const c = r.candidate;
      appDialog({
        name: r.kind === 'iis' ? (r.application === '/' ? r.site : r.application.replace(/^\//, '')) : r.name,
        type: c.type ?? (r.kind === 'task' ? 'python-batch' : 'other'),
        publishedPath: c.publishedPath, sourcePath: c.sourcePath, discoveredFrom: `${inv.id} ${r.key}`,
        iis: r.kind === 'iis' ? { site: r.site, application: r.application, appPool: r.appPool, bindings: r.bindings, dedicatedAppPool: r.appPoolSharedWith.length === 0 } : undefined,
        tasks: r.kind === 'task' ? [{ name: r.name, path: r.path, action: `${r.actions[0]?.execute ?? ''} ${r.actions[0]?.arguments ?? ''}`.trim(), workingDirectory: r.actions[0]?.workingDirectory, schedule: r.triggers.join('; ') }] : undefined,
      }, [...c.evidence, ...c.uncertain.map((u: string) => `Uncertain: ${u}`)], load);
    }));
  };
  $('#scan', root).onclick = async () => {
    const job = await attempt(() => api('POST', '/api/jobs', { kind: 'inventory', idempotencyKey: `inv-${Date.now()}` }));
    if (!job) return;
    $('#invMeta', root).textContent = 'Scanning…';
    clearInterval(timer);
    timer = window.setInterval(async () => {
      const info = await api('GET', `/api/jobs/${job.id}`).catch(() => undefined);
      if (!info || isActive(info.job.state)) return;
      clearInterval(timer);
      if (info.job.state === 'succeeded') toast(info.job.result ?? 'Scan complete.');
      else toast(info.job.error ?? 'The scan did not finish.', true);
      void load();
    }, 800);
  };
  void load();
  return () => clearInterval(timer);
}

// ---------------------------------------------------------------- Catalog

const APP_ACTIONS = ['analyze', 'modify', 'publish', 'rollback', 'run', 'schedule'];
const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

/** Starts an operation job on the worker and opens it, where its approval card appears. */
async function operation(path: string, body: Record<string, unknown>): Promise<void> {
  const job = await attempt(() => api('POST', path, { ...body, idempotencyKey: `op-${Date.now()}-${Math.random()}` }));
  if (job) location.hash = `#/chat/${job.id}`;
}

function newAppDialog(): void {
  const m = modal('New application', `
    <div class="note">Creates the application's empty source and published folders on the server and a <b>draft</b> catalog entry. After an administrator approves the entry, raise a change request on it describing what to build. The factory writes, checks, reviews and publishes the code, and can then run or schedule it.</div>
    <div class="grid3">${field('Name', 'name', '', 'the ID and folder names come from it')}${select('Type', 'type', ['python-batch', 'python-iis', 'dotnet-iis', 'other'], 'python-batch')}${select('Environment', 'environment', ['development', 'test', 'production'], 'development')}</div>
    <label class="f"><span>What it is for</span><textarea class="prose" name="notes" rows="3"></textarea></label>`, '<button class="btn primary" id="go">Create</button>');
  $('#go', m.el).onclick = async () => {
    m.close();
    await operation('/api/catalog/provision', { name: val(m.el, 'name'), type: val(m.el, 'type'), environment: val(m.el, 'environment'), notes: $<HTMLTextAreaElement>('[name=notes]', m.el).value });
  };
}

function runtimeDialog(a: any): void {
  const rt = a.runtime ?? {};
  const s = rt.schedule ?? { type: 'none' };
  const m = modal(`Run and schedule ${a.name}`, `
    <div class="note">The factory registers one task, <span class="mono">${esc(a.id ? `forge-${a.id}` : '')}</span>, in its own Task Scheduler folder. It runs the launcher from the published folder as the worker account. A releaser approves the exact task before it is registered.</div>
    <div class="note">Kind <span class="mono">auto</span> uses what the application declares in its <span class="mono">forge-app.json</span>, which also says how the factory fills its <span class="mono">.env</span> from its own configuration. The port and schedule below apply to whichever kind that is.</div>
    <div class="grid3">${select('Kind', 'kind', ['auto', 'batch', 'service'], 'auto')}${field('Launcher', 'entry', rt.entry ?? 'run.bat', 'a .bat in the published folder')}${field('Arguments', 'arguments', rt.arguments ?? '', 'optional, fixed')}</div>
    <div data-for="service">${field('Port', 'port', rt.port ?? '', S.portRange ? `${S.portRange[0]}-${S.portRange[1]}; empty takes the next free one` : 'no port range is configured')}</div>
    <div data-for="batch" class="grid3">${select('Schedule', 'stype', ['none', 'startup', 'daily', 'weekly', 'minutes'], s.type)}${field('At', 'at', s.at ?? '02:00', 'HH:MM, server time; daily and weekly')}${field('Every (minutes)', 'every', s.every ?? 60, 'for "minutes"; 5 to 1440')}</div>
    <div data-for="batch"><label class="f"><span>Days <small>— for weekly</small></span><div class="checks">${WEEKDAYS.map((d) => `<label><input type="checkbox" name="day-${d}" ${(s.days ?? ['Monday']).includes(d) ? 'checked' : ''}> ${d.slice(0, 3)}</label>`).join('')}</div></label></div>`,
    '<button class="btn primary" id="go">Request</button>');
  const sync = () => $$('[data-for]', m.el).forEach((el) => (el.hidden = val(m.el, 'kind') !== 'auto' && el.dataset.for !== val(m.el, 'kind')));
  $<HTMLSelectElement>('[name=kind]', m.el).onchange = sync;
  sync();
  $('#go', m.el).onclick = async () => {
    const kind = val(m.el, 'kind');
    const body: Record<string, unknown> = { action: 'configure', kind, entry: val(m.el, 'entry'), arguments: val(m.el, 'arguments') };
    if (kind !== 'batch') body.port = val(m.el, 'port') ? Number(val(m.el, 'port')) : undefined;
    if (kind !== 'service') body.schedule = { type: val(m.el, 'stype'), at: val(m.el, 'at'), every: Number(val(m.el, 'every')), days: WEEKDAYS.filter((d) => $<HTMLInputElement>(`[name="day-${d}"]`, m.el).checked) };
    m.close();
    await operation(`/api/catalog/${a.id}/runtime`, body);
  };
}

function settingsDialog(a: any, keys: string[]): void {
  const m = modal(`Settings of ${a.name}`, `
    <div class="note">Written to <span class="mono">${esc(a.publishedPath ?? '')}\\.env</span>, which the application reads. Values are never shown again, never sent to the model and never published or backed up. Existing settings you do not mention stay as they are.</div>
    <div class="small muted" style="margin-bottom:10px">Set now: ${keys.map((k) => `<span class="mono">${esc(k)}</span>`).join(', ') || 'none'}</div>
    <label class="f"><span>Set or replace <small>— one NAME=value per line</small></span><textarea name="set" rows="6" spellcheck="false" autocomplete="off" placeholder="PG_HOST=10.0.0.5&#10;PG_PASSWORD=..."></textarea></label>
    ${field('Remove', 'remove', '', 'names, comma separated')}`, '<button class="btn primary" id="go">Save settings</button>');
  $('#go', m.el).onclick = async () => {
    const set: Record<string, string> = {};
    for (const line of $<HTMLTextAreaElement>('[name=set]', m.el).value.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const i = line.indexOf('=');
      if (i < 1) return toast(`"${line.slice(0, 40)}" is not NAME=value.`, true);
      set[line.slice(0, i).trim()] = line.slice(i + 1).trim().replace(/^"(.*)"$/, '$1');
    }
    m.close();
    await operation(`/api/catalog/${a.id}/settings`, { set, remove: val(m.el, 'remove').split(',').map((x) => x.trim()).filter(Boolean) });
  };
}

function runtimeCard(a: any, s: any): string {
  const rt = a.runtime;
  const st = s.runtime?.lastKnown ?? {};
  const t = st.task ?? {};
  const allowRun = a.status === 'managed' && a.allowedActions.includes('run') && can('developer');
  const allowSched = a.status === 'managed' && a.allowedActions.includes('schedule') && can('developer');
  const btn = (action: string, label: string, on: boolean, cls = '') => `<button class="btn sm ${cls}" data-rt="${action}" ${on ? '' : 'disabled'}>${label}</button>`;
  return `<div class="card"><h2>Run and schedule ${rt ? `<span class="chip ${rt.kind === 'service' ? 'info' : ''}">${esc(rt.kind)}</span>` : ''}</h2>
    ${rt ? `<dl class="kv"><dt>Task</dt><dd class="mono">${esc(rt.taskFolder)}${esc(rt.taskName)}</dd>
      <dt>Runs</dt><dd class="mono">${esc(rt.entry)} ${esc(rt.arguments ?? '')}</dd>
      <dt>${rt.kind === 'service' ? 'Address' : 'Schedule'}</dt><dd>${rt.kind === 'service' ? `<a class="mono" href="${esc(st.health?.url ?? `http://${location.hostname}:${rt.port}/`)}" target="_blank" rel="noopener">${esc(st.health?.url ?? `http://${location.hostname}:${rt.port}/`)}</a> ${st.health ? (st.health.ok ? `<span class="chip ok">answers (${esc(st.health.status)})</span>` : '<span class="chip bad">not answering</span>') : ''}` : esc(scheduleText(rt.schedule))}</dd>
      <dt>Last known</dt><dd>${t.exists === false ? '<span class="chip bad">task not registered</span>' : t.state ? `<span class="chip ${t.state === 'Running' || t.state === 'Ready' ? 'ok' : 'warn'}">${esc(t.state)}</span>${t.lastRunTime ? ` last run ${esc(ago(t.lastRunTime))} (result ${esc(t.lastResult)})` : ''}${t.nextRunTime ? ` · next ${esc(when(t.nextRunTime))}` : ''}` : '<span class="muted">unknown</span>'} <span class="small muted">${st.at ? `as of ${esc(ago(st.at))}` : ''}</span></dd>
      ${st.lastRun ? `<dt>Last manual run</dt><dd>${esc(ago(st.lastRun.at))} by ${esc(st.lastRun.by)}: ${st.lastRun.timedOut ? '<span class="chip bad">timed out</span>' : `<span class="chip ${st.lastRun.exitCode === 0 ? 'ok' : 'bad'}">exit ${esc(st.lastRun.exitCode)}</span>`}</dd>` : ''}
      <dt>Configured</dt><dd>by ${esc(rt.configuredBy)} ${esc(ago(rt.configuredAt))}</dd></dl>` : '<div class="muted" style="margin-bottom:10px">Not run by the factory yet. Publish a <span class="mono">run.bat</span> launcher, then configure it as a batch job (on demand or on a schedule) or a service (kept running, such as a web app).</div>'}
    <div class="small muted" style="margin:8px 0">Settings (.env): ${(st.settingsKeys ?? []).map((k: string) => `<span class="mono">${esc(k)}</span>`).join(', ') || 'none recorded'}</div>
    <div class="actions">
      ${btn('configure', rt ? 'Change…' : 'Configure…', allowSched && !!a.publishedPath, 'primary')}
      ${rt?.kind === 'batch' ? btn('run', 'Run now', allowRun) : ''}
      ${rt?.kind === 'service' ? `${btn('start', 'Start', allowRun)}${btn('restart', 'Restart', allowRun)}${btn('stop', 'Stop', allowRun, 'danger')}` : ''}
      ${rt?.kind === 'batch' && rt.schedule?.type !== 'none' ? `${btn('enable', 'Enable schedule', allowSched)}${btn('disable', 'Disable schedule', allowSched)}` : ''}
      ${rt ? btn('remove', 'Remove task', allowSched, 'danger') : ''}
      ${btn('status', 'Refresh status', can('investigator'))}
      <button class="btn sm" id="settings" ${can('admin') && a.publishedPath ? '' : 'disabled title="Needs an administrator"'}>Settings…</button>
    </div>
    ${!a.allowedActions.includes('run') || !a.allowedActions.includes('schedule') ? '<div class="small muted" style="margin-top:8px">Allow <b>run</b> and <b>schedule</b> in the entry (Edit), and have it approved, to use these.</div>' : ''}</div>`;
}

const scheduleText = (s: any): string => (!s || s.type === 'none' ? 'on demand only' : s.type === 'startup' ? 'when the server starts' : s.type === 'daily' ? `daily at ${s.at}` : s.type === 'weekly' ? `weekly on ${(s.days ?? []).join(', ')} at ${s.at}` : `every ${s.every} minutes`);

/** Client-side mirror of the server check, only to offer an approval; the server decides. */
const inRoots = (p: string): boolean => {
  const b = p.trim().toLowerCase().replace(/[\\/]+$/, '');
  return !!b && S.roots.some((r) => {
    const a = r.toLowerCase().replace(/[\\/]+$/, '');
    return b === a || b.startsWith(`${a}\\`);
  });
};

async function approveFolder(p: string, note: string): Promise<boolean> {
  const list = await attempt(() => api('POST', '/api/folders', { path: p, note }), `Approved ${p}.`);
  if (!list) return false;
  S.roots = [...new Set([...S.roots, ...list.filter((f: any) => !f.problem).map((f: any) => f.path)])];
  return true;
}

function appDialog(app: any, notes: string[] = [], done: () => void = () => undefined): void {
  const editing = !!app.id;
  const r = app.rules ?? {};
  const m = modal(editing ? `Edit ${app.name}` : 'Add an application or codebase', `
    ${notes.length ? `<div class="note"><b>From the scan</b><br>${notes.map(esc).join('<br>')}</div>` : ''}
    ${!editing && !notes.length ? '<div class="note">Point the factory at a codebase: give it a name and the folder on this server. It is added as a draft; run <b>Analyse codebase</b> on it and the agent will read the code and record a profile it can work from later.</div>' : ''}
    <div id="folderNote"></div>
    <div class="grid3">${field('Name', 'name', app.name)}${select('Type', 'type', ['python-iis', 'python-batch', 'dotnet-iis', 'salesforce', 'other'], app.type ?? 'other')}${select('Environment', 'environment', ['development', 'test', 'production'], app.environment ?? 'development')}</div>
    ${field('Source folder', 'sourcePath', app.sourcePath, 'where the code lives; leave empty if unknown')}
    <div class="grid2">${field('Published folder', 'publishedPath', app.publishedPath, 'what IIS or the task runs from')}${field('Artifact folder', 'artifactDir', app.artifactDir, 'inside the source; empty publishes the whole source')}</div>
    <div class="grid2">${area('Build commands', 'buildCommands', (app.buildCommands ?? []).join('\n'), 'one per line; run by the gate')}${area('Test commands', 'testCommands', (app.testCommands ?? []).join('\n'), 'one per line; run by the gate')}</div>
    <div class="grid3">${field('IIS site', 'iisSite', app.iis?.site)}${field('IIS application', 'iisApp', app.iis?.application)}${field('App pool', 'iisPool', app.iis?.appPool)}</div>
    <div class="checks" style="margin-bottom:12px"><label><input type="checkbox" name="dedicated" ${app.iis?.dedicatedAppPool ? 'checked' : ''}> The app pool serves only this application</label></div>
    <div class="grid2">${area('Scheduled tasks', 'tasks', (app.tasks ?? []).map((t: any) => t.name).join('\n'), 'task names, one per line', 2)}${field('Health-check URL', 'health', app.healthCheck?.url, 'GET must return 200')}</div>
    <div class="grid3">${field('Owner', 'owner', app.owner)}${field('Backup folder', 'backupLocation', app.backup?.location, 'empty uses the factory data folder')}${field('Snapshots kept', 'retention', app.backup?.retention, 'empty uses the default')}</div>
    <div class="grid2">${area('Exclude everywhere', 'exclude', (r.exclude ?? []).join('\n'), 'globs never copied, backed up or published: logs, caches, secrets', 4)}${area('Do not publish', 'publishExclude', (r.publishExclude ?? []).join('\n'), 'in the source and the workspace, never published: tests, docs', 4)}</div>
    <div class="grid2">${area('Always retain on publish', 'alwaysRetain', (r.alwaysRetain ?? []).join('\n'), 'published files never overwritten: uploads, local config', 3)}${area('Protected paths', 'protectedPaths', (r.protectedPaths ?? []).join('\n'), 'files a change request may not alter', 3)}</div>
    <label class="f"><span>Allowed actions <small>— run: run once, start and stop · schedule: register, change and remove its scheduled task</small></span><div class="checks">${APP_ACTIONS.map((a) => `<label><input type="checkbox" name="act-${a}" ${(app.allowedActions ?? ['analyze']).includes(a) ? 'checked' : ''}> ${a}</label>`).join('')}</div></label>
    <label class="f"><span>Notes</span><textarea class="prose" name="notes" rows="2">${esc(app.notes ?? '')}</textarea></label>`,
    `<span class="small muted" style="margin-right:auto">${editing && app.status === 'managed' ? 'Changing folders, commands, environment or allowed actions returns the entry to draft for a new approval.' : 'Saved as a draft until an administrator approves it.'}</span><button class="btn primary" id="save">Save</button>`);
  const folderNote = () => {
    const box = $('#folderNote', m.el);
    const outside = [...new Set([val(m.el, 'sourcePath'), val(m.el, 'publishedPath')].map((x) => x.trim()).filter((x) => x && !inRoots(x)))];
    box.innerHTML = `${S.roots.length ? `<div class="small muted" style="margin-bottom:12px">Folders the factory may use: ${S.roots.map((x) => `<span class="mono">${esc(x)}</span>`).join(', ')}</div>` : ''}
      ${outside.map((p) => `<div class="note warn"><span class="mono">${esc(p)}</span> is not a folder the factory may use yet. ${can('releaser') ? `<button class="btn sm" data-approve="${esc(p)}">Approve this folder</button>` : 'A releaser can approve it here or on the Settings page.'}</div>`).join('')}`;
    $$('[data-approve]', box).forEach((b) => (b.onclick = async () => {
      if (!confirm(`Let the factory read, back up and publish into\n\n${b.dataset.approve}\n\nand everything under it? This is recorded in the audit log.`)) return;
      if (await approveFolder(b.dataset.approve!, `for ${val(m.el, 'name') || 'a catalog entry'}`)) folderNote();
    }));
  };
  ['sourcePath', 'publishedPath'].forEach((n) => $(`[name=${n}]`, m.el).addEventListener('change', folderNote));
  folderNote();
  $('#save', m.el).onclick = async () => {
    const taskNames = lines(val(m.el, 'tasks'));
    const body = {
      name: val(m.el, 'name'), type: val(m.el, 'type'), environment: val(m.el, 'environment'), owner: val(m.el, 'owner'),
      sourcePath: val(m.el, 'sourcePath'), publishedPath: val(m.el, 'publishedPath'), artifactDir: val(m.el, 'artifactDir'),
      buildCommands: lines(val(m.el, 'buildCommands')), testCommands: lines(val(m.el, 'testCommands')),
      iis: val(m.el, 'iisSite') ? { site: val(m.el, 'iisSite'), application: val(m.el, 'iisApp'), appPool: val(m.el, 'iisPool'), bindings: app.iis?.bindings, dedicatedAppPool: $<HTMLInputElement>('[name=dedicated]', m.el).checked } : undefined,
      tasks: taskNames.map((n) => (app.tasks ?? []).find((t: any) => t.name === n) ?? { name: n }),
      healthCheck: val(m.el, 'health') ? { url: val(m.el, 'health') } : undefined,
      backup: { location: val(m.el, 'backupLocation'), retention: Number(val(m.el, 'retention')) || undefined },
      rules: { exclude: lines(val(m.el, 'exclude')), publishExclude: lines(val(m.el, 'publishExclude')), alwaysRetain: lines(val(m.el, 'alwaysRetain')), protectedPaths: lines(val(m.el, 'protectedPaths')) },
      allowedActions: APP_ACTIONS.filter((a) => $<HTMLInputElement>(`[name=act-${a}]`, m.el).checked),
      notes: val(m.el, 'notes'), discoveredFrom: app.discoveredFrom,
    };
    const saved = await attempt(() => (editing ? api('PUT', `/api/catalog/${app.id}`, body) : api('POST', '/api/catalog', body)), 'Saved.');
    if (saved) {
      m.close();
      await refreshApps();
      done();
      if (!editing) location.hash = `#/catalog/${saved.id}`;
    }
  };
}

export function catalogView(root: HTMLElement, id?: string): () => void {
  const list = async () => {
    await refreshApps();
    root.innerHTML = `<div class="page"><div class="page-head"><div><h1>Application catalog</h1><p>The authority on what the factory may inspect, change and publish. Add a codebase here to bring a new or migrated application under support.</p></div><span class="spacer"></span>${S.newApps ? `<button class="btn" id="newApp" ${can('developer') ? '' : 'disabled'}>${ICON.plus} New application</button>` : ''}<button class="btn primary" id="add" ${can('developer') ? '' : 'disabled'}>${ICON.plus} Add codebase</button></div>
      ${S.apps.length ? `<div class="cards">${S.apps.map((a) => `<a class="card appcard" href="#/catalog/${esc(a.id)}"><div class="top"><b>${esc(a.name)}</b><span class="chip ${a.status === 'managed' ? 'ok' : 'warn'}">${a.status === 'managed' ? 'Managed' : 'Draft'}</span></div><div class="actions" style="margin-bottom:10px"><span class="chip">${esc(a.type)}</span><span class="chip ${a.environment === 'production' ? 'bad' : 'info'}">${esc(a.environment)}</span>${a.allowedActions.map((x: string) => `<span class="chip">${esc(x)}</span>`).join('')}</div><div class="path">src ${esc(a.sourcePath ?? '— unmapped')}</div><div class="path">pub ${esc(a.publishedPath ?? '— unmapped')}</div>${a.runtime?.kind === 'service' ? `<div class="path">web http://${esc(location.hostname)}:${esc(a.runtime.port)}/</div>` : a.runtime ? `<div class="path">runs ${esc(scheduleText(a.runtime.schedule))}</div>` : ''}</a>`).join('')}</div>` : '<div class="empty">The catalog is empty. Scan the server on the Inventory page and add what you want managed, or add a codebase by its folder.</div>'}</div>`;
    $('#add', root).onclick = () => appDialog({}, [], list);
    const newApp = $('#newApp', root);
    if (newApp) newApp.onclick = () => newAppDialog();
  };
  const detail = async () => {
    const d = await api('GET', `/api/catalog/${id}`).catch(() => undefined);
    if (!d) return void (root.innerHTML = '<div class="page"><div class="empty">No such application.</div></div>');
    const { app: a, status: s, profile } = d;
    const sug = a.suggested;
    const exists = (f: any) => (typeof f === 'string' ? '<span class="chip warn">unmapped</span>' : `<span class="mono">${esc(f.path)}</span> ${f.exists ? '<span class="chip ok">found</span>' : '<span class="chip bad">not found</span>'}`);
    root.innerHTML = `<div class="page"><div class="page-head"><div><a href="#/catalog" class="small">← Catalog</a><h1>${esc(a.name)} <span class="chip ${a.status === 'managed' ? 'ok' : 'warn'}">${a.status === 'managed' ? 'Managed' : 'Draft'}</span> <span class="chip ${a.environment === 'production' ? 'bad' : 'info'}">${esc(a.environment)}</span></h1><p>${a.status === 'managed' ? `Approved by ${esc(a.approvedBy)} ${esc(ago(a.approvedAt))}.` : 'A draft: the factory may analyse it (read-only) but will not change or publish it until an administrator approves the entry.'}</p></div><span class="spacer"></span>
      <div class="actions">
        <button class="btn" id="edit" ${can('developer') ? '' : 'disabled'}>Edit</button>
        ${a.status === 'draft' ? `<button class="btn primary" id="approve" ${can('admin') ? '' : 'disabled title="Needs an administrator"'}>Approve entry</button>` : ''}
        <button class="btn" id="analyse" ${a.sourcePath && a.allowedActions.includes('analyze') ? '' : 'disabled'}>Analyse codebase</button>
        <button class="btn" id="ask" ${a.sourcePath ? '' : 'disabled'}>Ask about it</button>
        <button class="btn" id="change" ${a.status === 'managed' && a.allowedActions.includes('modify') && can('developer') ? '' : 'disabled'}>Change request</button>
      </div></div>
      ${sug ? `<div class="note"><b>The analysis suggested catalog values.</b> They are not in effect. ${Object.entries(sug).filter(([k]) => k !== 'fromJob').map(([k, v]) => `<div class="small"><b>${esc(k)}:</b> <span class="mono">${esc(Array.isArray(v) ? v.join(' ; ') : v)}</span></div>`).join('')}<button class="btn sm" id="useSug" style="margin-top:8px" ${can('developer') ? '' : 'disabled'}>Review in the editor</button></div>` : ''}
      <div class="grid2" style="gap:14px"><div class="card" style="margin:0"><h2>Mapping</h2><dl class="kv">
        <dt>Source</dt><dd>${exists(s.sourceFolder)}</dd><dt>Published</dt><dd>${exists(s.publishedFolder)}</dd>
        <dt>IIS</dt><dd>${a.iis?.site ? `${esc(a.iis.site)}${esc(a.iis.application && a.iis.application !== '/' ? a.iis.application : '')} · pool ${esc(a.iis.appPool ?? '?')} ${a.iis.dedicatedAppPool ? '<span class="chip ok">dedicated</span>' : '<span class="chip warn">not confirmed dedicated</span>'}` : '<span class="muted">none recorded</span>'}</dd>
        <dt>Tasks</dt><dd>${(a.tasks ?? []).map((t: any) => esc(t.name)).join(', ') || '<span class="muted">none recorded</span>'}</dd>
        <dt>Build</dt><dd class="mono">${a.buildCommands.map(esc).join('<br>') || '<span class="muted">none</span>'}</dd><dt>Tests</dt><dd class="mono">${a.testCommands.map(esc).join('<br>') || '<span class="muted">none — the gate will execute nothing</span>'}</dd>
        <dt>Allowed</dt><dd>${a.allowedActions.map((x: string) => `<span class="chip">${esc(x)}</span>`).join(' ') || 'nothing'}</dd><dt>Owner</dt><dd>${esc(a.owner ?? '—')}</dd></dl></div>
      <div class="card" style="margin:0"><h2>Status now</h2><dl class="kv">
        <dt>Health</dt><dd>${s.health.configured ? (s.health.ok ? `<span class="chip ok">healthy</span> ${esc(s.health.status)} in ${esc(s.health.ms)} ms` : `<span class="chip bad">failing</span> ${esc(s.health.status ?? s.health.error)}`) : '<span class="muted">no health check configured</span>'}</dd>
        <dt>IIS state</dt><dd>${s.iis && typeof s.iis === 'object' ? `${esc(s.iis.state)} · pool ${esc(s.iis.appPoolState ?? '?')} <span class="small muted">as of ${esc(ago(s.iis.asOf))}${s.inventoryIsSample ? ' (sample data)' : ''}</span>` : `<span class="muted">${esc(s.iis ?? 'not applicable')}</span>`}</dd>
        <dt>Tasks</dt><dd>${s.scheduledTasks.map((t: any) => `${esc(t.name)}: ${esc(t.state)}, last ${esc(t.lastRunTime ? ago(t.lastRunTime) : 'never')}${t.lastResult ? ` (result ${esc(t.lastResult)})` : ''}`).join('<br>') || '<span class="muted">none seen in the last scan</span>'}</dd>
        <dt>Last deployment</dt><dd>${s.lastDeployments[0] ? `${esc(s.lastDeployments[0].action)} ${esc(s.lastDeployments[0].outcome)} by ${esc(s.lastDeployments[0].by)}, ${esc(ago(s.lastDeployments[0].at))}` : '<span class="muted">none through the factory</span>'}</dd></dl></div></div>
      ${runtimeCard(a, s)}
      <div class="card"><h2>Deployments</h2>${s.lastDeployments.length ? `<table><tr><th>When</th><th>Action</th><th>Outcome</th><th>By</th><th>Files</th><th>Snapshot</th><th>Job</th></tr>${s.lastDeployments.map((x: any) => `<tr><td>${esc(when(x.at))}</td><td>${esc(x.action)}</td><td><span class="chip ${x.outcome === 'succeeded' ? 'ok' : 'bad'}">${esc(x.outcome)}</span></td><td>${esc(x.by)}</td><td>+${x.filesAdded} / ~${x.filesChanged}</td><td class="mono">${esc(x.snapshot)}</td><td><a href="#/chat/${esc(x.job)}">open</a></td></tr>`).join('')}</table>` : '<div class="muted">Nothing has been published through the factory.</div>'}</div>
      <div class="card"><h2>Backups</h2>${s.backups.length ? `<table><tr><th>Snapshot</th><th>Taken</th><th>Files</th><th>Verified</th><th></th></tr>${s.backups.map((b: any) => `<tr><td class="mono">${esc(b.id)}</td><td>${esc(when(b.createdAt))}</td><td>${b.files}</td><td>${b.verified ? '<span class="chip ok">yes</span>' : '<span class="chip bad">no</span>'}</td><td><button class="btn sm danger" data-rollback="${esc(b.id)}" ${can('releaser') && a.allowedActions.includes('rollback') && a.status === 'managed' ? '' : 'disabled'}>Roll back to this</button></td></tr>`).join('')}</table>` : '<div class="muted">No snapshots yet. One is taken and verified before every publish.</div>'}</div>
      <div class="card"><h2>Codebase profile</h2>${profile ? `<div class="md">${md(profile)}</div>` : '<div class="muted">Not analysed yet. <b>Analyse codebase</b> has the agent read the code and record what a maintainer needs: stack, layout, entry points, build, tests, deployment shape and risks. Later jobs on this application start from that profile.</div>'}</div></div>`;
    $('#edit', root).onclick = () => appDialog(a, [], detail);
    const approve = $('#approve', root);
    if (approve) approve.onclick = async () => {
      if (!confirm(`Approve ${a.name} as a managed application in ${a.environment}?\n\nAllowed actions: ${a.allowedActions.join(', ') || 'none'}\nSource: ${a.sourcePath ?? 'unmapped'}\nPublished: ${a.publishedPath ?? 'unmapped'}`)) return;
      if (await attempt(() => api('POST', `/api/catalog/${a.id}/approve`, {}), 'Approved.')) void detail();
    };
    $('#analyse', root).onclick = async () => {
      const job = await attempt(() => api('POST', '/api/jobs', { kind: 'analyze', appId: a.id, idempotencyKey: `an-${a.id}-${Date.now()}` }));
      if (job) location.hash = `#/chat/${job.id}`;
    };
    $('#ask', root).onclick = async () => {
      const q = prompt(`What do you want to know about ${a.name}?`);
      if (!q) return;
      const job = await attempt(() => api('POST', '/api/jobs', { kind: 'chat', appId: a.id, prompt: q, idempotencyKey: `q-${Date.now()}` }));
      if (job) location.hash = `#/chat/${job.id}`;
    };
    $('#change', root).onclick = () => changeDialog(a.id);
    $$('[data-rt]', root).forEach((b) => (b.onclick = async () => {
      const action = b.dataset.rt!;
      if (action === 'configure') return runtimeDialog(a);
      if (action !== 'status') return operation(`/api/catalog/${a.id}/runtime`, { action });
      const job = await attempt(() => api('POST', `/api/catalog/${a.id}/runtime`, { action, idempotencyKey: `st-${Date.now()}` }));
      if (!job) return;
      b.textContent = 'Checking…';
      const poll = window.setInterval(async () => {
        const info = await api('GET', `/api/jobs/${job.id}`).catch(() => undefined);
        if (!info || isActive(info.job.state)) return;
        clearInterval(poll);
        if (info.job.state !== 'succeeded') toast(info.job.error ?? 'The status check did not finish.', true);
        void detail();
      }, 800);
    }));
    $('#settings', root).onclick = () => settingsDialog(a, s.runtime?.lastKnown?.settingsKeys ?? []);
    const useSug = $('#useSug', root);
    if (useSug) useSug.onclick = () => appDialog({ ...a, type: sug.type ?? a.type, buildCommands: sug.buildCommands ?? a.buildCommands, testCommands: sug.testCommands ?? a.testCommands, artifactDir: sug.artifactDir ?? a.artifactDir, healthCheck: sug.healthCheckUrl ? { url: sug.healthCheckUrl } : a.healthCheck }, ['Fields below are pre-filled with the suggestion. Check each before saving.'], detail);
    $$('[data-rollback]', root).forEach((b) => (b.onclick = async () => {
      const job = await attempt(() => api('POST', '/api/jobs', { kind: 'rollback', appId: a.id, snapshotId: b.dataset.rollback, idempotencyKey: `rb-${b.dataset.rollback}-${Date.now()}` }));
      if (job) location.hash = `#/chat/${job.id}`;
    }));
  };
  void (id ? detail() : list());
  return () => undefined;
}

// ---------------------------------------------------------------- Skills

export function skillsView(root: HTMLElement, id?: string): () => void {
  const load = async () => {
    const all = await api('GET', '/api/skills').catch(() => []);
    const cur = id && id !== 'new' ? await api('GET', `/api/skills/${id}`).catch(() => undefined) : undefined;
    const editing = cur ?? (id === 'new' ? { slug: '', name: '', description: '', tags: [], status: 'template', body: '## When to use\n\n## Objects\n\n## Proven queries\n\n## Pitfalls\n', fileContents: {} } : undefined);
    root.innerHTML = `<div class="page"><div class="page-head"><div><h1>Skills library</h1><p>Reusable, documented knowledge: a system's schema, queries that are known to work, procedures and pitfalls. The agent sees the index in every job, loads a skill when a request falls in its area, and saves what it verifies.</p></div><span class="spacer"></span><a class="btn primary" href="#/skills/new" ${can('developer') ? '' : 'hidden'}>${ICON.plus} New skill</a></div>
      <div class="split"><div class="listbox">${all.map((s: any) => `<a href="#/skills/${esc(s.slug)}" class="${s.slug === id ? 'on' : ''}"><b>${esc(s.name)}</b> <span class="chip ${s.status === 'verified' ? 'ok' : 'warn'}" style="float:right">${esc(s.status)}</span><span>${esc(s.description.slice(0, 110))}${s.description.length > 110 ? '…' : ''}</span></a>`).join('') || '<div class="small muted" style="padding:10px">No skills yet.</div>'}</div>
      <div>${editing ? `<div class="card">
        <div class="grid2">${field('Name', 'name', editing.name)}${field('ID', 'slug', editing.slug, 'letters, digits and dashes', cur ? 'disabled' : '')}</div>
        ${field('Description', 'description', editing.description, 'what it covers and when to use it; this is all the agent sees until it loads the skill')}
        <div class="grid2">${field('Tags', 'tags', editing.tags.join(', '))}${select('Status', 'status', ['template', 'verified'], editing.status)}</div>
        <div class="tabs"><a class="on" data-tab="edit">Edit</a><a data-tab="preview">Preview</a></div>
        <label class="f" id="editPane"><textarea name="body" rows="18">${esc(editing.body)}</textarea></label><div class="md" id="previewPane" hidden></div>
        <h3 style="margin:14px 0 8px">Attached files</h3><div id="skillFiles">${Object.entries(editing.fileContents ?? {}).map(([n, c]) => fileBlock(n, String(c))).join('')}</div>
        <div class="actions" style="margin-top:6px"><button class="btn sm" id="addFile">Add file</button><span class="small faint">.soql .sql .md .json .txt .csv .yaml</span></div>
        <div class="actions" style="margin-top:16px"><button class="btn primary" id="saveSkill" ${can('developer') ? '' : 'disabled'}>Save</button>${cur ? `<button class="btn" id="verifySkill">Ask Forge to verify and complete it</button><button class="btn danger" id="delSkill" ${can('admin') ? '' : 'disabled'}>Delete</button><span class="small muted" style="margin-left:auto">Updated ${esc(ago(cur.updatedAt))} by ${esc(cur.updatedBy)}</span>` : ''}</div></div>` : '<div class="empty">Choose a skill, or create one. The agent can also write skills itself: ask it to "document what you found as a skill" at the end of an investigation, and approve the save.</div>'}</div></div></div>`;
    if (!editing) return;
    $$('[data-tab]', root).forEach((t) => (t.onclick = () => {
      const preview = t.dataset.tab === 'preview';
      $$('[data-tab]', root).forEach((x) => x.classList.toggle('on', x === t));
      $('#editPane', root).hidden = preview;
      $('#previewPane', root).hidden = !preview;
      if (preview) $('#previewPane', root).innerHTML = md(val(root, 'body'));
    }));
    $('#addFile', root).onclick = () => {
      const name = prompt('File name, for example queries.soql');
      if (name) $('#skillFiles', root).insertAdjacentHTML('beforeend', fileBlock(name, ''));
    };
    $('#saveSkill', root).onclick = async () => {
      const slug = cur?.slug ?? (val(root, 'slug') || val(root, 'name').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''));
      const fileContents: Record<string, string> = {};
      $$<HTMLTextAreaElement>('[data-skillfile]', root).forEach((t) => (fileContents[t.dataset.skillfile!] = t.value));
      const saved = await attempt(() => api('PUT', `/api/skills/${slug}`, { name: val(root, 'name'), description: val(root, 'description'), tags: val(root, 'tags').split(',').map((x) => x.trim()).filter(Boolean), status: val(root, 'status'), body: val(root, 'body'), fileContents }), 'Skill saved.');
      if (saved) location.hash = `#/skills/${saved.slug}`;
      if (saved && cur) void load();
    };
    const verify = $('#verifySkill', root);
    if (verify) verify.onclick = async () => {
      const org = S.orgs.length ? prompt(`Which registered org alias should it verify against?\n\nRegistered: ${S.orgs.join(', ')}`, S.orgs[0]) : '';
      if (S.orgs.length && !org) return;
      const job = await attempt(() => api('POST', '/api/jobs', { kind: 'chat', idempotencyKey: `vs-${Date.now()}`, prompt: `Load the skill "${cur.slug}" with use_skill. ${org ? `Verify and complete it against the org alias "${org}": describe each object it names or needs, replace placeholders with the exact API names you confirm, test each query with a small LIMIT, and record pitfalls you find.` : 'No Salesforce org alias is registered, so say exactly what you would need to verify it and what is still unverified.'} Then save the improved skill with save_skill, marking it verified only if every name and query in it was confirmed in this job.` }));
      if (job) location.hash = `#/chat/${job.id}`;
    };
    const del = $('#delSkill', root);
    if (del) del.onclick = async () => {
      if (confirm(`Delete the skill "${cur.name}"? This cannot be undone.`) && (await attempt(() => api('DELETE', `/api/skills/${cur.slug}`), 'Deleted.'))) location.hash = '#/skills';
    };
  };
  void load();
  return () => undefined;
}

const fileBlock = (name: string, content: string): string => `<label class="f"><span class="mono">${esc(name)}</span><textarea data-skillfile="${esc(name)}" rows="6">${esc(content)}</textarea></label>`;

// ---------------------------------------------------------------- Rules

const RULE_TEMPLATE = `---
description: What this rule is for
alwaysApply: true
# apps: app-id-one, app-id-two     (limit the rule to these applications)
# globs: **/*.py, src/reports/**   (with alwaysApply false: load only when a matching file is touched)
---
- Write the rule as plain instructions.
`;

export function rulesView(root: HTMLElement, id?: string): () => void {
  const load = async () => {
    const data = await api('GET', '/api/rules').catch(() => ({ operator: [], builtIn: [] }));
    const cur = data.operator.find((r: any) => r.name === id);
    const editing = cur ?? (id === 'new' ? { name: '', text: RULE_TEMPLATE } : undefined);
    root.innerHTML = `<div class="page"><div class="page-head"><div><h1>Rules</h1><p>Three layers shape what the agent does. Guardrails are enforced in code and nothing can relax them. Operator rules are yours: global guidance added to the agent's context for every application, or only for the ones a rule names. Project rules travel with a codebase.</p></div></div>
      <div class="card"><h2>Operator rules <span class="chip ember">yours · global</span><span style="flex:1"></span><a class="btn sm" href="#/rules/new" ${can('admin') ? '' : 'hidden'}>${ICON.plus} New rule</a></h2>
        <div class="split"><div class="listbox">${data.operator.map((r: any) => `<a href="#/rules/${esc(r.name)}" class="${r.name === id ? 'on' : ''}"><b>${esc(r.name)}</b><span>${r.always ? 'Always applied' : `When touching ${esc(r.globs.join(', ') || 'matching files')}`}${r.apps.length ? ` · only ${esc(r.apps.join(', '))}` : ' · all applications'}</span></a>`).join('') || '<div class="small muted" style="padding:10px">No rules yet.</div>'}</div>
        <div>${editing ? `${field('Name', 'ruleName', editing.name, 'letters, digits, dashes', cur ? 'disabled' : '')}<label class="f"><span>Rule <small>— the block between the --- lines sets when it applies; the rest is the instruction</small></span><textarea name="ruleText" rows="14">${esc(editing.text)}</textarea></label><div class="actions"><button class="btn primary" id="saveRule" ${can('admin') ? '' : 'disabled title="Needs an administrator"'}>Save</button>${cur ? `<button class="btn danger" id="delRule" ${can('admin') ? '' : 'disabled'}>Delete</button>` : ''}<span class="small muted">Takes effect for jobs started after the save.</span></div>` : '<div class="muted small" style="padding:10px">Choose a rule to edit it. A rule is markdown with a short header saying when it applies: always, only for certain applications, or only when files matching a pattern are touched.</div>'}</div></div></div>
      <div class="card"><h2>Project rules <span class="chip">from each codebase</span></h2><p class="muted" style="margin:0">When a job works in a codebase the agent also loads the rule files it finds there: <span class="mono">AGENTS.md</span>, <span class="mono">.forge/rules.md</span>, <span class="mono">.forge/rules/*.md</span>, <span class="mono">.cursor/rules/*.mdc</span>, <span class="mono">.cursorrules</span> and <span class="mono">.clinerules</span>. They need no setup here. If a project rule conflicts with an operator rule, the operator rule wins.</p></div>
      <div class="card"><h2>Guardrails <span class="chip ok">enforced in code</span></h2><div class="guard">${data.builtIn.map((g: any) => `<div class="card"><b>${esc(g.title)}</b><span class="muted small">${esc(g.detail)}</span></div>`).join('')}</div></div></div>`;
    if (!editing) return;
    $('#saveRule', root).onclick = async () => {
      const name = cur?.name ?? val(root, 'ruleName');
      const saved = await attempt(() => api('PUT', `/api/rules/${name}`, { text: $<HTMLTextAreaElement>('[name=ruleText]', root).value }), 'Rule saved.');
      if (saved) {
        location.hash = `#/rules/${saved.name}`;
        void load();
      }
    };
    const del = $('#delRule', root);
    if (del) del.onclick = async () => {
      if (confirm(`Delete the rule "${cur.name}"?`) && (await attempt(() => api('DELETE', `/api/rules/${cur.name}`), 'Deleted.'))) location.hash = '#/rules';
    };
  };
  void load();
  return () => undefined;
}

// ---------------------------------------------------------------- Audit and settings

export function auditView(root: HTMLElement): () => void {
  void (async () => {
    const d = await api('GET', '/api/audit').catch((e) => ({ error: (e as Error).message }));
    if (d.error) return void (root.innerHTML = `<div class="page"><div class="empty">${esc(d.error)}</div></div>`);
    root.innerHTML = `<div class="page"><div class="page-head"><div><h1>Audit</h1><p>Append-only. Every record carries the hash of the one before it, so an altered or removed record breaks the chain. Each record's correlation ID is the job it belongs to.</p></div><span class="spacer"></span>${d.chains.map((c: any) => `<span class="chip ${c.ok ? 'ok' : 'bad'}">${esc(c.chain)}: ${c.ok ? `${c.records} records, chain intact` : `BROKEN at record ${c.brokenAt}`}</span>`).join(' ')}</div>
      <div class="card"><h2>Automation tracker <span class="chip">execution events</span></h2>${d.tracker.length ? `<table><tr><th>When</th><th>Action</th><th>Application</th><th>Outcome</th><th>Actor</th><th>Artifact</th><th>Backup</th><th>Job</th></tr>${d.tracker.map((t: any) => `<tr><td>${esc(when(t.ts))}</td><td>${esc(t.action)}</td><td>${esc(appName(t.appId))}</td><td><span class="chip ${t.outcome === 'succeeded' ? 'ok' : t.outcome === 'failed' ? 'bad' : 'info'}">${esc(t.outcome)}</span></td><td>${esc(t.actor)}</td><td class="mono">${esc((t.artifactHash ?? '').slice(0, 12))}</td><td class="mono">${esc(t.backupId ?? '')}</td><td><a href="#/chat/${esc(t.jobId)}">open</a></td></tr>`).join('')}</table>` : '<div class="muted">No publish or rollback has run yet.</div>'}</div>
      <div class="card"><h2>Records</h2><table><tr><th>When</th><th>Actor</th><th>Action</th><th>Target</th><th>Detail</th><th>Job</th></tr>${d.records.map((r: any) => `<tr><td style="white-space:nowrap">${esc(when(r.ts))}</td><td>${esc(r.actor)}</td><td class="mono">${esc(r.action)}</td><td>${esc(r.target ?? '')}</td><td class="small muted mono">${esc(r.detail ? JSON.stringify(r.detail).slice(0, 200) : '')}</td><td>${r.correlationId ? `<a href="#/chat/${esc(r.correlationId)}">open</a>` : ''}</td></tr>`).join('')}</table></div></div>`;
  })();
  return () => undefined;
}

export function settingsView(root: HTMLElement): () => void {
  const load = async () => {
    const [health, users, folders] = await Promise.all([api('GET', '/api/health'), can('admin') ? api('GET', '/api/users') : Promise.resolve(undefined), can('developer') ? api('GET', '/api/folders') : Promise.resolve(undefined)]).catch(() => [undefined, undefined, undefined]);
    root.innerHTML = `<div class="page"><div class="page-head"><div><h1>Settings</h1></div></div>
      <div class="card"><h2>Service</h2><dl class="kv"><dt>Control plane</dt><dd><span class="chip ok">up</span> ${S.flags.insecureHttp ? '<span class="chip warn">plain HTTP</span>' : '<span class="chip ok">HTTPS</span>'}</dd><dt>Worker</dt><dd>${health?.worker.alive ? '<span class="chip ok">alive</span>' : '<span class="chip bad">no heartbeat</span>'} heartbeat ${esc(health?.worker.heartbeatAgeSeconds ?? '?')} s ago · ${esc(health?.worker.running ?? 0)} running · queue ${esc(health?.worker.queueDepth ?? 0)}</dd><dt>Mode</dt><dd>${S.flags.demo ? '<span class="chip info">demo: scripted model, sample inventory</span>' : 'live model'}</dd><dt>Salesforce orgs</dt><dd>${S.orgs.map((o) => `<span class="chip">${esc(o)}</span>`).join(' ') || '<span class="muted">none registered (read-only tools will refuse)</span>'}</dd><dt>Signed in</dt><dd>${esc(S.user?.name)} · ${esc(S.user?.role)}</dd></dl><p class="small muted" style="margin-bottom:0">Org aliases, TLS, limits and the outer folder limit live in <span class="mono">factory.config.json</span> on the server, so a signed-in session cannot widen them.</p></div>
      ${folders ? `<div class="card"><h2>Folders the factory may use</h2>
        <dl class="kv"><dt>Fixed</dt><dd>${folders.fixed.map((r: string) => `<span class="mono">${esc(r)}</span>`).join('<br>') || '<span class="muted">none</span>'} <span class="small muted">(allowedRoots in factory.config.json)</span></dd>
        <dt>Outer limit</dt><dd>${folders.limit.map((r: string) => `<span class="mono">${esc(r)}</span>`).join('<br>') || '<span class="muted">not set: folders cannot be approved here</span>'} <span class="small muted">(folderLimit; Windows, program, secrets and factory folders are always refused)</span></dd></dl>
        <table><tr><th>Approved folder</th><th>By</th><th>Note</th><th>Used by</th><th></th></tr>${folders.approved.map((f: any) => `<tr><td class="mono">${esc(f.path)}${f.problem ? `<div class="small" style="color:var(--bad)">Not in force: ${esc(f.problem)}</div>` : ''}</td><td class="small">${esc(f.by)}<br>${esc(ago(f.at))}</td><td class="small">${esc(f.note ?? '')}</td><td class="small">${f.usedBy.map(esc).join(', ') || '<span class="muted">nothing</span>'}</td><td>${can('releaser') ? `<button class="btn sm danger" data-revoke="${esc(f.path)}" ${f.usedBy.length ? 'disabled title="Still used by catalog entries"' : ''}>Revoke</button>` : ''}</td></tr>`).join('') || '<tr><td colspan="5" class="muted">None approved yet.</td></tr>'}</table>
        ${can('releaser') && folders.limit.length ? `<h3 style="margin:16px 0 8px">Approve a folder</h3><div class="grid2">${field('Folder', 'fPath', '', 'full path of the application\'s own folder, e.g. D:\\Sites\\MyApp')}${field('Note', 'fNote', '', 'what it is for')}</div><button class="btn primary" id="approveFolder">Approve folder</button>` : ''}</div>` : ''}
      ${users ? `<div class="card"><h2>Users</h2><table><tr><th>Name</th><th>Role</th><th>Applications</th><th></th></tr>${users.map((u: any) => `<tr><td><b>${esc(u.name)}</b></td><td>${esc(u.role)}</td><td>${esc(u.apps.join(', '))}</td><td>${u.name === S.user?.name ? '' : `<button class="btn sm danger" data-deluser="${esc(u.name)}">Remove</button>`}</td></tr>`).join('')}</table>
        <h3 style="margin:16px 0 8px">Add or update a user</h3><div class="grid3">${field('Name', 'uName')}${select('Role', 'uRole', S.roles, 'investigator')}${field('Applications', 'uApps', '*', 'IDs, comma separated; * for all')}</div><label class="f"><span>Password <small>— at least 12 characters; leave empty to keep an existing user's password</small></span><input type="password" name="uPass" autocomplete="new-password"></label><button class="btn primary" id="saveUser">Save user</button>
        <p class="small muted">viewer reads · investigator asks and scans · developer raises change requests and approves edits, commands and skills · releaser approves publish and rollback · admin approves catalog entries and manages rules and users.</p></div>` : ''}</div>`;
    const approve = $('#approveFolder', root);
    if (approve) approve.onclick = async () => {
      const p = val(root, 'fPath').trim();
      if (!p) return toast('Give the folder path.', true);
      if (!confirm(`Let the factory read, back up and publish into\n\n${p}\n\nand everything under it? This is recorded in the audit log.`)) return;
      if (await approveFolder(p, val(root, 'fNote'))) void load();
    };
    $$('[data-revoke]', root).forEach((b) => (b.onclick = async () => {
      if (!confirm(`Revoke ${b.dataset.revoke}? The factory will refuse it again.`)) return;
      const list = await attempt(() => api('POST', '/api/folders/revoke', { path: b.dataset.revoke }), 'Revoked.');
      if (!list) return;
      S.roots = S.roots.filter((r) => r.toLowerCase() !== b.dataset.revoke!.toLowerCase());
      void load();
    }));
    const save = $('#saveUser', root);
    if (save) save.onclick = async () => {
      if (await attempt(() => api('POST', '/api/users', { name: val(root, 'uName'), role: val(root, 'uRole'), apps: val(root, 'uApps').split(',').map((x) => x.trim()).filter(Boolean), password: $<HTMLInputElement>('[name=uPass]', root).value || undefined }), 'User saved.')) void load();
    };
    $$('[data-deluser]', root).forEach((b) => (b.onclick = async () => {
      if (confirm(`Remove ${b.dataset.deluser}?`) && (await attempt(() => api('DELETE', `/api/users/${b.dataset.deluser}`), 'Removed.'))) void load();
    }));
  };
  void load();
  return () => undefined;
}
