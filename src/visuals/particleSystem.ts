import { Particle, ParticleContainer, Rectangle, Texture } from 'pixi.js';
import type { ParticleKind } from '../style/style';
import { resolve } from './colors';
import type { FrameContext, NoteSprite } from './frame';
import { fbm } from './noise';

/** Nombre de segments d'une traînée : assez pour suivre une courbe, assez peu pour rester léger. */
const TRAIL_SEGMENTS = 8;
/** Un segment de traînée est un trait fin : il compte pour une demi-particule dans le plafond. */
const TRAIL_COST = 1 + TRAIL_SEGMENTS * 0.5;

interface P {
  sprite: Particle;
  kind: ParticleKind;
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
  max: number;
  size: number;
  seed: number;
  /** Traînée : segments (du plus récent au plus ancien) et positions passées (x, y), la plus récente d'abord. */
  trail: Particle[] | null;
  hist: Float32Array | null;
  histCount: number;
  sinceSample: number;
}

/** Textures douces dessinées une fois sur un canevas : point, étincelle étirée, bouffée de fumée. */
type AtlasKey = ParticleKind | 'line';

function buildAtlas(): Record<AtlasKey, Texture> {
  const S = 64;
  const c = document.createElement('canvas');
  c.width = S * 4;
  c.height = S;
  const g = c.getContext('2d')!;
  // Point lumineux à cœur dur.
  let rg = g.createRadialGradient(S / 2, S / 2, 0, S / 2, S / 2, S / 2);
  rg.addColorStop(0, 'rgba(255,255,255,1)');
  rg.addColorStop(0.25, 'rgba(255,255,255,0.8)');
  rg.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = rg;
  g.fillRect(0, 0, S, S);
  // Étincelle : trait horizontal fondu aux deux bouts.
  const lg = g.createLinearGradient(S, 0, 2 * S, 0);
  lg.addColorStop(0, 'rgba(255,255,255,0)');
  lg.addColorStop(0.7, 'rgba(255,255,255,0.9)');
  lg.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = lg;
  g.fillRect(S, S / 2 - 3, S, 6);
  // Fumée : bouffée très douce.
  rg = g.createRadialGradient(2.5 * S, S / 2, 0, 2.5 * S, S / 2, S / 2);
  rg.addColorStop(0, 'rgba(255,255,255,0.55)');
  rg.addColorStop(0.5, 'rgba(255,255,255,0.18)');
  rg.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = rg;
  g.fillRect(2 * S, 0, S, S);
  // Segment de traînée : trait plein sur toute la longueur (les segments se raccordent sans trou),
  // profil doux dans l'épaisseur.
  const vg = g.createLinearGradient(0, 0, 0, S);
  vg.addColorStop(0.2, 'rgba(255,255,255,0)');
  vg.addColorStop(0.42, 'rgba(255,255,255,0.85)');
  vg.addColorStop(0.5, 'rgba(255,255,255,1)');
  vg.addColorStop(0.58, 'rgba(255,255,255,0.85)');
  vg.addColorStop(0.8, 'rgba(255,255,255,0)');
  g.fillStyle = vg;
  g.fillRect(3 * S, 0, S, S);
  const base = Texture.from(c);
  // Un pixel de marge de chaque côté du segment évite de lire la case voisine de l'atlas.
  const frame = (i: number, inset = 0) => new Texture({ source: base.source, frame: new Rectangle(i * S + inset, 0, S - 2 * inset, S) });
  return { dust: frame(0), sparks: frame(1), smoke: frame(2), line: frame(3, 1) };
}

let atlas: Record<AtlasKey, Texture> | null = null;
/** Épaisseur visible du trait de la texture de segment, en pixels de texture. */
const LINE_CORE = 64 * 0.3;
const LINE_LEN = 62;

/**
 * Particules : étincelles (rapides, étirées, retombent), poussière (fine, tourbillonne)
 * ou fumée (grosses bouffées douces). Elles partent des touches, des notes (traînée) ou des deux.
 */
export class ParticleSystem {
  readonly container = new ParticleContainer({
    dynamicProperties: { position: true, rotation: true, vertex: true, color: true },
  });
  private parts: P[] = [];
  /** Reste fractionnaire d'émission par note en vol : à faible débit, aucune particule n'est perdue. */
  private acc = new Map<number, number>();

  constructor() {
    atlas ??= buildAtlas();
    this.container.blendMode = 'add';
  }

  get count(): number {
    return this.parts.length;
  }

