import type { Mark } from './markings.ts';

/**
 * Размеры шоссе, м. Боковые расстояния считаются от разделителя: + наружу из города, - к городу.
 * Правая полоса внутренней стороны совпадает с полосой обычной улицы, поэтому съезды стыкуются без излома.
 */
export const HIGHWAY = {
  /** Насколько разделитель вынесен наружу от крайней линии сетки. */
  shift: 5,
  halfWidth: 9,
  rightLane: 7,
  leftLane: 3,
  /** Радиус дуги по разделителю. */
  radius: 59,
  /** Просвет в ограждении напротив съезда, в обе стороны. */
  gap: 15,
  /** Скорость потока, м/с. */
  speed: 27,
} as const;

/** За сколько метров до угла сетки начинается дуга. */
export const CORNER_INSET = HIGHWAY.radius - HIGHWAY.shift;

/** Прямой кусок ограждения. */
export interface Rail {
  x: number;
  y: number;
  heading: number;
  length: number;
  median: boolean;
}

/** Кольцевое шоссе вокруг города: квадрат со скруглёнными углами. s: метры по часовой стрелке, d: вбок от разделителя. */
export class Highway {
  readonly length: number;
  readonly marks: Mark[];
  readonly rails: Rail[];
  /** Метры вдоль шоссе, где к нему подходят улицы. */
  readonly gates: number[];
  private readonly center: number;
  /** Половина прямого участка. */
  private readonly half: number;
  private readonly side: number;

  /** ramps: точки, где к шоссе подходят улицы. */
  constructor(citySide: number, ramps: { x: number; y: number }[]) {
    this.center = citySide / 2;
    this.half = this.center + HIGHWAY.shift - HIGHWAY.radius;
    this.side = this.half * 2 + (Math.PI / 2) * HIGHWAY.radius;
    this.length = this.side * 4;
    this.gates = ramps.map((r) => this.locate(r.x, r.y).s);
    const open = (s: number) => this.gates.some((g) => Math.abs(this.ahead(g, s)) < HIGHWAY.gap);
    this.marks = this.paint(open);
    this.rails = this.fence(open);
  }

  /** Положение точки относительно шоссе. */
  locate(x: number, y: number): { s: number; d: number } {
    // Поворачиваем так, чтобы точка оказалась у верхней стороны или у дуги справа от неё.
    let px = x - this.center;
    let py = y - this.center;
    let quarter = 0;
    const { half } = this;
    const { radius } = HIGHWAY;
    while (quarter < 3 && !(-py >= Math.abs(px) || (px > half && -py > half)) ) {
      [px, py] = [py, -px];
      quarter++;
    }
    if (px < -half && -py > half) {
      // Дуга перед этой стороной относится к предыдущей четверти.
      [px, py] = [-py, px];
      quarter = (quarter + 3) % 4;
    }
    const base = quarter * this.side;
    if (px <= half) return { s: base + px + half, d: -py - half - radius };
    const ax = px - half;
    const ay = -py - half;
    return { s: base + half * 2 + Math.atan2(ax, ay) * radius, d: Math.hypot(ax, ay) - radius };
  }

  pointAt(s: number, d: number): { x: number; y: number; heading: number } {
    const { half, side, center } = this;
    const { radius } = HIGHWAY;
    const at = ((s % this.length) + this.length) % this.length;
    const quarter = Math.min(Math.floor(at / side), 3);
    const t = at - quarter * side;
    let px: number;
    let py: number;
    let heading = 0;
    if (t <= half * 2) {
      px = t - half;
      py = -(half + radius + d);
    } else {
      heading = (t - half * 2) / radius;
      px = half + Math.sin(heading) * (radius + d);
      py = -(half + Math.cos(heading) * (radius + d));
    }
    for (let i = 0; i < quarter; i++) [px, py] = [-py, px];
    return { x: center + px, y: center + py, heading: heading + (quarter * Math.PI) / 2 };
  }

  contains(x: number, y: number): boolean {
    return Math.abs(this.locate(x, y).d) <= HIGHWAY.halfWidth;
  }

  /** Расстояние от одной точки кольца до другой по короткой стороне, + по часовой стрелке. */
  ahead(from: number, to: number): number {
    const gap = (((to - from) % this.length) + this.length) % this.length;
    return gap > this.length / 2 ? gap - this.length : gap;
  }

  private paint(open: (s: number) => boolean): Mark[] {
    const out: Mark[] = [];
    const line = (d: number, step: number, dash: number) => {
      const count = Math.round(this.length / step);
      for (let i = 0; i < count; i++) {
        const s = (i * this.length) / count;
        if (d < -8 && open(s)) continue;
        const p = this.pointAt(s, d);
        // На дуге отрезок длиннее или короче, чем по разделителю.
        out.push({ x: p.x, y: p.y, w: dash * (1 + Math.max(d, 0) / HIGHWAY.radius), d: 0.18, turn: p.heading });
      }
    };
    for (const side of [-1, 1]) {
      line(side * 1.25, 3, 3.05);
      line(side * 5, 12, 4);
      line(side * 8.65, 3, 3.05);
    }
    return out;
  }

  private fence(open: (s: number) => boolean): Rail[] {
    const out: Rail[] = [];
    for (const d of [0, HIGHWAY.halfWidth + 0.35, -HIGHWAY.halfWidth - 0.35]) {
      const count = Math.round(this.length / 2);
      const length = ((this.length / count) * (HIGHWAY.radius + Math.max(d, 0))) / HIGHWAY.radius + 0.05;
      for (let i = 0; i < count; i++) {
        const s = (i * this.length) / count;
        if (d < 0 && open(s)) continue;
        out.push({ ...this.pointAt(s, d), length, median: d === 0 });
      }
    }
    return out;
  }
}
