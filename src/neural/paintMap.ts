import { clamp } from '../core/math.ts';
import type { Pose } from '../core/vehicle.ts';
import type { SENSOR_LENSES } from '../render3d/cameraRig.ts';
import { VIEW } from '../sensors/viewGrid.ts';
import type { Inputs } from './inference.ts';
import type { Blob } from './perception.ts';

export type Lens = (typeof SENSOR_LENSES)[number];

/** Клетка карты, м. Линия на дороге шириной 16 см. */
export const PAINT_CELL = 0.16;
/** Карта с запасом вокруг машины, чтобы сдвигать её пореже. */
const REACH = Math.hypot(VIEW.ahead, VIEW.side) + 10;
export const PAINT_SIZE = Math.ceil((REACH * 2) / PAINT_CELL);
/** Когда машина ушла от середины дальше этого, карта сдвигается, м. */
const SHIFT = 9;
/** Всё светлое шире этого не разметка, а тротуар или отбойник, м. */
const WIDEST = 1.1;
/** Больше этого прошлое не весит: стёртая или ошибочная линия должна уйти. */
const MEMORY = 2.5;
/** Если сеть уверена в разметке меньше этого, светлое пятно на дороге не считаем линией. */
const DOUBT = 0.3;
const BEHIND = VIEW.rows * VIEW.cell - VIEW.ahead;
const BEARINGS = 720;
/** Капот закрывает дорогу перед передней камерой: докуда, м, и насколько он расширяется. */
const HOOD = { until: 5.2, spread: 0.72 };

/**
 * Карта разметки вокруг машины. Сеть отвечает клетками по полметра, и тонкие линии в них расплываются,
 * поэтому саму краску берём из тех же кадров, что получила сеть: высота и наклон камер известны, а дорога плоская.
 * Где дорога, где вообще есть разметка и где машины и люди, решает сеть. Карта стоит на месте в городе и уточняется, пока мы подъезжаем.
 */
export class PaintMap {
  /** Насколько здесь похоже на краску, от 0 до 1. Строка вдоль x города, столбцы и строки по PAINT_CELL. */
  readonly paint = new Float32Array(PAINT_SIZE * PAINT_SIZE);
  /** Номер угловой клетки карты в городе. */
  column = 0;
  row = 0;
  private readonly weight = new Float32Array(PAINT_SIZE * PAINT_SIZE);
  private empty = true;
  private readonly lenses: readonly Lens[];
  private readonly light: Float32Array[];
  /** По каждому направлению от камеры: с какого расстояния дорогу закрывает машина или человек. */
  private readonly blocked: Float32Array[];

  constructor(lenses: readonly Lens[]) {
    this.lenses = lenses;
    this.light = lenses.map(({ width, height }) => new Float32Array(width * height));
    this.blocked = lenses.map(() => new Float32Array(BEARINGS));
  }

  clear(): void {
    this.paint.fill(0);
    this.weight.fill(0);
    this.empty = true;
  }

