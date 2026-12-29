import { clamp } from '../core/math.ts';
import { VIEW } from '../sensors/viewGrid.ts';
import type { Blob } from './perception.ts';

/** Во сколько раз клетки мест весили больше при обучении (training/train.py): сеть из-за этого завышает уверенность. */
const TRAIN_WEIGHT = 6;
/** Закрашенная часть места, как в правильных ответах: длина вдоль и поперёк дороги, ширина, м. */
const SHAPES = [
  { length: 4.2, width: 1.7 },
  { length: 5, width: 1.7 },
];
const ANGLE_STEPS = 18;
const FINE_RANGE = 0.35;
const FINE_STEP = 0.025;
const CELLS = VIEW.rows * VIEW.cols;

/** Свободное парковочное место, каким его видит сеть. */
export interface SeenSlot extends Blob {
  /** Вдоль дороги, а не поперёк. */
  parallel: boolean;
}

export interface SlotOptions {
  /** Средняя уверенность внутри прямоугольника, с которой место считается найденным. */
  inside: number;
  /** Насколько внутри должно быть увереннее, чем на линиях по бокам. */
  contrast: number;
}

const DEFAULTS: SlotOptions = { inside: 0.5, contrast: 0.2 };

/**
 * Ищет на слое свободных мест прямоугольники размером с место. Соседние места в ответе сети часто
 * слипаются в одну полосу, поэтому простой поиск связных пятен их теряет.
 */
export function findSlots(view: Float32Array, layer: number, options: Partial<SlotOptions> = {}): SeenSlot[] {
  const { inside, contrast } = { ...DEFAULTS, ...options };
  const p = new Float32Array(CELLS);
  const active: number[] = [];
  for (let i = 0; i < CELLS; i++) {
    const q = view[layer * CELLS + i];
    p[i] = q / (q + TRAIN_WEIGHT * (1 - q) + 1e-6);
    if (p[i] > 0.3) active.push(i);
  }
  if (active.length < 8) return [];

  const at = (forward: number, right: number): number => {
    const r = (VIEW.ahead - forward) / VIEW.cell - 0.5;
    const c = (right + VIEW.side) / VIEW.cell - 0.5;
    if (r < 0 || c < 0 || r >= VIEW.rows - 1 || c >= VIEW.cols - 1) return 0;
    const r0 = Math.floor(r);
    const c0 = Math.floor(c);
    const fr = r - r0;
    const fc = c - c0;
    const i = r0 * VIEW.cols + c0;
    return (p[i] * (1 - fc) + p[i + 1] * fc) * (1 - fr) + (p[i + VIEW.cols] * (1 - fc) + p[i + VIEW.cols + 1] * fc) * fr;
  };
  /** Средняя уверенность внутри прямоугольника и на линиях вокруг него. */
  const measure = (f: number, r: number, angle: number, { length, width }: { length: number; width: number }) => {
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    const point = (a: number, s: number) => at(f + cos * a - sin * s, r + sin * a + cos * s);
    let fill = 0;
    for (const a of [-0.4, -0.2, 0, 0.2, 0.4]) for (const s of [-0.35, 0, 0.35]) fill += point(a * length, s * width);
    let edge = 0;
    for (const a of [-0.35, 0, 0.35]) for (const s of [-1, 1]) edge += point(a * length, s * (width / 2 + 0.55));
    for (const s of [-0.3, 0.3]) for (const a of [-1, 1]) edge += point(a * (length / 2 + 0.6), s * width);
    return { fill: fill / 15, edge: edge / 10 };
  };

  // Все места стоят вдоль или поперёк одной дороги, поэтому направление у них общее.
  const some = active.filter((_, i) => i % Math.ceil(active.length / 120) === 0);
  const place = (i: number) => [VIEW.ahead - (Math.floor(i / VIEW.cols) + 0.5) * VIEW.cell, ((i % VIEW.cols) + 0.5) * VIEW.cell - VIEW.side];
  let common = 0;
  let bestSum = -Infinity;
  for (let k = 0; k < ANGLE_STEPS; k++) {
    const angle = (k / ANGLE_STEPS) * (Math.PI / 2);
    let sum = 0;
    for (const i of some) {
      const [f, r] = place(i);
      let best = 0;
      for (const turn of [0, Math.PI / 2]) {
        for (const shape of SHAPES) {
          const m = measure(f, r, angle + turn, shape);
          best = Math.max(best, m.fill - m.edge);
        }
      }
      sum += best * best;
    }
    if (sum > bestSum) {
      bestSum = sum;
      common = angle;
    }
  }

  const found: { score: number; blob: Blob }[] = [];
  for (const i of active) {
    const [f, r] = place(i);
    for (const turn of [0, Math.PI / 2]) {
      for (const shape of SHAPES) {
        const m = measure(f, r, common + turn, shape);
        if (m.fill < inside || m.fill - m.edge < contrast) continue;
        const angle = common + turn > Math.PI / 2 ? common + turn - Math.PI : common + turn;
        found.push({ score: m.fill * 2 - m.edge, blob: { forward: f, right: r, angle, length: shape.length, width: shape.width } });
      }
    }
  }
  found.sort((a, b) => b.score - a.score);
  const out: SeenSlot[] = [];
  for (const { blob } of found) {
    if (!out.every((o) => !overlaps(o, blob))) continue;
    out.push({ ...refine(blob, at), parallel: false });
  }

  // Первый проход идёт крупным шагом. Теперь подгоняем общее направление по самим найденным местам.
  let turn = 0;
  let best = -Infinity;
  for (let t = -FINE_RANGE; t <= FINE_RANGE; t += FINE_STEP) {
    let sum = 0;
    for (const slot of out) {
      const m = measure(slot.forward, slot.right, slot.angle + t, slot);
      sum += m.fill - m.edge;
    }
    if (sum > best) {
      best = sum;
      turn = t;
    }
  }
  return out.map((slot) => {
    const b = refine({ ...slot, angle: slot.angle + turn }, at);
    return { ...b, parallel: isAlongRoad(view, b) };
  });
}

