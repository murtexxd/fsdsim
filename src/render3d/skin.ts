import * as THREE from 'three';
import { toCreasedNormals } from 'three/addons/utils/BufferGeometryUtils.js';
import { clamp } from '../core/math.ts';

export type Curve = (x: number) => number;
type Row = [number, number, number][];

/** Плавная кривая через точки [x, значение], x по возрастанию. Между точками не выпирает. */
export function curve(...keys: readonly (readonly [number, number])[]): Curve {
  const n = keys.length;
  const slope = keys.slice(1).map(([x, v], i) => (v - keys[i][1]) / (x - keys[i][0]));
  const tangent = keys.map((_, i) => {
    if (i === 0) return slope[0];
    if (i === n - 1) return slope[n - 2];
    const [a, b] = [slope[i - 1], slope[i]];
    return a * b <= 0 ? 0 : (2 * a * b) / (a + b);
  });
  return (x) => {
    if (x <= keys[0][0]) return keys[0][1];
    if (x >= keys[n - 1][0]) return keys[n - 1][1];
    let i = 0;
    while (x > keys[i + 1][0]) i++;
    const h = keys[i + 1][0] - keys[i][0];
    const t = (x - keys[i][0]) / h;
    const [t2, t3] = [t * t, t * t * t];
    return (2 * t3 - 3 * t2 + 1) * keys[i][1] + (t3 - 2 * t2 + t) * h * tangent[i] + (3 * t2 - 2 * t3) * keys[i + 1][1] + (t3 - t2) * h * tangent[i + 1];
  };
}

export interface SkinSpec {
  /** Корма и нос, м от середины машины. */
  rear: number;
  front: number;
  /** Высота посередине, высота плеча, где бок переходит в верх, и нижний край. */
  top: Curve;
  edge: Curve;
  bottom: Curve;
  /** Полуширина в самом широком месте и высота этого места. */
  half: Curve;
  waist: number;
  /** Насколько бок заваливается внутрь к плечу и к порогу, доля ширины. */
  lean: number;
  tuck: number;
  /** Насколько плоский верх: чем больше, тем резче плечо. */
  flat: number;
  /** Насколько края носа и кормы отступают назад от середины, м, и с какого расстояния от середины машины. */
  bow: { front: number; rear: number; from: number };
  /** Скругление торцов, м. */
  round: number;
  /** Рёбра и выпуклости: добавка к высоте верха и к ширине бока. */
  ridge?: (x: number, z: number) => number;
  crease?: (x: number, y: number) => number;
  /** Вырезы под колёса. */
  arches?: { at: readonly number[]; y: number; radius: number };
}

const SIDE_STEPS = 12;
const TOP_STEPS = 16;

/**
 * Плавная оболочка: сечения поперёк машины, натянутые вдоль неё. Детали кладутся прямо на неё лентами, поэтому повторяют изгибы кузова.
 */
export class Skin {
  private readonly spec: SkinSpec;

  constructor(spec: SkinSpec) {
    this.spec = spec;
  }

  private inset(x: number): number {
    const { rear, front, round } = this.spec;
    const d = clamp(Math.min(front - x, x - rear), 0, round);
    return round - Math.sqrt(round * round - (round - d) ** 2);
  }

  private low(x: number): number {
    const { bottom, arches } = this.spec;
    let y = bottom(x) + this.inset(x) * 0.6;
    for (const at of arches?.at ?? []) {
      const d = Math.abs(x - at);
      if (d <= arches!.radius + 1e-6) y = Math.max(y, arches!.y + Math.sqrt(Math.max(arches!.radius ** 2 - d * d, 0)));
    }
    return y;
  }

  /** Полуширина на этой высоте. */
  wide(x: number, y: number): number {
    const { half, edge, bottom, waist, lean, tuck, crease } = this.spec;
    const w = half(x) - this.inset(x);
    const e = edge(x) - this.inset(x) * 0.5;
    const t = y > waist ? lean * ((y - waist) / Math.max(e - waist, 0.02)) ** 2 : tuck * ((waist - y) / Math.max(waist - bottom(x), 0.02)) ** 2;
    return w * (1 - t) + (crease?.(x, y) ?? 0);
  }