  /** view: ответ сети, из него нужны слои дороги и разметки. */
  look(inputs: Inputs, view: Float32Array, pose: Pose, things: readonly Blob[]): void {
    const lenses = this.lenses.map((lens, i) => {
      const frame = inputs[lens.name]?.data;
      if (!frame || frame.length !== lens.width * lens.height * 3) return null;
      findPaint(frame, lens, this.light[i]);
      this.block(this.blocked[i], lens, things);
      return { ...lens, image: this.light[i], blocked: this.blocked[i], yawCos: Math.cos(lens.yaw), yawSin: Math.sin(lens.yaw), pitchCos: Math.cos(lens.pitch), pitchSin: Math.sin(lens.pitch) };
    }).filter((l) => l !== null);
    if (!lenses.length) return;
    this.follow(pose);

    const marked = nearMarking(view);
    const cos = Math.cos(pose.heading);
    const sin = Math.sin(pose.heading);
    const { paint, weight, column, row } = this;
    // Прямоугольник вида сверху повёрнут, поэтому в каждой строке карты считаем только его кусок.
    const corners = [[VIEW.ahead, -VIEW.side], [VIEW.ahead, VIEW.side], [-BEHIND, VIEW.side], [-BEHIND, -VIEW.side]].map(([f, r]) => pose.y + f * sin + r * cos);
    const top = Math.max(Math.floor(Math.min(...corners) / PAINT_CELL) - row, 0);
    const bottom = Math.min(Math.ceil(Math.max(...corners) / PAINT_CELL) - row, PAINT_SIZE - 1);
    for (let r = top; r <= bottom; r++) {
      const dy = (r + row + 0.5) * PAINT_CELL - pose.y;
      const [a, b] = span(cos, dy * sin, -BEHIND, VIEW.ahead, -sin, dy * cos, -VIEW.side, VIEW.side);
      const first = Math.max(Math.ceil((pose.x + a) / PAINT_CELL - 0.5) - column, 0);
      const last = Math.min(Math.floor((pose.x + b) / PAINT_CELL - 0.5) - column, PAINT_SIZE - 1);
      for (let c = first; c <= last; c++) {
        const dx = (c + column + 0.5) * PAINT_CELL - pose.x;
        const forward = dx * cos + dy * sin;
        const right = dy * cos - dx * sin;
        const k = r * PAINT_SIZE + c;
        // Вне дороги краски не бывает, там и считать нечего.
        const cell = Math.floor((VIEW.ahead - forward) / VIEW.cell) * VIEW.cols + Math.floor((right + VIEW.side) / VIEW.cell);
        if (!(view[cell] > 0.35)) {
          paint[k] *= 0.8;
          continue;
        }
        let best = 0;
        let seen = 0;
        for (const l of lenses) {
          const df = forward - l.forward;
          const dr = right - l.right;
          const along = df * l.yawCos + dr * l.yawSin;
          if (along < 0.5) continue;
          if (l.yaw === 0 && forward < HOOD.until && Math.abs(right) < df * HOOD.spread + 0.2) continue;
          const depth = along * l.pitchCos + l.up * l.pitchSin;
          // Сколько метров дороги вдоль взгляда приходится на пиксель: вдали одна строка кадра это несколько метров.
          const blur = (depth * depth) / (l.focus * l.up);
          const sharp = 1 / (1 + blur * blur * 4);
          if (sharp <= best || sharp < 0.002) continue;
          const u = l.centerX + (l.focus * (dr * l.yawCos - df * l.yawSin)) / depth - 0.5;
          const v = l.centerY + (l.focus * (l.up * l.pitchCos - along * l.pitchSin)) / depth - 0.5;
          const x = Math.floor(u);
          const y = Math.floor(v);
          if (x < 0 || y < 0 || x >= l.width - 1 || y >= l.height - 1) continue;
          if (df * df + dr * dr > l.blocked[bearing(dr, df)] ** 2) continue;
          const i = y * l.width + x;
          const fu = u - x;
          const fv = v - y;
          const { image } = l;
          best = sharp;
          seen = (image[i] * (1 - fu) + image[i + 1] * fu) * (1 - fv) + (image[i + l.width] * (1 - fu) + image[i + l.width + 1] * fu) * fv;
        }
        if (best < 0.002) continue;
        if (seen > 0 && !marked[cell]) seen = 0;
        const total = weight[k] + best;
        paint[k] += ((seen - paint[k]) * best) / total;
        weight[k] = Math.min(total, MEMORY);
      }
    }
  }

  /** Линии вокруг машины как картинка: белая краска, прозрачность по уверенности. column и row: её угол в клетках города. */
  picture({ x, y, heading }: Pose): { pixels: Uint8ClampedArray<ArrayBuffer>; width: number; height: number; column: number; row: number } {
    const { paint } = this;
    const n = PAINT_SIZE;
    const middle = (VIEW.ahead - BEHIND) / 2;
    const half = (VIEW.ahead + BEHIND) / 2;
    const cos = Math.cos(heading);
    const sin = Math.sin(heading);
    const reachX = Math.abs(cos) * half + Math.abs(sin) * VIEW.side + 1;
    const reachY = Math.abs(sin) * half + Math.abs(cos) * VIEW.side + 1;
    const left = Math.max(Math.floor((x + cos * middle - reachX) / PAINT_CELL) - this.column, 1);
    const top = Math.max(Math.floor((y + sin * middle - reachY) / PAINT_CELL) - this.row, 1);
    const width = Math.min(Math.ceil((reachX * 2) / PAINT_CELL), n - 1 - left);
    const height = Math.min(Math.ceil((reachY * 2) / PAINT_CELL), n - 1 - top);
    const pixels = new Uint8ClampedArray(width * height * 4);
    for (let r = 0, o = 0; r < height; r++) {
      for (let c = 0, i = (top + r) * n + left; c < width; c++, i++, o += 4) {
        // Среднее с соседями: иначе косая линия тоньше клетки идёт лесенкой.
        const near = paint[i - 1] + paint[i + 1] + paint[i - n] + paint[i + n];
        const far = paint[i - n - 1] + paint[i - n + 1] + paint[i + n - 1] + paint[i + n + 1];
        const t = clamp((paint[i] * 0.25 + near * 0.125 + far * 0.0625 - 0.14) / 0.24, 0, 1);
        pixels[o] = pixels[o + 1] = pixels[o + 2] = 236;
        pixels[o + 3] = 255 * t * t * (3 - 2 * t);
      }
    }
    return { pixels, width, height, column: this.column + left, row: this.row + top };
  }