/** У места поперёк дороги она начинается за коротким краем, у места вдоль дороги за длинным. */
function isAlongRoad(view: Float32Array, b: Blob): boolean {
  let f = 0;
  let r = 0;
  for (let i = 0; i < CELLS; i++) {
    const df = VIEW.ahead - (Math.floor(i / VIEW.cols) + 0.5) * VIEW.cell - b.forward;
    const dr = ((i % VIEW.cols) + 0.5) * VIEW.cell - VIEW.side - b.right;
    // Дорога это нулевой слой.
    if (view[i] < 0.5 || df * df + dr * dr > 81) continue;
    f += df;
    r += dr;
  }
  const along = Math.abs(f * Math.cos(b.angle) + r * Math.sin(b.angle));
  const across = Math.abs(r * Math.cos(b.angle) - f * Math.sin(b.angle));
  return across > along;
}

/** Слишком близко, чтобы быть двумя разными местами. */
function overlaps(a: Blob, b: Blob): boolean {
  const df = b.forward - a.forward;
  const dr = b.right - a.right;
  const along = Math.abs(df * Math.cos(a.angle) + dr * Math.sin(a.angle));
  const side = Math.abs(dr * Math.cos(a.angle) - df * Math.sin(a.angle));
  return along < 4.2 && side < 2.1;
}

/** Сдвигает место в центр тяжести уверенности: точнее половины клетки. */
function refine(b: Blob, at: (forward: number, right: number) => number): Blob {
  const cos = Math.cos(b.angle);
  const sin = Math.sin(b.angle);
  let sum = 0;
  let a = 0;
  let s = 0;
  for (let i = -5; i <= 5; i++) {
    for (let j = -3; j <= 3; j++) {
      const da = (i / 5) * (b.length / 2 + 0.4);
      const ds = (j / 3) * (b.width / 2 + 0.25);
      const w = at(b.forward + cos * da - sin * ds, b.right + sin * da + cos * ds) ** 2;
      sum += w;
      a += w * da;
      s += w * ds;
    }
  }
  if (sum < 1e-6) return b;
  const shiftA = clamp(a / sum, -0.6, 0.6);
  const shiftS = clamp(s / sum, -0.4, 0.4);
  return { ...b, forward: b.forward + cos * shiftA - sin * shiftS, right: b.right + sin * shiftA + cos * shiftS };
}
