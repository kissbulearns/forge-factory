import { attachButton, Tray, trayHtml } from './attach';
import { $, $$, ago, api, appName, attempt, can, cost, esc, ICON, isActive, md, modal, S, stateChip, toast, tokens } from './core';
import { Orb, OrbState } from './orb';
import { Listener, Voice } from './voice';

export const voice = new Voice();

const KIND_LABEL: Record<string, string> = { chat: 'Chat', inventory: 'Inventory', analyze: 'Analysis', change: 'Change', rollback: 'Rollback', operation: 'Operation' };
const STARTERS: [string, string, string][] = [
  ['What runs on this server?', 'Scan IIS and scheduled tasks, and show what is unmapped.', 'Inventory this server and tell me what runs on it, which items are in the catalog, and which are unmapped.'],
  ['Which tools do we manage?', 'Source, published folder, site, pool and task for each.', 'Which applications are in the catalog? For each, where is the source, where is it published, and which IIS site, app pool or scheduled task runs it?'],
  ['Project financials', 'Load the Financial Services App skill.', 'Use the Financial Services App skill and tell me what it covers and what still has to be verified.'],
  ['Case backlog', 'Load the Service Cloud Case Management skill.', 'Use the Service Cloud Case Management skill and tell me how you would report the ticket backlog by age.'],
];

/** The conversation view: a job's stored events replayed and then followed live. */
export class ChatView {
  private es: EventSource | undefined;
  private job: any;
  private lastSeq = 0;
  private historySeq = 0;
  private els = new Map<string, HTMLElement>();
  private items = new Map<string, any>();
  private texts = new Map<string, string>();
  private todos: any[] = [];
  private files: string[] = [];
  private orb: Orb | undefined;
  private listener: Listener | undefined;
  private poll = 0;
  private fed = new Set<string>();
  private tray: Tray | undefined;

  constructor(
    private readonly root: HTMLElement,
    private readonly jobId: string | undefined,
  ) {}