  /** Держит машину около середины карты. Сдвиг на целое число клеток, поэтому линии не размываются. */
  private follow(pose: Pose): void {
    const column = Math.round(pose.x / PAINT_CELL - PAINT_SIZE / 2);
    const row = Math.round(pose.y / PAINT_CELL - PAINT_SIZE / 2);
    const right = column - this.column;
    const down = row - this.row;
    if (!this.empty && Math.max(Math.abs(right), Math.abs(down)) * PAINT_CELL < SHIFT) return;
    if (this.empty || Math.max(Math.abs(right), Math.abs(down)) >= PAINT_SIZE) this.clear();
    else for (const map of [this.paint, this.weight]) shift(map, right, down);
    this.empty = false;
    this.column = column;
    this.row = row;
  }

  private block(out: Float32Array, lens: Lens, things: readonly Blob[]): void {
    out.fill(Infinity);
    for (const { forward, right, angle, length, width } of things) {
      const cos = Math.cos(angle);
      const sin = Math.sin(angle);
      const middle = Math.atan2(right - lens.right, forward - lens.forward);
      let from = 0;
      let to = 0;
      let near = Infinity;
      for (const [a, s] of [[1, 1], [1, -1], [-1, 1], [-1, -1]]) {
        const f = (a * length) / 2 + a * 0.25;
        const w = (s * width) / 2 + s * 0.25;
        const df = forward + f * cos - w * sin - lens.forward;
        const dr = right + f * sin + w * cos - lens.right;
        const off = Math.atan2(Math.sin(Math.atan2(dr, df) - middle), Math.cos(Math.atan2(dr, df) - middle));
        from = Math.min(from, off);
        to = Math.max(to, off);
        near = Math.min(near, Math.hypot(df, dr));
      }
      const step = (Math.PI * 2) / BEARINGS;
      for (let a = from; a <= to + step; a += step) {
        const i = bearing(Math.sin(middle + a), Math.cos(middle + a));
        out[i] = Math.min(out[i], near);
      }
    }
  }
}

/** Клетки, где сеть хоть немного видит разметку, с запасом в одну клетку: её ответ грубее настоящих линий. */
function nearMarking(view: Float32Array): Uint8Array {
  const { rows, cols } = VIEW;
  const out = new Uint8Array(rows * cols);
  for (let r = 0, i = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++, i++) {
      if (!(view[rows * cols + i] > DOUBT)) continue;
      for (let y = Math.max(r - 1, 0); y <= Math.min(r + 1, rows - 1); y++) out.fill(1, y * cols + Math.max(c - 1, 0), y * cols + Math.min(c + 2, cols));
    }
  }
  return out;
}

function bearing(right: number, forward: number): number {
  return Math.floor(((Math.atan2(right, forward) + Math.PI) / (Math.PI * 2)) * BEARINGS) % BEARINGS;
}

/** При каких t обе величины k·t + b лежат в своих пределах. */
function span(k1: number, b1: number, lo1: number, hi1: number, k2: number, b2: number, lo2: number, hi2: number): [number, number] {
  let from = -Infinity;
  let to = Infinity;
  for (const [k, b, lo, hi] of [[k1, b1, lo1, hi1], [k2, b2, lo2, hi2]]) {
    if (Math.abs(k) < 1e-9) {
      if (b < lo || b > hi) return [0, -1];
      continue;
    }
    from = Math.max(from, Math.min((lo - b) / k, (hi - b) / k));
    to = Math.min(to, Math.max((lo - b) / k, (hi - b) / k));
  }
  return [from, to];
}

