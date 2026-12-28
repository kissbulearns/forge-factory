import { ChatView } from './chat';
import { $, api, can, esc, ICON, S } from './core';
import { Orb } from './orb';
import { auditView, catalogView, factoryView, inventoryView, refreshApps, rulesView, settingsView, skillsView } from './views';

const app = document.getElementById('app')!;
let cleanup: () => void = () => undefined;
let healthTimer = 0;

const theme = {
  get: (): string => {
    try {
      return localStorage.getItem('forge.theme') ?? 'dark';
    } catch {
      return 'dark';
    }
  },
  apply(t: string): void {
    document.documentElement.dataset.theme = t;
    try {
      localStorage.setItem('forge.theme', t);
    } catch {
      // Private window: the choice lasts for this page only.
    }
  },
};
theme.apply(theme.get());

async function boot(): Promise<void> {
  const s = await api('GET', '/api/session').catch(() => ({ user: null, flags: S.flags }));
  S.flags = s.flags ?? S.flags;
  if (!s.user) return login();
  S.user = s.user;
  S.csrf = s.csrf;
  S.orgs = s.salesforceOrgs ?? [];
  S.roots = s.allowedRoots ?? [];
  S.newApps = !!s.newApps;
  S.portRange = s.portRange ?? null;
  S.roles = s.roles ?? S.roles;
  await refreshApps();
  shell();
  window.addEventListener('hashchange', route);
  route();
}

function login(): void {
  const setup = S.flags.needsSetup;
  app.innerHTML = `<div class="login"><form class="box" autocomplete="on">
    <canvas id="orb" width="150" height="150" style="width:150px;height:150px"></canvas>
    <h1>Forge Factory</h1><p>${setup ? 'First run: create the administrator.' : 'Sign in to the control plane.'}</p>
    ${S.flags.insecureHttp ? '<div class="note warn">This connection is plain HTTP. Do not use a password you use anywhere else.</div>' : ''}
    ${setup ? '<label class="f"><span>Setup token <small>— printed in the console of the factory process</small></span><input type="text" name="token" autocomplete="off" required></label>' : ''}
    <label class="f"><span>User name</span><input type="text" name="name" autocomplete="username" required autofocus></label>
    <label class="f"><span>Password${setup ? ' <small>— at least 12 characters</small>' : ''}</span><input type="password" name="password" autocomplete="${setup ? 'new-password' : 'current-password'}" required></label>
    <div class="error" id="err"></div><button class="btn primary">${setup ? 'Create administrator' : 'Sign in'}</button></form></div>`;
  const orb = new Orb($<HTMLCanvasElement>('#orb'));
  const form = $<HTMLFormElement>('form');
  form.onsubmit = async (e) => {
    e.preventDefault();
    const f = new FormData(form);
    const body = { name: f.get('name'), password: f.get('password'), token: f.get('token') };
    try {
      if (setup) await api('POST', '/api/setup', body);
      await api('POST', '/api/login', body);
      orb.stop();
      location.reload();
    } catch (err) {
      $('#err').textContent = (err as Error).message;
    }
  };
}

const NAV: [string, string, string, string?][] = [
  ['chat', 'Chat', ICON.chat],
  ['factory', 'Factory', ICON.factory],
  ['inventory', 'Inventory', ICON.server],
  ['catalog', 'Catalog', ICON.apps],
  ['skills', 'Skills', ICON.skill],
  ['rules', 'Rules', ICON.rules],
  ['audit', 'Audit', ICON.audit, 'admin'],
  ['settings', 'Settings', ICON.settings],
];

function shell(): void {
  const banners = [S.flags.demo ? '<span>DEMO MODE — scripted model and sample server data. Nothing here is a real answer.</span>' : '', S.flags.insecureHttp ? '<span>Plain HTTP — passwords and sessions are not protected on the network.</span>' : ''].filter(Boolean);
  app.innerHTML = `<div class="shell">
    ${banners.length ? `<div class="banner ${S.flags.demo ? 'demo' : ''}">${banners.join('')}</div>` : ''}
    <nav class="rail"><div class="brand">${ICON.logo}<div><b>Forge Factory</b><span>software factory</span></div></div>
      <div class="nav">${NAV.filter((n) => !n[3] || can(n[3])).map(([id, label, icon]) => `<a href="#/${id}" data-nav="${id}">${icon}<span>${label}</span>${id === 'chat' ? '<span class="count" id="pending" hidden></span>' : ''}</a>`).join('')}</div>
      <div class="rail-foot"><div class="row"><i class="dot" id="workerDot"></i><span id="workerText">Worker…</span></div>
        <div class="row"><span style="flex:1">${esc(S.user!.name)} · ${esc(S.user!.role)}</span></div>
        <div class="row"><button class="btn ghost sm" id="themeBtn">Theme</button><button class="btn ghost sm" id="logout">Sign out</button></div></div></nav>
    <main class="main" id="view"></main></div>`;
  $('#themeBtn').onclick = () => theme.apply(theme.get() === 'dark' ? 'light' : 'dark');
  $('#logout').onclick = async () => {
    await api('POST', '/api/logout', {}).catch(() => undefined);
    location.reload();
  };
  const health = async () => {
    const [h, jobs] = await Promise.all([api('GET', '/api/health'), api('GET', '/api/jobs')]).catch(() => [undefined, undefined]);
    const dot = $('#workerDot');
    if (!dot) return;
    dot.className = `dot ${h?.worker.alive ? 'ok' : 'bad'}`;
    $('#workerText').textContent = h?.worker.alive ? `Worker up · ${h.worker.running} running` : 'Worker not responding';
    const waiting = (jobs ?? []).filter((j: any) => j.state === 'waiting_for_approval').length;
    const badge = $('#pending');
    badge.hidden = !waiting;
    badge.textContent = String(waiting);
    badge.title = `${waiting} job(s) waiting for an approval`;
  };
  void health();
  clearInterval(healthTimer);
  healthTimer = window.setInterval(health, 5000);
}

function route(): void {
  cleanup();
  const [, view = 'chat', arg] = location.hash.split('/');
  const root = $('#view');
  document.querySelectorAll('[data-nav]').forEach((a) => a.classList.toggle('on', (a as HTMLElement).dataset.nav === view));
  root.innerHTML = '';
  if (view === 'factory') cleanup = factoryView(root);
  else if (view === 'inventory') cleanup = inventoryView(root);
  else if (view === 'catalog') cleanup = catalogView(root, arg);
  else if (view === 'skills') cleanup = skillsView(root, arg);
  else if (view === 'rules') cleanup = rulesView(root, arg);
  else if (view === 'audit') cleanup = auditView(root);
  else if (view === 'settings') cleanup = settingsView(root);
  else {
    const chat = new ChatView(root, arg);
    void chat.render();
    cleanup = () => chat.destroy();
  }
}

void boot();