  private readonly onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape' && voice.speaking && !document.querySelector('.modal')) voice.stop();
  };

  destroy(): void {
    document.removeEventListener('keydown', this.onKey);
    this.es?.close();
    this.orb?.stop();
    clearInterval(this.poll);
    voice.cancel();
  }

  async render(): Promise<void> {
    const appOptions = S.apps.filter((a) => a.sourcePath).map((a) => `<option value="${esc(a.id)}">${esc(a.name)}${a.status === 'draft' ? ' (draft)' : ''}</option>`).join('');
    this.root.innerHTML = `<div class="chat">
      <aside class="convos"><header><a class="btn primary" href="#/chat" style="width:100%;justify-content:center">${ICON.plus} New conversation</a></header><div class="list" id="convos"></div></aside>
      <section class="thread">
        <div class="transcript" id="transcript"></div>
        <div class="composer"><div class="box">
          ${trayHtml('atts')}
          <textarea id="input" rows="1" placeholder="Ask about the server, an application, or a skill… Paste or drop screenshots and files here."></textarea>
          <div class="bar">
            <select id="app" title="Application in scope" ${this.jobId ? 'disabled' : ''}><option value="">No application</option>${appOptions}</select>
            <span class="spacer"></span>
            <span class="small faint" id="hint"></span>
            ${attachButton('attach')}
            <button class="iconbtn" id="mic" title="Dictate">${ICON.mic}</button>
            <button class="iconbtn" id="stop" title="Stop the job" hidden>${ICON.stop}</button>
            <button class="iconbtn send" id="send" title="Send (Enter)">${ICON.send}</button>
          </div>
        </div></div>
      </section>
      <aside class="side">
        <div class="orb-wrap"><canvas id="orb" width="200" height="200"></canvas><div class="orb-state" id="orbState">Ready</div><div class="orb-sub" id="orbSub"></div>
          <div class="speak-ctl" id="speakCtl" hidden><button class="btn sm" id="speakPause">${ICON.pause} Pause</button><button class="btn sm" id="speakStop" title="Stop reading (Esc)">${ICON.stop} Stop</button></div></div>
        <section><h3>Voice</h3>
          <div class="voice-row"><label class="switch"><input type="checkbox" id="voiceOn" ${voice.enabled ? 'checked' : ''}><i></i></label><span>Read replies aloud</span></div>
          <select id="voiceName"></select>
          <div class="voice-row" style="margin-top:8px"><span class="small muted">Speed</span><input type="range" id="voiceRate" min="0.7" max="1.5" step="0.05" value="${voice.rate}" style="flex:1"><button class="btn sm" id="voiceTest">Test</button></div>
          <div class="small faint" id="voiceNote"></div>
        </section>
        <section id="planBox" hidden><h3>Plan</h3><div id="plan"></div></section>
        <section id="factsBox" hidden><h3>Job</h3><dl class="kv" id="facts" style="grid-template-columns:86px 1fr"></dl></section>
        <section id="filesBox" hidden><h3>Files from this job</h3><div class="files" id="files"></div></section>
      </aside></div>`;

    this.orb = new Orb($<HTMLCanvasElement>('#orb', this.root));
    voice.onState = () => this.syncOrb();
    voice.onWord = () => this.orb?.beat();
    voice.onVoices = () => this.fillVoices();
    this.fillVoices();
    this.bind();
    void this.loadConvos();
    this.poll = window.setInterval(() => void this.loadConvos(), 5000);

    if (!this.jobId) {
      $('#transcript', this.root).innerHTML = `<div class="welcome"><h1>What shall we build or look into?</h1><p>Forge works from the application catalog, the server inventory and the skills library. It never changes a published application without an approval you can see.</p><div class="starters">${STARTERS.map(([t, s], i) => `<div class="starter" data-starter="${i}" tabindex="0"><b>${esc(t)}</b><span>${esc(s)}</span></div>`).join('')}</div></div>`;
      $$('[data-starter]', this.root).forEach((el) => (el.onclick = () => void this.send(STARTERS[Number(el.dataset.starter)][2])));
      $<HTMLTextAreaElement>('#input', this.root).focus();
      return;
    }
    const info = await attempt(() => api('GET', `/api/jobs/${this.jobId}`));
    if (!info) {
      $('#transcript', this.root).innerHTML = '<div class="empty">This job does not exist, or you may not see it.</div>';
      return;
    }
    this.historySeq = info.lastSeq ?? 0;
    this.files = info.files;
    this.setJob(info.job);
    $<HTMLSelectElement>('#app', this.root).value = info.job.appId ?? '';
    this.es = new EventSource(`/api/jobs/${this.jobId}/events?after=0`);
    this.es.onmessage = (m) => this.onEvent(JSON.parse(m.data));
  }

  private bind(): void {
    const input = $<HTMLTextAreaElement>('#input', this.root);
    const grow = () => {
      input.style.height = 'auto';
      input.style.height = `${Math.min(200, input.scrollHeight)}px`;
    };
    input.addEventListener('input', grow);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        void this.send(input.value);
      }
    });
    $('#send', this.root).onclick = () => void this.send(input.value);
    this.tray = new Tray($('#atts', this.root), $('.composer .box', this.root), input);
    $('#attach', this.root).onclick = () => this.tray!.open();
    $('#stop', this.root).onclick = () => void attempt(() => api('POST', `/api/jobs/${this.jobId}/cancel`, {}), 'Stopping the job…');
    $<HTMLInputElement>('#voiceOn', this.root).onchange = (e) => voice.setEnabled((e.target as HTMLInputElement).checked);
    $<HTMLSelectElement>('#voiceName', this.root).onchange = (e) => voice.setVoice((e.target as HTMLSelectElement).value);
    $<HTMLInputElement>('#voiceRate', this.root).onchange = (e) => voice.setRate(Number((e.target as HTMLInputElement).value));
    $('#speakPause', this.root).onclick = () => (voice.paused ? voice.resume() : voice.pause());
    $('#speakStop', this.root).onclick = () => voice.stop();
    document.addEventListener('keydown', this.onKey);
    $('#voiceTest', this.root).onclick = () => {
      voice.cancel();
      voice.say('This is Forge. I read my answers aloud with the voice you picked.');
    };
    this.listener = new Listener({
      text: (text, final) => {
        input.value = text;
        grow();
        this.orb?.beat(0.6);
        if (final && text.trim()) void this.send(text);
      },
      state: () => {
        $('#mic', this.root).classList.toggle('live', !!this.listener?.active);
        this.syncOrb();
      },
    });
    const mic = $<HTMLButtonElement>('#mic', this.root);
    if (!this.listener.supported) {
      mic.disabled = true;
      mic.title = 'This browser has no speech recognition.';
    } else {
      mic.title = 'Dictate. Your browser sends the audio to its vendor\'s speech service.';
      mic.onclick = () => {
        voice.cancel();
        this.listener!.toggle();
      };
    }
    $('#transcript', this.root).addEventListener('click', (e) => void this.onClick(e));
    $('#files', this.root).addEventListener('click', (e) => {
      const a = (e.target as HTMLElement).closest<HTMLElement>('[data-file]');
      if (a) void this.openFile(a.dataset.file!);
    });
  }

  private fillVoices(): void {
    const sel = $<HTMLSelectElement>('#voiceName', this.root);
    if (!sel) return;
    const all = voice.voices();
    sel.innerHTML = all.length ? all.map((v) => `<option value="${esc(v.name)}" ${v.name === voice.voiceName ? 'selected' : ''}>${esc(v.name)} — ${esc(v.lang)}${v.localService ? '' : ' (online)'}</option>`).join('') : '<option>No voices found</option>';
    $('#voiceNote', this.root).textContent = !voice.supported ? 'This browser cannot speak.' : all.length ? `${all.length} voices. Natural voices are listed first. Voices marked (online) are generated over the network and can start late on a slow connection; the others run on this computer and start at once.` : 'The browser has not reported any voices yet.';
  }

  private async loadConvos(): Promise<void> {
    const jobs = await api('GET', '/api/jobs').catch(() => undefined);
    const box = $('#convos', this.root);
    if (!jobs || !box) return;
    box.innerHTML = jobs.length
      ? jobs.map((j: any) => `<a class="convo ${j.id === this.jobId ? 'on' : ''}" href="#/chat/${esc(j.id)}"><b>${esc(j.title || 'Untitled')}</b><span><i class="dot ${j.state === 'waiting_for_approval' ? 'bad' : isActive(j.state) ? 'ok' : ''}"></i>${esc(KIND_LABEL[j.kind] ?? j.kind)}${j.appId ? ` · ${esc(appName(j.appId))}` : ''} · ${esc(ago(j.updatedAt))}</span></a>`).join('')
      : '<div class="small faint" style="padding:10px">No conversations yet.</div>';
  }

  private async send(text: string): Promise<void> {
    const att = this.tray?.payload() ?? {};
    const t = text.trim() || (att.images || att.files ? 'Please look at the attachment(s).' : '');
    if (!t) return;
    if (this.tray?.loading) return toast('Still reading an attachment. Send again in a moment.', true);
    const input = $<HTMLTextAreaElement>('#input', this.root);
    voice.cancel();
    if (!this.jobId) {
      const job = await attempt(() => api('POST', '/api/jobs', { kind: 'chat', prompt: t, ...att, appId: $<HTMLSelectElement>('#app', this.root).value || undefined, mode: can('developer') ? 'agent' : 'ask', idempotencyKey: `${Date.now()}-${Math.random()}` }));
      if (job) location.hash = `#/chat/${job.id}`;
      return;
    }
    const ok = await attempt(() => api('POST', `/api/jobs/${this.jobId}/messages`, { text: t, ...att }));
    if (ok) {
      input.value = '';
      input.style.height = 'auto';
      this.tray?.clear();
      this.progress('Queued…');
    }
  }

  // ---- Events ----

  private onEvent(e: any): void {
    if (e.seq <= this.lastSeq) return;
    this.lastSeq = e.seq;
    const live = e.seq > this.historySeq;
    const box = $('#transcript', this.root);
    const stick = box.scrollHeight - box.scrollTop - box.clientHeight < 140;
    if (e.t === 'item') this.upsert(e.item, live);
    else if (e.t === 'delta') {
      const text = (this.texts.get(e.id) ?? '') + e.text;
      this.texts.set(e.id, text);
      const el = this.els.get(e.id);
      if (el) $('.md', el).innerHTML = md(text);
      if (live) {
        this.fed.add(e.id);
        voice.feed(e.id, e.text);
      }
    } else if (e.t === 'todos') {
      this.todos = e.todos;
      this.renderPlan();
    } else if (e.t === 'job') this.setJob(e.job);
    else if (e.t === 'progress') this.progress(e.text);
    else if (e.t === 'stage') this.stage(e);
    if (stick) box.scrollTop = box.scrollHeight;
  }

  private place(id: string, el: HTMLElement): void {
    const old = this.els.get(id);
    this.clearProgress();
    if (old) old.replaceWith(el);
    else $('#transcript', this.root).append(el);
    this.els.set(id, el);
  }

  private upsert(item: any, live: boolean): void {
    this.items.set(item.id, item);
    const el = document.createElement('div');
    if (item.kind === 'user') {
      el.className = 'msg user';
      const imgs = (item.images ?? []).filter((u: string) => /^data:image\/(png|jpeg|gif|webp);base64,/.test(u));
      el.innerHTML = `<div>${esc(item.text)}</div>${imgs.length || item.files?.length ? `<div class="msg-atts">${imgs.map((u: string) => `<img src="${esc(u)}" alt="attached image" data-zoom>`).join('')}${(item.files ?? []).map((f: string) => `<a href="javascript:void 0" class="att" data-file="${esc(f)}">${ICON.file}<span class="name">${esc(f.replace(/^attachment-\d+-\d+-/, ''))}</span></a>`).join('')}</div>` : ''}`;
      el.querySelectorAll<HTMLElement>('[data-file]').forEach((a) => (a.onclick = () => void this.openFile(a.dataset.file!)));
      el.querySelectorAll<HTMLImageElement>('[data-zoom]').forEach((img) => (img.onclick = () => modal('Attached image', `<img src="${esc(img.src)}" alt="" style="max-width:100%;height:auto;display:block;margin:auto">`)));
    } else if (item.kind === 'assistant') {
      if (!item.streaming) this.texts.set(item.id, item.text);
      el.className = 'msg';
      el.innerHTML = `<div class="md ${item.streaming ? 'cursor' : ''}">${md(this.texts.get(item.id) ?? item.text ?? '')}</div>`;
      if (live && !item.streaming) {
        voice.finish(item.id, item.text);
        this.fed.delete(item.id);
      }
    } else if (item.kind === 'notice') {
      el.className = `notice ${esc(item.level)}`;
      el.textContent = item.text;
    } else {
      this.place(item.id, this.toolEl(item, this.els.get(item.id)));
      if (live && item.status === 'approval' && voice.enabled) voice.say(`I need your approval. ${item.title}.`);
      return;
    }
    this.place(item.id, el);
  }

  private toolEl(item: any, previous?: HTMLElement): HTMLElement {
    const approval = item.status === 'approval';
    const el = document.createElement(approval ? 'div' : 'details');
    el.className = `tool ${approval ? 'approval' : ''} ${approval && item.danger ? 'danger' : ''}`;
    if (!approval && previous instanceof HTMLDetailsElement && previous.open) (el as HTMLDetailsElement).open = true;
    const glyph = { running: '', done: '✓', error: '✕', rejected: '⊘', approval: '!' }[item.status as string] ?? '';
    const out = String(item.output ?? '');
    const firstLine = out.split('\n')[0];
    const brief = item.progress || (item.status !== 'running' && firstLine.length <= 70 && !out.includes('\n') ? firstLine : '');
    const rich = ['publish', 'rollback', 'input', 'runtime'].includes(item.approvalKind ?? item.name);
    const body = `${out ? (rich ? `<div class="md">${md(out)}</div>` : `<pre>${esc(out)}</pre>`) : ''}${item.diff ? `<pre class="diff">${item.diff.split('\n').map((l: string) => `<span class="${l.startsWith('+') ? 'add' : l.startsWith('-') ? 'del' : l.startsWith('@@') ? 'hunk' : ''}">${esc(l)}</span>`).join('\n')}</pre>` : ''}`;
    const head = `<span class="ico ${esc(item.status)}">${glyph}</span><span class="title">${esc(item.title)}</span><span class="detail">${esc(item.detail ?? '')}</span>${brief ? `<span class="brief">${esc(brief)}</span>` : ''}`;
    if (!approval) {
      el.innerHTML = `<summary>${head}</summary>${body ? `<div class="body">${body}</div>` : ''}`;
      return el;
    }
    const needs = item.needsRole ?? 'developer';
    const allowed = can(needs);
    const isInput = item.approvalKind === 'input';
    el.innerHTML = `<div class="head">${head}</div>${body ? `<div class="body">${body}</div>` : ''}
      <div class="approve" data-approval="${esc(item.id)}">
        <div class="why">${item.reason ? `${esc(item.reason)} · ` : ''}Needs the <b>${esc(needs)}</b> role${allowed ? '' : ` — you are signed in as ${esc(S.user?.role)}, so someone else must answer`}.</div>
        ${isInput ? '<textarea rows="2" placeholder="Your answer"></textarea>' : '<input type="text" placeholder="Optional note for the agent or the record">'}
        <button class="btn primary sm" data-decision="approve" ${allowed ? '' : 'disabled'}>${isInput ? 'Send answer' : item.approvalKind === 'publish' ? 'Approve publish' : item.approvalKind === 'rollback' ? 'Approve rollback' : 'Approve'}</button>
        ${item.canAlways ? `<button class="btn sm" data-decision="always" ${allowed ? '' : 'disabled'}>Always in this job</button>` : ''}
        <button class="btn danger sm" data-decision="reject" ${allowed ? '' : 'disabled'}>Reject</button>
      </div>`;
    return el;
  }

  private async onClick(e: Event): Promise<void> {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-decision]');
    if (!btn) return;
    const box = btn.closest<HTMLElement>('[data-approval]')!;
    const field = $<HTMLInputElement | HTMLTextAreaElement>('input, textarea', box);
    const feedback = field?.value.trim();
    if (field instanceof HTMLTextAreaElement && btn.dataset.decision === 'approve' && !feedback) {
      field.focus();
      return;
    }
    $$<HTMLButtonElement>('button', box).forEach((b) => (b.disabled = true));
    const ok = await attempt(() => api('POST', `/api/jobs/${this.jobId}/approvals/${box.dataset.approval}`, { decision: btn.dataset.decision, feedback: feedback || undefined }));
    if (!ok) $$<HTMLButtonElement>('button', box).forEach((b) => (b.disabled = false));
  }

  private stage(e: any): void {
    const el = document.createElement('div');
    const mark = { passed: '✓', failed: '✕', changes: '↺', skipped: '–' }[e.status as string];
    if (e.status === 'started') {
      el.className = 'stage-line';
      el.textContent = `${e.stage}${e.round && ['build', 'gate', 'review'].includes(e.stage) ? ` · round ${e.round}` : ''}`;
    } else {
      el.className = 'stage-line sub';
      el.textContent = `${mark} ${e.stage} ${e.status}${e.summary ? ` — ${e.summary}` : ''}`;
    }
    this.clearProgress();
    $('#transcript', this.root).append(el);
    if (e.status !== 'started') void api('GET', `/api/jobs/${this.jobId}`).then((info) => {
      this.files = info.files;
      this.renderFiles();
    }).catch(() => undefined);
  }

  private progress(text: string): void {
    this.clearProgress();
    const el = document.createElement('div');
    el.className = 'progress';
    el.id = 'progress';
    el.innerHTML = `<span class="tool" style="border:0;margin:0;background:none"><span class="ico running"></span></span>${esc(text)}`;
    $('#transcript', this.root).append(el);
    $('#orbSub', this.root).textContent = text;
  }

  private clearProgress(): void {
    const p = $('#progress', this.root);
    if (p?.parentNode) p.parentNode.removeChild(p);
  }

  private setJob(job: any): void {
    const was = this.job?.state;
    this.job = job;
    const active = isActive(job.state);
    if (!active) this.clearProgress();
    $('#stop', this.root).hidden = !active;
    const input = $<HTMLTextAreaElement>('#input', this.root);
    const closed = job.kind === 'inventory' || job.kind === 'rollback' || job.kind === 'operation' || (job.kind === 'change' && active);
    input.disabled = closed;
    $<HTMLButtonElement>('#send', this.root).disabled = closed;
    input.placeholder = job.kind === 'change' ? (active ? 'The change is in the pipeline. Answer its approval cards above.' : 'Send direction to run another build round…') : closed ? 'This job takes no follow-up. Start a new conversation.' : 'Follow up…';
    $('#hint', this.root).textContent = job.kind === 'chat' && job.appId ? 'Read-only on the source. Changes go through a change request.' : '';
    $('#factsBox', this.root).hidden = false;
    $('#facts', this.root).innerHTML = [
      ['State', stateChip(job.state)],
      ['Kind', esc(KIND_LABEL[job.kind] ?? job.kind)],
      job.appId ? ['Application', `<a href="#/catalog/${esc(job.appId)}">${esc(appName(job.appId))}</a>`] : null,
      job.stage ? ['Stage', `${esc(job.stage)}${job.round ? ` · round ${job.round}` : ''}`] : null,
      job.risk ? ['Risk', esc(job.risk)] : null,
      job.requirementId ? ['Requirement', esc(job.requirementId)] : null,
      job.model ? ['Model', esc(job.model)] : null,
      ['Tokens', `${tokens(job.usage?.input ?? 0)} in · ${tokens(job.usage?.output ?? 0)} out${cost(job) ? ` · ${cost(job)}` : ''}`],
      job.backupId ? ['Backup', `<span class="mono">${esc(job.backupId)}</span>`] : null,
      ['Owner', esc(job.owner)],
      ['Job ID', `<span class="mono">${esc(job.id)}</span>`],
      job.error ? ['Error', `<span style="color:var(--bad)">${esc(job.error)}</span>`] : null,
    ].filter(Boolean).map((r) => `<dt>${r![0]}</dt><dd>${r![1]}</dd>`).join('');
    this.renderFiles();
    this.syncOrb();
    if (was && was !== job.state && job.state === 'failed' && voice.enabled) voice.say('The job failed. The reason is on screen.');
  }

  private renderPlan(): void {
    $('#planBox', this.root).hidden = !this.todos.length;
    $('#plan', this.root).innerHTML = this.todos.map((t) => `<div class="todo ${esc(t.status)}"><span class="box"></span><span>${esc(t.content)}</span></div>`).join('');
  }

  private renderFiles(): void {
    $('#filesBox', this.root).hidden = !this.files.length;
    $('#files', this.root).innerHTML = this.files.map((f) => `<a href="javascript:void 0" data-file="${esc(f)}">${esc(f)}</a>`).join('');
  }

  private async openFile(name: string): Promise<void> {
    const f = await attempt(() => api('GET', `/api/jobs/${this.jobId}/files/${encodeURIComponent(name)}`));
    if (f) modal(name, name.endsWith('.md') ? `<div class="md">${md(f.text)}</div>` : `<pre style="white-space:pre-wrap;word-break:break-word;margin:0">${esc(f.text)}</pre>`);
  }

  private syncOrb(): void {
    let state: OrbState = 'idle';
    let label = 'Ready';
    const s = this.job?.state;
    if (this.listener?.active) [state, label] = ['listening', 'Listening'];
    else if (voice.speaking) [state, label] = voice.paused ? ['idle', 'Paused'] : ['speaking', 'Speaking'];
    else if (s === 'waiting_for_approval') [state, label] = ['waiting', 'Waiting for you'];
    else if (s === 'running' || s === 'queued' || s === 'waiting_for_retry') [state, label] = ['thinking', s === 'queued' ? 'Queued' : 'Working'];
    else if (s === 'failed') label = 'Stopped on an error';
    this.orb?.set(state);
    const ctl = $('#speakCtl', this.root);
    if (ctl) {
      ctl.hidden = !voice.speaking;
      $('#speakPause', this.root).innerHTML = voice.paused ? `${ICON.play} Resume` : `${ICON.pause} Pause`;
    }
    const el = $('#orbState', this.root);
    if (el) el.textContent = label;
    if (state !== 'thinking') $('#orbSub', this.root).textContent = this.job?.step ?? '';
  }
}
