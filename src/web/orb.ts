export type OrbState = 'idle' | 'thinking' | 'speaking' | 'listening' | 'waiting';

interface Spark {
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
}

/**
 * The talkback orb: a molten core whose outline moves with speech. The browser's speech engine gives
 * no audio level, so the level is driven by word-boundary events plus a syllable-rate flutter while
 * an utterance is playing.
 */
export class Orb {
  private state: OrbState = 'idle';
  private level = 0;
  private target = 0;
  private t = 0;
  private sparks: Spark[] = [];
  private raf = 0;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;

  constructor(private readonly canvas: HTMLCanvasElement) {
    const dpr = Math.min(2, devicePixelRatio || 1);
    const size = canvas.clientWidth || Number(canvas.getAttribute('width')) || 200;
    canvas.width = size * dpr;
    canvas.height = size * dpr;
    this.ctx = canvas.getContext('2d')!;
    this.ctx.scale(dpr, dpr);
    const loop = () => {
      if (!canvas.isConnected) return;
      this.draw(size);
      this.raf = requestAnimationFrame(loop);
    };
    this.raf = requestAnimationFrame(loop);
  }

  set(state: OrbState): void {
    this.state = state;
  }

  /** A word was spoken (or heard): kick the level. */
  beat(strength = 1): void {
    this.target = Math.min(1, 0.55 + strength * 0.45);
  }

  stop(): void {
    cancelAnimationFrame(this.raf);
  }

  private draw(size: number): void {
    const c = this.ctx;
    const s = this.state;
    this.t += this.reduced ? 0.004 : 0.016;
    const t = this.t;
    if (s === 'speaking') this.target = Math.max(this.target * 0.9, 0.25 + 0.3 * Math.abs(Math.sin(t * 9.5) * Math.sin(t * 3.1)));
    else if (s === 'listening') this.target = Math.max(this.target * 0.92, 0.15 + 0.1 * Math.sin(t * 4));
    else this.target *= 0.9;
    this.level += (this.target - this.level) * 0.22;
    const lv = this.level;

    const style = getComputedStyle(document.documentElement);
    const ember = style.getPropertyValue('--ember').trim() || '#ff8a3d';
    const ember2 = style.getPropertyValue('--ember-2').trim() || '#ffb347';
    const cool = style.getPropertyValue('--info').trim() || '#5aa9f5';
    const warn = style.getPropertyValue('--warn').trim() || '#f0b429';
    const hot = s === 'listening' ? cool : s === 'waiting' ? warn : ember;
    const cx = size / 2;
    const cy = size / 2;
    const base = size * 0.24;
    const breathe = 1 + 0.03 * Math.sin(t * (s === 'idle' ? 1.2 : 2.4));
    c.clearRect(0, 0, size, size);

    // Halo.
    const halo = c.createRadialGradient(cx, cy, base * 0.4, cx, cy, size * 0.5);
    halo.addColorStop(0, withAlpha(hot, 0.28 + lv * 0.3));
    halo.addColorStop(1, withAlpha(hot, 0));
    c.fillStyle = halo;
    c.fillRect(0, 0, size, size);

    // Three layered blobs; speech deforms the outline.
    for (let layer = 0; layer < 3; layer++) {
      const r = base * breathe * (1 + layer * 0.16 + lv * 0.22);
      const wobble = (s === 'idle' ? 0.025 : 0.05) + lv * 0.16 + layer * 0.01;
      c.beginPath();
      for (let i = 0; i <= 72; i++) {
        const a = (i / 72) * Math.PI * 2;
        const n = Math.sin(a * 3 + t * 1.7 + layer) * 0.5 + Math.sin(a * 5 - t * 2.3 + layer * 2) * 0.3 + Math.sin(a * 9 + t * 4.1) * 0.2 * lv;
        const rr = r * (1 + n * wobble);
        const x = cx + Math.cos(a) * rr;
        const y = cy + Math.sin(a) * rr;
        if (i === 0) c.moveTo(x, y);
        else c.lineTo(x, y);
      }
      c.closePath();
      if (layer === 0) {
        const g = c.createRadialGradient(cx - r * 0.3, cy - r * 0.35, r * 0.05, cx, cy, r * 1.1);
        g.addColorStop(0, '#fff6e0');
        g.addColorStop(0.35, s === 'listening' ? cool : ember2);
        g.addColorStop(1, hot);
        c.fillStyle = g;
        c.shadowColor = hot;
        c.shadowBlur = 18 + lv * 26;
        c.fill();
        c.shadowBlur = 0;
      } else {
        c.strokeStyle = withAlpha(hot, 0.34 - layer * 0.1 + lv * 0.25);
        c.lineWidth = 1.4;
        c.stroke();
      }
    }

    // Thinking: two arcs orbit the core. Waiting: a slow ring.
    if (s === 'thinking' || s === 'waiting') {
      const speed = s === 'thinking' ? 2.6 : 0.7;
      for (let k = 0; k < 2; k++) {
        c.beginPath();
        c.arc(cx, cy, base * (1.75 + k * 0.22), t * speed * (k ? -1 : 1), t * speed * (k ? -1 : 1) + Math.PI * (s === 'thinking' ? 0.55 : 1.4));
        c.strokeStyle = withAlpha(hot, 0.75 - k * 0.3);
        c.lineWidth = 2.2;
        c.lineCap = 'round';
        c.stroke();
      }
    }

    // Sparks fly off the core while speaking.
    if (s === 'speaking' && !this.reduced && Math.random() < 0.25 + lv * 0.6) {
      const a = -Math.PI / 2 + (Math.random() - 0.5) * 2.4;
      this.sparks.push({ x: cx + Math.cos(a) * base, y: cy + Math.sin(a) * base, vx: Math.cos(a) * (0.6 + Math.random()), vy: Math.sin(a) * (0.8 + Math.random() * 1.4), life: 1 });
    }
    this.sparks = this.sparks.filter((p) => p.life > 0);
    for (const p of this.sparks) {
      p.x += p.vx;
      p.y += p.vy;
      p.vy += 0.02;
      p.life -= 0.022;
      c.beginPath();
      c.arc(p.x, p.y, 1.6 * p.life + 0.4, 0, Math.PI * 2);
      c.fillStyle = withAlpha(ember2, p.life);
      c.fill();
    }
  }
}

function withAlpha(color: string, alpha: number): string {
  const a = Math.max(0, Math.min(1, alpha));
  const m = /^#([0-9a-f]{6})$/i.exec(color);
  if (!m) return color;
  const n = parseInt(m[1], 16);
  return `rgba(${n >> 16}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
}