  /** Высота верха на этом расстоянии вбок. */
  high(x: number, z: number): number {
    const { edge, top, flat, ridge } = this.spec;
    const cut = this.inset(x);
    const e = edge(x) - cut * 0.5;
    const t = Math.max(top(x) - cut * 0.8, e);
    const u = clamp(Math.abs(z) / this.wide(x, e), 0, 1);
    return e + (t - e) * Math.sqrt(1 - u ** flat) + (ridge?.(x, z) ?? 0) * (1 - u ** 4);
  }

  /** Сдвигает точку назад к краям: нос и корма в плане округлые. */
  private bend(x: number, z: number): number {
    const { bow, front, rear, half } = this.spec;
    const u = (z / half(x)) ** 2;
    if (x > bow.from) return x - bow.front * u * ((x - bow.from) / (front - bow.from)) ** 2;
    if (x < -bow.from) return x + bow.rear * u * ((x + bow.from) / (rear + bow.from)) ** 2;
    return x;
  }

  private contour(x: number): [number, number][] {
    const e = this.spec.edge(x) - this.inset(x) * 0.5;
    const from = Math.min(this.low(x), e - 0.005);
    const out: [number, number][] = [];
    for (let i = 0; i <= SIDE_STEPS; i++) {
      const y = from + ((e - from) * i) / SIDE_STEPS;
      out.push([this.wide(x, y), y]);
    }
    const z = this.wide(x, e);
    for (let i = 1; i <= TOP_STEPS; i++) {
      const at = z * Math.cos((i / TOP_STEPS) * (Math.PI / 2));
      out.push([at, this.high(x, at)]);
    }
    return out;
  }

  /** Вся оболочка. open: на каком участке убрать верх, чтобы в салоне не было видно крышки кузова. */
  shell(open?: { from: number; to: number; side: number }): THREE.BufferGeometry {
    const { rear, front, round, arches } = this.spec;
    const stations = new Set<number>();
    for (let i = 0; i <= 64; i++) stations.add(rear + ((front - rear) * i) / 64);
    for (let i = 0; i <= 6; i++) for (const d of [round * (1 - Math.cos((i / 6) * (Math.PI / 2)))]) stations.add(rear + d).add(front - d);
    for (const at of arches?.at ?? []) for (let i = 0; i <= 18; i++) stations.add(at + arches!.radius * Math.cos((i / 18) * Math.PI)).add(at + (arches!.radius + 0.004) * (i % 2 ? 1 : -1));
    const xs = [...stations].sort((a, b) => a - b).filter((x, i, all) => i === 0 || x - all[i - 1] > 1e-4);
    const mesh = new Soup();
    let last: Row | null = null;
    let was = 0;
    for (const x of xs) {
      const row = this.contour(x).map(([z, y]): [number, number, number] => [this.bend(x, z), y, z]);
      if (last) {
        for (let j = 0; j < row.length - 1; j++) {
          if (open && j >= SIDE_STEPS && was >= open.from && x <= open.to && row[j][2] < open.side) continue;
          mesh.both(last[j], row[j], row[j + 1], last[j + 1]);
        }
      }
      last = row;
      was = x;
    }
    // Торцы: ровная стенка, изогнутая так же, как нос и корма.
    for (const [x, out] of [[front, 1], [rear, -1]] as const) {
      const line = this.contour(x);
      for (let j = 0; j < line.length - 1; j++) {
        for (let k = 0; k < 8; k++) {
          const p = ([z, y]: [number, number], t: number): [number, number, number] => [this.bend(x, z * t), y, z * t];
          const quad = [p(line[j], k / 8), p(line[j], (k + 1) / 8), p(line[j + 1], (k + 1) / 8), p(line[j + 1], k / 8)] as const;
          if (out > 0) mesh.both(quad[1], quad[0], quad[3], quad[2]);
          else mesh.both(...quad);
        }
      }
    }
    return mesh.build(0.75);
  }

  /** Лента на обоих бортах от x0 до x1 между высотами low и high. */
  onSide(x0: number, x1: number, low: Curve, high: Curve, out = 0.004, steps = 24, rows = 6): THREE.BufferGeometry {
    return ribbon(steps, rows, (s, t) => {
      const x = x0 + (x1 - x0) * s;
      const y = low(x) + (Math.max(high(x), low(x)) - low(x)) * t;
      const z = this.wide(x, y) + out;
      return [this.bend(x, z), y, z];
    }, true);
  }

