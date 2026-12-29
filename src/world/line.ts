import { clamp } from '../core/math.ts';

export interface LinePoint {
  x: number;
  y: number;
  /** Высота, м. */
  z: number;
  heading: number;
}

/** Излом ломаной, скруглённый дугой радиуса r. */
export type Waypoint = readonly [x: number, y: number, r?: number];

const STEP = 2;

/** Плавная линия из близко стоящих точек. s: метры от начала, side: метры вправо от линии. */
export class Line {
  readonly points: readonly LinePoint[];
  readonly s: Float64Array;

  constructor(points: readonly LinePoint[]) {
    this.points = points;
    this.s = new Float64Array(points.length);
    for (let i = 1; i < points.length; i++) this.s[i] = this.s[i - 1] + Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
  }

  get length(): number {
    return this.s[this.s.length - 1];
  }

  at(s: number): LinePoint {
    const { points } = this;
    let lo = 0;
    let hi = points.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (this.s[mid] <= s) lo = mid;
      else hi = mid;
    }
    const a = points[lo];
    const b = points[hi];
    const t = clamp((s - this.s[lo]) / (this.s[hi] - this.s[lo]), 0, 1);
    const turn = Math.atan2(Math.sin(b.heading - a.heading), Math.cos(b.heading - a.heading));
    return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, z: a.z + (b.z - a.z) * t, heading: a.heading + turn * t };
  }

  /** Та же линия, сдвинутая вправо. */
  shifted(right: number): Line {
    return new Line(this.points.map((p) => shift(p, right)));
  }

  reversed(): Line {
    return new Line([...this.points].reverse().map((p) => ({ ...p, heading: p.heading + Math.PI })));
  }

  /** Кусок от from до to. На замкнутой линии to может быть меньше from. */
  slice(from: number, to: number): Line {
    if (to < from) return this.slice(from, this.length).joined(this.slice(0, to));
    const out = [this.at(from)];
    this.points.forEach((p, i) => this.s[i] > from + 0.2 && this.s[i] < to - 0.2 && out.push(p));
    out.push(this.at(to));
    return new Line(out);
  }

  joined(next: Line): Line {
    const last = this.points[this.points.length - 1];
    const [first] = next.points;
    return new Line([...this.points, ...(Math.hypot(first.x - last.x, first.y - last.y) < 0.05 ? next.points.slice(1) : next.points)]);
  }

  /** height: высота по расстоянию от начала. */
  raised(height: (s: number) => number): Line {
    return new Line(this.points.map((p, i) => ({ ...p, z: height(this.s[i]) })));
  }

  locate(x: number, y: number): { s: number; side: number; off: number; heading: number } {
    let best = Infinity;
    const out = { s: 0, side: 0, off: Infinity, heading: 0 };
    for (let i = 0; i < this.points.length - 1; i++) {
      const p = project(this.points[i], this.points[i + 1], x, y);
      if (p.off >= best) continue;
      best = p.off;
      out.s = this.s[i] + p.t * (this.s[i + 1] - this.s[i]);
      out.side = p.side;
      out.off = p.off;
      out.heading = this.points[i].heading;
    }
    return out;
  }

  /** Изгиб в этом месте, 1/м. */
  curvatureAt(s: number): number {
    const a = this.at(s - 2).heading;
    const b = this.at(s + 2).heading;
    const length = Math.min(s + 2, this.length) - Math.max(s - 2, 0);
    return length > 0 ? Math.abs(Math.atan2(Math.sin(b - a), Math.cos(b - a))) / length : 0;
  }
}

export function shift(p: LinePoint, right: number): LinePoint {
  return { ...p, x: p.x - Math.sin(p.heading) * right, y: p.y + Math.cos(p.heading) * right };
}

/** Точка относительно отрезка: доля пути, расстояние вправо и до самого отрезка. */
export function project(a: LinePoint, b: LinePoint, x: number, y: number): { t: number; side: number; off: number } {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const length = Math.hypot(dx, dy) || 1;
  const t = clamp(((x - a.x) * dx + (y - a.y) * dy) / (length * length), 0, 1);
  return { t, side: ((y - a.y) * dx - (x - a.x) * dy) / length, off: Math.hypot(x - a.x - dx * t, y - a.y - dy * t) };
}

/** Прямые, соединённые дугами. closed: последняя точка соединяется с первой, а линия начинается с середины этого отрезка. */
export function roundedLine(way: readonly Waypoint[], closed = false): Line {
  const mid: Waypoint = [(way[0][0] + way[way.length - 1][0]) / 2, (way[0][1] + way[way.length - 1][1]) / 2];
  const all = closed ? [mid, ...way, mid] : way;
  const out: LinePoint[] = [];
  let x = all[0][0];
  let y = all[0][1];
  const straight = (tx: number, ty: number) => {
    const length = Math.hypot(tx - x, ty - y);
    const heading = Math.atan2(ty - y, tx - x);
    const n = Math.max(Math.ceil(length / STEP), 1);
    for (let i = out.length ? 1 : 0; i <= n && length > 1e-6; i++) out.push({ x: x + ((tx - x) * i) / n, y: y + ((ty - y) * i) / n, z: 0, heading });
    x = tx;
    y = ty;
    return heading;
  };
  for (let i = 1; i < all.length - 1; i++) {
    const [cx, cy, r = 1] = all[i];
    const before = Math.atan2(cy - all[i - 1][1], cx - all[i - 1][0]);
    const after = Math.atan2(all[i + 1][1] - cy, all[i + 1][0] - cx);
    const turn = Math.atan2(Math.sin(after - before), Math.cos(after - before));
    const cut = r * Math.tan(Math.abs(turn) / 2);
    straight(cx - Math.cos(before) * cut, cy - Math.sin(before) * cut);
    const way = Math.sign(turn);
    const ox = x - Math.sin(before) * r * way;
    const oy = y + Math.cos(before) * r * way;
    const n = Math.max(Math.ceil((Math.abs(turn) * r) / STEP), 1);
    for (let k = 1; k <= n; k++) {
      const heading = before + (turn * k) / n;
      out.push({ x: ox + Math.sin(heading) * r * way, y: oy - Math.cos(heading) * r * way, z: 0, heading });
    }
    x = out[out.length - 1].x;
    y = out[out.length - 1].y;
  }
  straight(all[all.length - 1][0], all[all.length - 1][1]);
  return new Line(out);
}

/** Плавный переход из одной точки с направлением в другую. */
export function blend(a: LinePoint, b: LinePoint, reach = 0.5): Line {
  const length = Math.hypot(b.x - a.x, b.y - a.y);
  const k = length * reach;
  const xs = [a.x, a.x + Math.cos(a.heading) * k, b.x - Math.cos(b.heading) * k, b.x];
  const ys = [a.y, a.y + Math.sin(a.heading) * k, b.y - Math.sin(b.heading) * k, b.y];
  const n = Math.max(Math.ceil(length / 1.2), 4);
  const out: LinePoint[] = [];
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    const u = 1 - t;
    const mix = (v: number[]) => u * u * u * v[0] + 3 * u * u * t * v[1] + 3 * u * t * t * v[2] + t * t * t * v[3];
    const slope = (v: number[]) => u * u * (v[1] - v[0]) + 2 * u * t * (v[2] - v[1]) + t * t * (v[3] - v[2]);
    out.push({ x: mix(xs), y: mix(ys), z: a.z + (b.z - a.z) * t, heading: Math.atan2(slope(ys), slope(xs)) });
  }
  return new Line(out);
}
