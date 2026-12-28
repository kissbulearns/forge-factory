import DOMPurify from 'dompurify';
import { marked } from 'marked';

export const S = {
  user: null as null | { name: string; role: string; apps: string[] },
  csrf: '',
  flags: { demo: false, insecureHttp: false, needsSetup: false },
  orgs: [] as string[],
  roots: [] as string[],
  newApps: false,
  portRange: null as null | [number, number],
  roles: ['viewer', 'investigator', 'developer', 'releaser', 'admin'],
  apps: [] as any[],
};

export const esc = (s: unknown): string => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
export const md = (text: string): string => DOMPurify.sanitize(marked.parse(text || '', { gfm: true, async: false }) as string, { FORBID_TAGS: ['style', 'form', 'input', 'button', 'iframe'], FORBID_ATTR: ['style'] });
export const can = (role: string): boolean => !!S.user && S.roles.indexOf(S.user.role) >= S.roles.indexOf(role);
export const $ = <T extends HTMLElement = HTMLElement>(sel: string, root: ParentNode = document): T => root.querySelector(sel) as T;
export const $$ = <T extends HTMLElement = HTMLElement>(sel: string, root: ParentNode = document): T[] => [...root.querySelectorAll(sel)] as T[];

export async function api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(method !== 'GET' ? { 'X-Forge-CSRF': S.csrf } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let data: any = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (res.status === 401 && S.user) {
    S.user = null;
    location.reload();
  }
  if (!res.ok) throw new Error(data?.error || `Request failed (${res.status}).`);
  return data as T;
}

export function toast(text: string, bad = false): void {
  let box = $('.toasts');
  if (!box) {
    box = document.createElement('div');
    box.className = 'toasts';
    document.body.append(box);
  }
  const t = document.createElement('div');
  t.className = `toast${bad ? ' bad' : ''}`;
  t.textContent = text;
  box.append(t);
  setTimeout(() => box.removeChild(t), bad ? 8000 : 4000);
}

/** Runs an action and shows its error as a toast instead of losing it. */
export async function attempt<T>(fn: () => Promise<T>, okText?: string): Promise<T | undefined> {
  try {
    const out = await fn();
    if (okText) toast(okText);
    return out;
  } catch (e) {
    toast((e as Error).message, true);
    return undefined;
  }
}

export function modal(title: string, content: string, footer = ''): { el: HTMLElement; close: () => void } {
  const el = document.createElement('div');
  el.className = 'modal';
  el.innerHTML = `<div class="sheet" role="dialog" aria-modal="true"><header><h2>${esc(title)}</h2><button class="btn ghost sm" data-close>Close</button></header><div class="content">${content}</div>${footer ? `<footer>${footer}</footer>` : ''}</div>`;
  const close = () => {
    if (el.parentNode) el.parentNode.removeChild(el);
    document.removeEventListener('keydown', onKey);
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') close();
  };
  el.addEventListener('mousedown', (e) => {
    if (e.target === el) close();
  });
  $('[data-close]', el).onclick = close;
  document.addEventListener('keydown', onKey);
  document.body.append(el);
  return { el, close };
}

export function ago(iso?: string): string {
  if (!iso) return '';
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}

export const when = (iso?: string): string => (iso ? new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '—');

const STATE_CLASS: Record<string, string> = { queued: '', running: 'ember', waiting_for_approval: 'warn', waiting_for_retry: 'warn', succeeded: 'ok', failed: 'bad', cancelled: '', rollback_required: 'bad', rolled_back: 'info' };
const STATE_LABEL: Record<string, string> = { queued: 'Queued', running: 'Running', waiting_for_approval: 'Needs approval', waiting_for_retry: 'Retrying', succeeded: 'Done', failed: 'Failed', cancelled: 'Stopped', rollback_required: 'Rollback needed', rolled_back: 'Rolled back' };
export const stateChip = (state: string): string => `<span class="chip ${STATE_CLASS[state] ?? ''}">${STATE_LABEL[state] ?? esc(state)}</span>`;
export const isActive = (state: string): boolean => ['queued', 'running', 'waiting_for_approval', 'waiting_for_retry'].includes(state);
export const appName = (id?: string): string => S.apps.find((a) => a.id === id)?.name ?? id ?? '';
export const cost = (j: any): string => (typeof j.costUsd === 'number' ? `$${j.costUsd.toFixed(j.costUsd < 1 ? 3 : 2)}` : '');
export const tokens = (n: number): string => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));

const svg = (d: string): string => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
export const ICON = {
  chat: svg('<path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z"/>'),
  factory: svg('<path d="M3 21V10l6 4V10l6 4V4h6v17z"/><path d="M8 17h2M13 17h2"/>'),
  server: svg('<rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 7.5h.01M7 16.5h.01"/>'),
  apps: svg('<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>'),
  skill: svg('<path d="M4 5a2 2 0 0 1 2-2h13v16H6a2 2 0 0 0-2 2z"/><path d="M8 7h7M8 11h5"/>'),
  rules: svg('<path d="M12 3l8 3v6c0 4.5-3.2 8-8 9-4.8-1-8-4.5-8-9V6z"/><path d="M9 12l2 2 4-4"/>'),
  audit: svg('<path d="M6 3h9l4 4v14H6z"/><path d="M14 3v5h5M9 13h6M9 17h6"/>'),
  settings: svg('<circle cx="12" cy="12" r="3"/><path d="M19 12a7 7 0 0 0-.1-1.2l2-1.5-2-3.4-2.3.9a7 7 0 0 0-2-1.2L14.2 3h-4l-.4 2.6a7 7 0 0 0-2 1.2l-2.3-.9-2 3.4 2 1.5a7 7 0 0 0 0 2.4l-2 1.5 2 3.4 2.3-.9a7 7 0 0 0 2 1.2l.4 2.6h4l.4-2.6a7 7 0 0 0 2-1.2l2.3.9 2-3.4-2-1.5c.1-.4.1-.8.1-1.2z"/>'),
  send: svg('<path d="M5 12h14M13 6l6 6-6 6"/>'),
  mic: svg('<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/>'),
  stop: svg('<rect x="7" y="7" width="10" height="10" rx="2"/>'),
  clip: svg('<path d="M20 11.5l-7.8 7.8a5 5 0 0 1-7.1-7.1l8.5-8.5a3.3 3.3 0 0 1 4.7 4.7l-8.5 8.5a1.7 1.7 0 0 1-2.4-2.4l7.8-7.8"/>'),
  file: svg('<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5M9 13h6M9 17h6"/>'),
  pause: svg('<rect x="7" y="6" width="3.5" height="12" rx="1"/><rect x="13.5" y="6" width="3.5" height="12" rx="1"/>'),
  play: svg('<path d="M8 5.5v13l10-6.5z"/>'),
  plus: svg('<path d="M12 5v14M5 12h14"/>'),
  scan: svg('<path d="M4 8V5a1 1 0 0 1 1-1h3M16 4h3a1 1 0 0 1 1 1v3M20 16v3a1 1 0 0 1-1 1h-3M8 20H5a1 1 0 0 1-1-1v-3M4 12h16"/>'),
  logo: '<svg viewBox="0 0 32 32" aria-hidden="true"><defs><linearGradient id="lg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#ffb347"/><stop offset="1" stop-color="#ff7a2f"/></linearGradient></defs><rect width="32" height="32" rx="9" fill="url(#lg)"/><path d="M8 22.5h16l-2.2-5.5H10.2zM11.5 15h9l3.5-6H8z" fill="#1d1206"/></svg>',
};
