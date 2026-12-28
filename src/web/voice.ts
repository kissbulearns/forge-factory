/**
 * Talkback with the voices installed on the laptop, through the browser's speech synthesis. Nothing
 * is sent to the factory server for this: the browser speaks the text it already has.
 */
const store = {
  get: (k: string, d: string): string => {
    try {
      return localStorage.getItem(`forge.${k}`) ?? d;
    } catch {
      return d;
    }
  },
  set: (k: string, v: string): void => {
    try {
      localStorage.setItem(`forge.${k}`, v);
    } catch {
      // Private window: the setting lasts for this page only.
    }
  },
};

/** Turns markdown into something worth saying aloud: no code, tables, links or symbols. */
export function speakable(md: string): string {
  return md
    .replace(/```[\s\S]*?(```|$)/g, ' ')
    .replace(/^\s*\|.*$/gm, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/[*_~]{1,3}/g, '')
    .replace(/https?:\/\/\S+/g, 'a link')
    .replace(/\b[A-Za-z]:\\[^\s,;]+|(?:\/[\w.-]+){3,}/g, 'a path')
    .replace(/\b[a-f0-9]{16,}\b/gi, 'a hash')
    .replace(/\s+/g, ' ')
    .trim();
}

export class Voice {
  enabled = store.get('voice.on', '1') === '1';
  rate = Number(store.get('voice.rate', '1')) || 1;
  voiceName = store.get('voice.name', '');
  readonly supported = typeof speechSynthesis !== 'undefined';
  speaking = false;
  onState: (speaking: boolean) => void = () => undefined;
  onWord: () => void = () => undefined;
  onVoices: () => void = () => undefined;
  private buffers = new Map<string, { text: string; said: number; spoken: number }>();
  private queue = 0;
  /** Characters spoken per reply before stopping; a long report belongs on screen. */
  private readonly cap = 650;

  constructor() {
    if (!this.supported) return;
    speechSynthesis.addEventListener?.('voiceschanged', () => this.onVoices());
  }

  voices(): SpeechSynthesisVoice[] {
    if (!this.supported) return [];
    const all = speechSynthesis.getVoices();
    const lang = (navigator.language || 'en').slice(0, 2);
    const score = (v: SpeechSynthesisVoice) => (v.lang.startsWith(lang) ? 0 : 2) + (/natural|neural|online/i.test(v.name) ? 0 : 1);
    return [...all].sort((a, b) => score(a) - score(b) || a.name.localeCompare(b.name));
  }

  private pick(): SpeechSynthesisVoice | undefined {
    const all = this.voices();
    return all.find((v) => v.name === this.voiceName) ?? all[0];
  }

  setEnabled(on: boolean): void {
    this.enabled = on;
    store.set('voice.on', on ? '1' : '0');
    if (!on) this.cancel();
  }

  setVoice(name: string): void {
    this.voiceName = name;
    store.set('voice.name', name);
  }

  setRate(rate: number): void {
    this.rate = rate;
    store.set('voice.rate', String(rate));
  }

  cancel(): void {
    this.buffers.clear();
    this.queue = 0;
    this.paused = false;
    if (this.supported) {
      // Cancelling while paused leaves Chrome and Edge paused, and every later reply would queue silently.
      if (speechSynthesis.paused) speechSynthesis.resume();
      speechSynthesis.cancel();
    }
    if (this.speaking) {
      this.speaking = false;
      this.onState(false);
    }
  }

  paused = false;

  /** Pauses mid-sentence; resume() carries on from there. Some online voices ignore pause, so Stop is always offered too. */
  pause(): void {
    if (!this.supported || !this.speaking || this.paused) return;
    speechSynthesis.pause();
    this.paused = true;
    this.onState(true);
  }

  resume(): void {
    if (!this.supported || !this.paused) return;
    speechSynthesis.resume();
    this.paused = false;
    this.onState(true);
  }

  /** Stops this reply for good: what is queued is dropped, and the rest of a streaming reply is not spoken either. */
  stop(): void {
    this.muted = new Set([...this.muted, ...this.buffers.keys()]);
    this.cancel();
  }