  /** Gerbe à l'attaque d'une note, au ras de sa touche. */
  burst(cx: number, kw: number, color: number, velocity: number, ctx: FrameContext): void {
    const p = ctx.style.particles;
    if (!p.enabled || p.source === 'note') return;
    const n = Math.round(p.burst * (0.4 + velocity * 0.8));
    for (let i = 0; i < n; i++) this.spawn(cx + (Math.random() - 0.5) * kw, ctx.height, color, 1.4 * (0.6 + velocity * 0.6), ctx);
  }

  /** Coût actuel en « particules » : une traînée compte en plus de sa tête. */
  private load = 0;
  /**
   * Particules mortes gardées pour resservir (une réserve par texture) : des milliers de particules
   * naissent chaque seconde, les recycler évite au ramasse-miettes de faire saccader l'image.
   */
  private pool: Record<AtlasKey, Particle[]> = { dust: [], sparks: [], smoke: [], line: [] };

  private take(key: AtlasKey, x: number, y: number, anchorX: number, tint: number): Particle {
    const sp = this.pool[key].pop() ?? new Particle({ texture: atlas![key] });
    sp.x = x;
    sp.y = y;
    sp.anchorX = anchorX;
    sp.anchorY = 0.5;
    sp.rotation = 0;
    sp.scaleX = sp.scaleY = 1;
    sp.tint = tint;
    sp.alpha = 0;
    return sp;
  }

  private recycle(q: P): void {
    const heads = this.pool[q.kind];
    if (heads.length < 6000) heads.push(q.sprite);
    if (q.trail && this.pool.line.length < 24000) this.pool.line.push(...q.trail);
  }

  private spawn(x: number, y: number, noteColor: number, speedK: number, ctx: FrameContext, along = false): void {
    const p = ctx.style.particles;
    const withTrail = p.trail > 0;
    const cost = withTrail ? TRAIL_COST : 1;
    if (this.load + cost > ctx.maxParticles) return;
    const H = ctx.height;
    const spread = (p.spread * Math.PI) / 180;
    const a = -Math.PI / 2 + (Math.random() * 2 - 1) * spread;
    const v = p.speed * H * (0.35 + Math.random() * 0.9) * speedK * (along ? 0.35 : 1);
    const max = p.life * (0.5 + Math.random() * 0.8);
    const base = p.kind === 'smoke' ? 0.9 : p.kind === 'sparks' ? 0.28 : 0.12;
    const tint = resolve(p.color, noteColor);
    let trail: Particle[] | null = null;
    if (withTrail) {
      // Les segments sont ajoutés avant la tête : elle reste dessinée par-dessus sa traînée.
      trail = [];
      for (let i = 0; i < TRAIL_SEGMENTS; i++) {
        const seg = this.take('line', x, y, 0, tint);
        this.container.addParticle(seg);
        trail.push(seg);
      }
    }
    const sprite = this.take(p.kind, x, y, p.kind === 'sparks' && !withTrail ? 0.85 : 0.5, tint);
    this.container.addParticle(sprite);
    this.load += cost;
    this.parts.push({
      sprite,
      kind: p.kind,
      x,
      y,
      vx: Math.cos(a) * v,
      vy: Math.sin(a) * v,
      life: max,
      max,
      size: base * p.size * (0.5 + Math.random()),
      seed: Math.random() * 100,
      trail,
      hist: trail ? new Float32Array(TRAIL_SEGMENTS * 2) : null,
      histCount: 0,
      sinceSample: 0,
    });
  }

