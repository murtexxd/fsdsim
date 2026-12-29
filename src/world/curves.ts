import type { Rng } from '../core/math.ts';

/** Прямые концы изогнутой улицы: у перекрёстков всё как обычно, м. */
const BEND_ENDS = 13;
const DIAGONAL = Math.PI / 4;

/** Улица между двумя перекрёстками, которая отклоняется от прямой. */
export interface Bend {
  /** bow: дуга в одну сторону, wave: змейка. */
  kind: 'bow' | 'wave';
  /** Наибольшее отклонение вправо по ходу, м. */
  height: number;
}

/** Отклонение оси изогнутой улицы от прямой и его наклон. Вправо со знаком плюс, along от начала участка. */
export function bendAt({ kind, height }: Bend, along: number, pitch: number): { side: number; slope: number } {
  const length = pitch - BEND_ENDS * 2;
  const t = (along - BEND_ENDS) / length;
  if (t <= 0 || t >= 1) return { side: 0, slope: 0 };
  const a = t * Math.PI * 2;
  const k = (Math.PI * 2) / length;
  if (kind === 'bow') return { side: (height * (1 - Math.cos(a))) / 2, slope: (height * k * Math.sin(a)) / 2 };
  const scale = height * 0.77;
  return { side: scale * Math.sin(a) * (1 - Math.cos(a)), slope: scale * k * (Math.cos(a) - Math.cos(2 * a)) };
}

export function randomBend(rng: Rng): Bend {
  const sign = rng.chance(0.5) ? 1 : -1;
  return rng.chance(0.7) ? { kind: 'bow', height: sign * rng.range(4, 7.5) } : { kind: 'wave', height: sign * rng.range(2, 2.8) };
}

/**
 * Плавный угол вместо перекрёстка: две улицы переходят друг в друга большой дугой или диагональю через квартал.
 * Координаты от угла сетки: u вдоль одной улицы, v вдоль другой. Фигура симметрична, поэтому считаем половину с u >= v.
 */
export class Corner {
  /** За сколько метров до угла улица уходит с прямой. */
  readonly inset: number;
  /** Радиус закруглений. Если он равен inset, прямой диагонали между ними нет. */
  readonly radius: number;
  /** Диагональ лежит на прямой u + v = chord. */
  private readonly chord: number;

  constructor(inset: number, radius: number) {
    this.inset = inset;
    this.radius = radius;
    this.chord = inset - radius * Math.tan(DIAGONAL / 2);
  }

  /** Длина по оси от прямой до прямой. */
  get length(): number {
    return 2 * DIAGONAL * this.radius + Math.max(this.chord * Math.SQRT2 - 2 * this.radius * Math.tan(DIAGONAL / 2), 0);
  }

  /** Расстояние от оси: плюс к углу сетки, минус внутрь квартала. tilt: насколько дорога уже повернула. */
  locate(u: number, v: number): { side: number; tilt: number } {
    if (v > u) [u, v] = [v, u];
    if (u >= this.inset) return { side: -v, tilt: 0 };
    const du = this.inset - u;
    const dv = this.radius - v;
    const tilt = Math.atan2(du, dv);
    if (dv > 0 && tilt <= DIAGONAL) return { side: Math.hypot(du, dv) - this.radius, tilt };
    return { side: (this.chord - u - v) / Math.SQRT2, tilt: DIAGONAL };
  }

  /** Точка оси, которая отстоит от угла на u, не дальше середины. */
  axis(u: number): { u: number; v: number; tilt: number } {
    const at = Math.max(u, this.chord / 2);
    if (at >= this.inset) return { u: at, v: 0, tilt: 0 };
    const tilt = Math.asin(Math.min((this.inset - at) / this.radius, 1));
    if (tilt <= DIAGONAL) return { u: at, v: this.radius * (1 - Math.cos(tilt)), tilt };
    return { u: at, v: this.chord - at, tilt: DIAGONAL };
  }

  /** Линия на расстоянии side от оси, от прямой вдоль u до прямой вдоль v. */
  path(side: number): { u: number; v: number; tilt: number }[] {
    const half = [];
    const steps = Math.max(5, Math.ceil((this.radius * DIAGONAL) / 1.5));
    for (let i = 0; i <= steps; i++) {
      const tilt = (DIAGONAL * i) / steps;
      const r = this.radius + side;
      half.push({ u: this.inset - Math.sin(tilt) * r, v: this.radius - Math.cos(tilt) * r, tilt });
    }
    const rest = half.map(({ u, v, tilt }) => ({ u: v, v: u, tilt: Math.PI / 2 - tilt })).reverse();
    const a = half[half.length - 1];
    const b = rest[0];
    const gap = Math.hypot(b.u - a.u, b.v - a.v);
    const line = [];
    for (let d = 2; d < gap - 1; d += 2) line.push({ u: a.u + ((b.u - a.u) * d) / gap, v: a.v + ((b.v - a.v) * d) / gap, tilt: DIAGONAL });
    return [...half, ...line, ...(gap < 0.01 ? rest.slice(1) : rest)];
  }
}

export function randomCorner(rng: Rng): Corner {
  const inset = rng.range(42, 56);
  return new Corner(inset, rng.chance(0.45) ? inset : rng.range(18, 26));
}