  private muted = new Set<string>();

  /** Streamed text for one reply. Complete sentences are spoken as they arrive. */
  feed(id: string, delta: string): void {
    if (!this.enabled || !this.supported || this.muted.has(id)) return;
    const b = this.buffers.get(id) ?? { text: '', said: 0, spoken: 0 };
    b.text += delta;
    this.buffers.set(id, b);
    this.drain(b, false);
  }

  /** The reply is complete. Speaks whatever is left (or all of it, if nothing was streamed). */
  finish(id: string, full: string): void {
    if (!this.enabled || !this.supported || this.muted.has(id)) return;
    const b = this.buffers.get(id) ?? { text: '', said: 0, spoken: 0 };
    b.text = full;
    this.drain(b, true);
    this.buffers.delete(id);
  }

  private drain(b: { text: string; said: number; spoken: number }, final: boolean): void {
    // An unclosed code fence means we are inside code: wait for it to close.
    if (!final && (b.text.match(/```/g)?.length ?? 0) % 2 === 1) return;
    const clean = speakable(b.text);
    let rest = clean.slice(b.said);
    for (;;) {
      if (b.spoken >= this.cap) return;
      const m = /^(.+?[.!?:])(\s+|$)/.exec(rest);
      let sentence: string;
      if (m && (m[2] || final)) sentence = m[1];
      else if (final && rest.trim()) sentence = rest;
      else return;
      b.said += sentence.length + (m?.[2]?.length ?? 0);
      rest = clean.slice(b.said);
      if (sentence.trim().length > 1) {
        b.spoken += sentence.length;
        this.say(b.spoken >= this.cap && rest.trim() ? `${sentence} The rest is on screen.` : sentence);
      }
    }
  }

  say(text: string): void {
    if (!this.supported || !text.trim()) return;
    const u = new SpeechSynthesisUtterance(text);
    const v = this.pick();
    if (v) {
      u.voice = v;
      u.lang = v.lang;
    }
    u.rate = this.rate;
    this.queue++;
    u.onstart = () => {
      if (!this.speaking) {
        this.speaking = true;
        this.onState(true);
      }
    };
    u.onboundary = () => this.onWord();
    const end = () => {
      this.queue = Math.max(0, this.queue - 1);
      if (this.queue === 0 && this.speaking) {
        this.speaking = false;
        this.paused = false;
        this.onState(false);
      }
    };
    u.onend = end;
    u.onerror = end;
    if (!this.paused && speechSynthesis.paused) speechSynthesis.resume();
    speechSynthesis.speak(u);
    // Chrome and Edge sometimes hold a queue that never starts; a resume releases it.
    let started = false;
    u.addEventListener('start', () => (started = true));
    setTimeout(() => {
      if (!started && !this.paused && speechSynthesis.pending && !speechSynthesis.speaking) speechSynthesis.resume();
    }, 2500);
  }
}

/** Dictation through the browser's speech recognition, where the browser has it. */
export class Listener {
  readonly supported: boolean;
  active = false;
  private rec: any;

  constructor(private readonly on: { text: (text: string, final: boolean) => void; state: (active: boolean) => void }) {
    const Ctor = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    this.supported = !!Ctor;
    if (!Ctor) return;
    this.rec = new Ctor();
    this.rec.continuous = false;
    this.rec.interimResults = true;
    this.rec.lang = navigator.language || 'en-US';
    this.rec.onresult = (e: any) => {
      let text = '';
      let final = false;
      for (let i = 0; i < e.results.length; i++) {
        text += e.results[i][0].transcript;
        if (e.results[i].isFinal) final = true;
      }
      this.on.text(text, final);
    };
    const done = () => {
      this.active = false;
      this.on.state(false);
    };
    this.rec.onend = done;
    this.rec.onerror = done;
  }

  toggle(): void {
    if (!this.supported) return;
    if (this.active) {
      this.rec.stop();
      return;
    }
    try {
      this.rec.start();
      this.active = true;
      this.on.state(true);
    } catch {
      this.active = false;
    }
  }
}