  /**
   * Traînée : relève la position à intervalles réguliers, puis pose un segment entre chaque paire
   * de positions successives. Le trait suit donc la vraie trajectoire, courbes comprises.
   */
  private updateTrail(q: P, headAlpha: number, headWidth: number, interval: number, dt: number): void {
    const hist = q.hist!;
    q.sinceSample += dt;
    if (q.sinceSample >= interval) {
      q.sinceSample %= interval;
      hist.copyWithin(2, 0, hist.length - 2);
      hist[0] = q.x;
      hist[1] = q.y;
      q.histCount = Math.min(TRAIL_SEGMENTS, q.histCount + 1);
    }
    let px = q.x;
    let py = q.y;
    const segs = q.trail!;
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i];
      if (i >= q.histCount) {
        seg.alpha = 0;
        continue;
      }
      const nx = hist[i * 2];
      const ny = hist[i * 2 + 1];
      const dx = nx - px;
      const dy = ny - py;
      const len = Math.hypot(dx, dy);
      // De la tête vers la queue : le trait s'affine et s'efface.
      const k = 1 - (i + 0.5) / segs.length;
      seg.x = px;
      seg.y = py;
      seg.rotation = Math.atan2(dy, dx);
      seg.scaleX = (len + 0.6) / LINE_LEN;
      seg.scaleY = Math.max(0.6, headWidth * (0.35 + 0.65 * k)) / LINE_CORE;
      seg.alpha = headAlpha * 0.85 * k ** 1.3;
      px = nx;
      py = ny;
    }
  }

  /** Émission continue depuis les touches tenues et/ou le long des notes, puis animation. */
  update(ctx: FrameContext, notes: NoteSprite[], keyW: (note: number) => number): void {
    const p = ctx.style.particles;
    const { dt, time, height: H } = ctx;
    if (p.enabled) {
      for (const n of notes) {
        if (n.alpha <= 0.05) continue;
        const fromKey = n.held && (p.source === 'key' || p.source === 'both');
        const fromNote = n.fixed || p.source === 'note' || p.source === 'both';
        let budget = this.acc.get(n.id) ?? 0;
        if (fromKey) budget += p.rate * dt;
        if (fromNote) budget += p.rate * dt * 0.8;
        const count = Math.floor(budget);
        this.acc.set(n.id, budget - count);
        for (let i = 0; i < count; i++) {
          const useKey = fromKey && (!fromNote || Math.random() < 0.5);
          if (useKey) this.spawn(n.cx + (Math.random() - 0.5) * keyW(n.note), H, n.color, 1, ctx);
          else {
            // Traînée : le long de la note, surtout vers son bas.
            const y = n.yBottom - Math.random() ** 2 * (n.yBottom - n.yTop);
            this.spawn(n.cx + (Math.random() - 0.5) * n.w * 0.9, y, n.color, 1, ctx, true);
          }
        }
      }
      // On oublie les notes disparues.
      if (this.acc.size > notes.length) {
        const live = new Set(notes.map((n) => n.id));
        for (const id of this.acc.keys()) if (!live.has(id)) this.acc.delete(id);
      }
    }

    const trailInterval = Math.max(0.008, p.trail / TRAIL_SEGMENTS);
    const g = p.gravity * H;
    const turb = p.turbulence * H * 1.6;
    const drag = p.kind === 'sparks' ? 0.6 : p.kind === 'smoke' ? 1.6 : 1.2;
    const alive: P[] = [];
    let removed = false;
    for (const q of this.parts) {
      q.life -= dt;
      if (q.life <= 0) {
        removed = true;
        this.load -= q.trail ? TRAIL_COST : 1;
        this.recycle(q);
        continue;
      }
      if (turb > 0) {
        q.vx += fbm(q.x * 0.008 + q.seed, time * 0.6) * turb * dt;
        q.vy += fbm(q.y * 0.008 - q.seed, time * 0.6 + 40) * turb * dt * 0.6;
      }
      q.vy += g * dt;
      const k = Math.max(0, 1 - drag * dt);
      q.vx *= k;
      q.vy *= k;
      q.x += q.vx * dt;
      q.y += q.vy * dt;
      const r = q.life / q.max;
      const s = q.sprite;
      s.x = q.x;
      s.y = q.y;
      if (q.kind === 'sparks') {
        const sp = Math.hypot(q.vx, q.vy);
        s.rotation = Math.atan2(q.vy, q.vx);
        // Avec une traînée, c'est elle qui dessine la course : la tête reste un court éclat.
        s.scaleX = q.size * (q.trail ? 0.7 : 0.6 + p.stretch * Math.min(4, (sp / H) * 6));
        s.scaleY = q.size * 0.9;
        s.alpha = p.opacity * Math.min(1, r * 1.6);
      } else if (q.kind === 'smoke') {
        const grow = 0.6 + (1 - r) * 1.4;
        s.scaleX = s.scaleY = q.size * grow;
        s.rotation = 0;
        s.alpha = p.opacity * 0.5 * Math.min(1, (1 - r) * 6) * r;
      } else {
        s.scaleX = s.scaleY = q.size * (0.6 + r * 0.4);
        s.rotation = 0;
        s.alpha = p.opacity * Math.min(1, (1 - r) * 8) * Math.min(1, r * 2);
      }
      if (q.trail) {
        // Largeur visible de la tête, en pixels, pour raccorder la traînée.
        const headWidth = q.size * 64 * (q.kind === 'sparks' ? 0.09 : q.kind === 'smoke' ? 0.5 : 0.35);
        this.updateTrail(q, s.alpha, headWidth, trailInterval, dt);
      }
      alive.push(q);
    }
    this.parts = alive;
    if (removed) {
      // Une seule reconstruction de la liste plutôt qu'un retrait par particule.
      const children: Particle[] = [];
      for (const q of alive) {
        if (q.trail) children.push(...q.trail);
        children.push(q.sprite);
      }
      this.container.particleChildren = children;
      this.container.update();
    }
  }

  clear(): void {
    this.container.removeParticles();
    for (const q of this.parts) this.recycle(q);
    this.parts = [];
    this.load = 0;
    this.acc.clear();
  }
}