function shift(map: Float32Array, right: number, down: number): void {
  const old = map.slice();
  map.fill(0);
  const from = Math.max(right, 0);
  const to = Math.min(PAINT_SIZE + right, PAINT_SIZE);
  for (let r = Math.max(-down, 0); r < Math.min(PAINT_SIZE - down, PAINT_SIZE); r++) {
    const o = (r + down) * PAINT_SIZE;
    map.set(old.subarray(o + from, o + to), r * PAINT_SIZE + from - right);
  }
}

/**
 * Краска в кадре: узкие светлые полосы на тёмном. Всё широкое и светлое (тротуар, отбойник, стена) отбрасывается,
 * а сравнение с фоном рядом, а не с постоянной яркостью, позволяет видеть линии и в тени.
 */
function findPaint(rgb: Float32Array | Uint8Array, { width, height, focus, up, pitch, centerY }: Lens, out: Float32Array): void {
  const light = new Float32Array(width * height);
  for (let i = 0; i < light.length; i++) light[i] = Math.min(rgb[i * 3], rgb[i * 3 + 1], rgb[i * 3 + 2] * 1.1) + 12;
  out.fill(0);
  const line = new Float32Array(Math.max(width, height));
  const base = new Float32Array(Math.max(width, height));
  const horizon = Math.max(Math.ceil(centerY - focus * Math.tan(pitch)) + 1, 0);
  /** Расстояние до дороги в строке кадра, м. */
  const depth = (y: number) => up / Math.max(Math.sin(pitch + Math.atan((y + 0.5 - centerY) / focus)), 1e-3);
  const compare = (i: number, ground: number) => {
    const p = clamp((light[i] / ground - 1.3) / 0.8, 0, 1);
    if (p > out[i]) out[i] = p;
  };
  for (let y = horizon; y < height; y++) {
    const o = y * width;
    for (let x = 0; x < width; x++) line[x] = light[o + x];
    opening(line, base, width, Math.max(Math.round((WIDEST * focus) / depth(y)), 2));
    for (let x = 0; x < width; x++) compare(o + x, base[x]);
  }
  // Стоп-линия широкая поперёк взгляда, но узкая вдоль него.
  const rows = height - horizon;
  const half = Int32Array.from({ length: rows }, (_, y) => Math.ceil(clamp(Math.round((WIDEST * focus * up) / depth(y + horizon) ** 2), 1, 30) / 2));
  for (let x = 0; x < width; x++) {
    for (let y = 0; y < rows; y++) line[y] = light[(y + horizon) * width + x];
    openingDown(line, base, rows, half);
    for (let y = 0; y < rows; y++) compare((y + horizon) * width + x, base[y]);
  }
}

const low = new Float32Array(512);
const queue = new Int32Array(512);

/** Убирает из строки всё светлое, что уже size пикселей: наименьшее вокруг, затем наибольшее из них. */
function opening(line: Float32Array, out: Float32Array, n: number, size: number): void {
  const half = Math.ceil(size / 2);
  extreme(line, low, n, half, 1);
  extreme(low, out, n, half, -1);
}

/** Наименьшее (sign 1) или наибольшее (sign -1) среди соседей не дальше half. Один проход при любой ширине. */
function extreme(from: Float32Array, to: Float32Array, n: number, half: number, sign: number): void {
  let head = 0;
  let tail = 0;
  for (let i = 0; i < n + half; i++) {
    if (i < n) {
      const v = from[i] * sign;
      while (tail > head && from[queue[tail - 1]] * sign >= v) tail--;
      queue[tail++] = i;
    }
    const at = i - half;
    if (at < 0) continue;
    while (queue[head] < at - half) head++;
    to[at] = from[queue[head]];
  }
}

/** То же для столбца, где ширина растёт к низу кадра. */
function openingDown(line: Float32Array, out: Float32Array, n: number, half: Int32Array): void {
  for (let i = 0; i < n; i++) {
    let v = Infinity;
    for (let k = Math.max(i - half[i], 0); k <= Math.min(i + half[i], n - 1); k++) if (line[k] < v) v = line[k];
    low[i] = v;
  }
  for (let i = 0; i < n; i++) {
    let v = 0;
    for (let k = Math.max(i - half[i], 0); k <= Math.min(i + half[i], n - 1); k++) if (low[k] > v) v = low[k];
    out[i] = v;
  }
}
