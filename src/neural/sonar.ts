import { clamp } from '../core/math.ts';
import { DEFAULT_VEHICLE } from '../core/vehicle.ts';
import type { Blob } from './perception.ts';

/** Сколько датчиков вокруг машины и докуда они достают, м. */
export const SECTORS = 16;
export const SONAR_REACH = 1.9;
/** На сколько точек делится каждый датчик. */
export const SPLIT = 8;
/** Скругление углов кузова, м. */
const ROUND = 0.5;
const CORE = { along: DEFAULT_VEHICLE.length / 2 - ROUND, across: DEFAULT_VEHICLE.width / 2 - ROUND };
/** На каком расстоянии от кузова датчики одинаковой ширины, м. */
const EVEN = 0.7;

/** Точка кузова и куда от неё смотреть наружу. */
interface Skin {
  forward: number;
  right: number;
  out: [number, number];
}

/** Обход кузова по часовой стрелке от середины носа. Датчик i занимает точки от i * SPLIT до (i + 1) * SPLIT включительно. */
const SKIN: readonly Skin[] = walk();

/** Точка в distance метрах от кузова. k: номер точки обхода. */
export function around(k: number, distance: number): { forward: number; right: number } {
  const { forward, right, out } = SKIN[k % SKIN.length];
  return { forward: forward + out[0] * distance, right: right + out[1] * distance };
}

/** Парктроник: сколько метров от каждого датчика до ближайшей машины или человека, которых видит сеть. Не дальше SONAR_REACH. */
export function sonar(things: readonly Blob[]): number[] {
  const out = new Array<number>(SECTORS).fill(SONAR_REACH);
  for (const b of things) {
    if (Math.hypot(b.forward, b.right) > 8) continue;
    for (const [f, r] of outline(b)) {
      const [qf, qr] = [clamp(f, -CORE.along, CORE.along), clamp(r, -CORE.across, CORE.across)];
      const distance = Math.max(Math.hypot(f - qf, r - qr) - ROUND, 0.05);
      if (distance >= SONAR_REACH) continue;
      let near = 0;
      let least = Infinity;
      SKIN.forEach((s, k) => {
        const d = Math.hypot(s.forward - f, s.right - r);
        if (d < least) [least, near] = [d, k];
      });
      const sector = Math.floor(near / SPLIT);
      out[sector] = Math.min(out[sector], distance);
    }
  }
  return out;
}

/** Точки по краю предмета, не реже чем через 40 см. */
function outline({ forward, right, angle, length, width }: Blob): [number, number][] {
  const [c, s] = [Math.cos(angle), Math.sin(angle)];
  const put = (a: number, b: number): [number, number] => [forward + a * c - b * s, right + a * s + b * c];
  const out: [number, number][] = [];
  const [along, across] = [length, width].map((v) => Math.ceil(v / 0.4));
  for (let i = 0; i <= along; i++) for (const side of [-0.5, 0.5]) out.push(put((i / along - 0.5) * length, side * width));
  for (let i = 1; i < across; i++) for (const side of [-0.5, 0.5]) out.push(put(side * length, (i / across - 0.5) * width));
  return out;
}

function walk(): Skin[] {
  const { along, across } = CORE;
  const arc = (Math.PI / 2) * (ROUND + EVEN);
  const count = SECTORS * SPLIT;
  const total = 4 * (along + across + arc);
  return Array.from({ length: count }, (_, k) => {
    let s = (k / count) * total;
    // Половина носа, угол, борт, угол, корма, угол, борт, угол и вторая половина носа.
    const parts: [number, (t: number) => Skin][] = [
      [across, (t) => side(along, t * across, 0)],
      [arc, (t) => side(along, across, (t * Math.PI) / 2)],
      [along * 2, (t) => side(along - t * along * 2, across, Math.PI / 2)],
      [arc, (t) => side(-along, across, ((1 + t) * Math.PI) / 2)],
      [across * 2, (t) => side(-along, across - t * across * 2, Math.PI)],
      [arc, (t) => side(-along, -across, ((2 + t) * Math.PI) / 2)],
      [along * 2, (t) => side(-along + t * along * 2, -across, (3 * Math.PI) / 2)],
      [arc, (t) => side(along, -across, ((3 + t) * Math.PI) / 2)],
      [across, (t) => side(along, (t - 1) * across, 0)],
    ];
    for (const [length, at] of parts) {
      if (s < length) return at(s / length);
      s -= length;
    }
    return side(along, 0, 0);
  });
}

function side(forward: number, right: number, angle: number): Skin {
  const out: [number, number] = [Math.cos(angle), Math.sin(angle)];
  return { forward: forward + out[0] * ROUND, right: right + out[1] * ROUND, out };
}