  /** Лента на верхе от x0 до x1 шириной по reach в каждую сторону. */
  onTop(x0: number, x1: number, reach: Curve, out = 0.005, steps = 24, columns = 16): THREE.BufferGeometry {
    return ribbon(steps, columns, (s, t) => {
      const x = x0 + (x1 - x0) * s;
      const z = reach(x) * (t * 2 - 1);
      const rise = (this.high(x + 0.01, z) - this.high(x - 0.01, z)) / 0.02;
      const long = Math.hypot(rise, 1);
      return [this.bend(x, z) - (rise / long) * out, this.high(x, z) + out / long, z];
    }, false);
  }

  /** Лента на носу (end 1) или корме (end -1) от z0 до z1 вбок. pair: повторить с другой стороны. */
  onEnd(end: 1 | -1, z0: number, z1: number, low: Curve, high: Curve, out = 0.006, pair = true, steps = 14, rows = 5): THREE.BufferGeometry {
    return ribbon(steps, rows, (s, t) => {
      const z = z0 + (z1 - z0) * s;
      const y = low(z) + (high(z) - low(z)) * t;
      return [this.faceX(end, z, y) + out * end, y, z];
    }, pair);
  }

  /** Где торец машины в этом месте, м вдоль неё. */
  faceX(end: 1 | -1, z: number, y: number): number {
    const { front, rear } = this.spec;
    const at = Math.abs(z);
    const inside = (x: number) => y >= this.low(x) - 1e-3 && (y <= this.spec.edge(x) - this.inset(x) * 0.5 ? at <= this.wide(x, y) : at <= this.wide(x, this.spec.edge(x)) && y <= this.high(x, at));
    let near = end > 0 ? front - 0.6 : rear + 0.6;
    let far = end > 0 ? front : rear;
    if (inside(far)) return this.bend(far, at);
    for (let i = 0; i < 24; i++) {
      const middle = (near + far) / 2;
      if (inside(middle)) near = middle;
      else far = middle;
    }
    return this.bend(near, at);
  }
}

/** Сетка steps на rows. mirror: сразу и зеркальная копия с другого борта. Лицом всегда наружу от машины. */
function ribbon(steps: number, rows: number, at: (s: number, t: number) => [number, number, number], mirror: boolean): THREE.BufferGeometry {
  const mesh = new Soup();
  const grid = Array.from({ length: steps + 1 }, (_, i) => Array.from({ length: rows + 1 }, (_, j) => at(i / steps, j / rows)));
  for (let i = 0; i < steps; i++) {
    for (let j = 0; j < rows; j++) {
      const quad = [grid[i][j], grid[i + 1][j], grid[i + 1][j + 1], grid[i][j + 1]] as const;
      if (mirror) mesh.both(...quad);
      else mesh.quad(...quad);
    }
  }
  return mesh.build(0.9);
}

type V = readonly [number, number, number];

/** Треугольники по одному; нормали потом сглаживаются. */
class Soup {
  private readonly at: number[] = [];

  /** Четырёхугольник, лицом наружу от середины машины. */
  quad(a: V, b: V, c: V, d: V): void {
    const u = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    const v = [d[0] - b[0], d[1] - b[1], d[2] - b[2]];
    const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    const middle = [(a[0] + c[0]) / 2, (a[1] + c[1]) / 2 - 0.55, (a[2] + c[2]) / 2];
    // По длине машина втрое больше, чем вширь, поэтому вдоль наружу считается слабее.
    const facing = n[0] * middle[0] * 0.15 + n[1] * middle[1] + n[2] * middle[2];
    const [p, q] = facing < 0 ? [d, b] : [b, d];
    this.triangle(a, p, c);
    this.triangle(a, c, q);
  }

  /** То же и зеркально с другого борта. */
  both(a: V, b: V, c: V, d: V): void {
    this.quad(a, b, c, d);
    const flip = ([x, y, z]: V): V => [x, y, -z];
    this.quad(flip(a), flip(b), flip(c), flip(d));
  }

  build(crease: number): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.at, 3));
    return toCreasedNormals(g, crease);
  }

  private triangle(a: V, b: V, c: V): void {
    // Вырожденные куски, где лента сходится в точку, пропускаем: нормали у них нет.
    const area = Math.hypot(
      (b[1] - a[1]) * (c[2] - a[2]) - (b[2] - a[2]) * (c[1] - a[1]),
      (b[2] - a[2]) * (c[0] - a[0]) - (b[0] - a[0]) * (c[2] - a[2]),
      (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]),
    );
    if (area > 1e-9) this.at.push(...a, ...b, ...c);
  }
}
