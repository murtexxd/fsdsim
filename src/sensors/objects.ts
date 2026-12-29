import type { Simulation } from '../core/simulation.ts';
import { DEFAULT_VEHICLE } from '../core/vehicle.ts';
import { PARKED } from '../world/parking.ts';
import { DIR_X, DIR_Y } from '../world/roadNetwork.ts';
import { VIEW } from './viewGrid.ts';

/**
 * Правильный список машин и людей вокруг: по нему сеть учится отвечать «где кто стоит и куда едет».
 * Это ответ для обучения. На вход сети и на экран он не попадает. Поля читает training/train.py.
 */
export const CAR_SLOTS = 48;
/** Вперёд и вправо от нас, м; направление, рад; скорость по земле вперёд и вправо, м/с; закрыта ли она от нас. */
export const CAR_FIELDS = 6;
export const PERSON_SLOTS = 32;
/** То же без направления. */
export const PERSON_FIELDS = 5;

/** Где стоит передняя камера: из неё проверяем, кто кого закрывает, м вперёд от центра машины. */
const EYE = 0.6;
const BACK = VIEW.rows * VIEW.cell - VIEW.ahead;
/** Дом закрывает предмет, если луч упёрся в стену раньше, чем за столько метров до него. */
const WALL_GAP = 0.5;

interface Box {
  x: number;
  y: number;
  cos: number;
  sin: number;
  heading: number;
  halfLength: number;
  halfWidth: number;
  vx: number;
  vy: number;
}

/** Пустые строки заполнены NaN. */
export function listObjects(sim: Simulation): { cars: Float32Array; people: Float32Array } {
  const { city, traffic, vehicle: me } = sim;
  const cos = Math.cos(me.heading);
  const sin = Math.sin(me.heading);
  const eyeX = me.x + cos * EYE;
  const eyeY = me.y + sin * EYE;
  const forward = (x: number, y: number) => x * cos + y * sin;
  const right = (x: number, y: number) => y * cos - x * sin;
  const inside = (x: number, y: number) => {
    const f = forward(x - me.x, y - me.y);
    return f < VIEW.ahead && f > -BACK && Math.abs(right(x - me.x, y - me.y)) < VIEW.side;
  };
  const walled = (x: number, y: number) => {
    const dist = Math.hypot(x - eyeX, y - eyeY);
    return dist > 1 && city.sight.raycast(eyeX, eyeY, (x - eyeX) / dist, (y - eyeY) / dist, dist) < dist - WALL_GAP;
  };

  const boxes: Box[] = [];
  for (const { vehicle: v } of traffic.cars) {
    if (Math.hypot(v.x - me.x, v.y - me.y) > VIEW.ahead + 20) continue;
    const c = Math.cos(v.heading);
    const s = Math.sin(v.heading);
    boxes.push({
      x: v.x, y: v.y, cos: c, sin: s, heading: v.heading, halfLength: DEFAULT_VEHICLE.length / 2, halfWidth: DEFAULT_VEHICLE.width / 2,
      vx: c * v.speed - s * v.slide, vy: s * v.speed + c * v.slide,
    });
  }
  for (const bay of city.parking.near(me.x, me.y, VIEW.ahead)) {
    for (const { car, dir } of bay.slots) {
      if (car) boxes.push({ x: car.x, y: car.y, cos: DIR_X[dir], sin: DIR_Y[dir], heading: (dir * Math.PI) / 2, halfLength: PARKED.length / 2, halfWidth: PARKED.width / 2, vx: 0, vy: 0 });
    }
  }

  const cars = new Float32Array(CAR_SLOTS * CAR_FIELDS).fill(NaN);
  const near = boxes.filter((b) => inside(b.x, b.y)).sort((a, b) => Math.hypot(a.x - me.x, a.y - me.y) - Math.hypot(b.x - me.x, b.y - me.y));
  near.slice(0, CAR_SLOTS).forEach((b, i) => {
    // Машину видно, если видна хотя бы четверть её точек. Крыши почти на высоте камеры, поэтому сквозь соседей не заглянуть.
    let seen = 0;
    let points = 0;
    for (const a of [-0.9, 0, 0.9]) {
      for (const s of [-0.9, 0.9]) {
        const x = b.x + b.cos * b.halfLength * a - b.sin * b.halfWidth * s;
        const y = b.y + b.sin * b.halfLength * a + b.cos * b.halfWidth * s;
        points++;
        if (!walled(x, y) && !boxes.some((o) => o !== b && crosses(o, eyeX, eyeY, x, y))) seen++;
      }
    }
    cars.set([forward(b.x - me.x, b.y - me.y), right(b.x - me.x, b.y - me.y), b.heading - me.heading, forward(b.vx, b.vy), right(b.vx, b.vy), +(seen / points < 0.25)], i * CAR_FIELDS);
  });

  const people = new Float32Array(PERSON_SLOTS * PERSON_FIELDS).fill(NaN);
  traffic.pedestrians
    .filter((p) => inside(p.x, p.y))
    .sort((a, b) => Math.hypot(a.x - me.x, a.y - me.y) - Math.hypot(b.x - me.x, b.y - me.y))
    .slice(0, PERSON_SLOTS)
    // Человек выше машин, поэтому закрывают его только дома.
    .forEach((p, i) => people.set([forward(p.x - me.x, p.y - me.y), right(p.x - me.x, p.y - me.y), forward(p.vx, p.vy), right(p.vx, p.vy), +walled(p.x, p.y)], i * PERSON_FIELDS));
  return { cars, people };
}

/** Проходит ли отрезок через машину. */
function crosses(b: Box, x0: number, y0: number, x1: number, y1: number): boolean {
  const ax = (x0 - b.x) * b.cos + (y0 - b.y) * b.sin;
  const ay = (y0 - b.y) * b.cos - (x0 - b.x) * b.sin;
  const dx = (x1 - x0) * b.cos + (y1 - y0) * b.sin;
  const dy = (y1 - y0) * b.cos - (x1 - x0) * b.sin;
  let enter = 0;
  let leave = 1;
  for (const [p, d, half] of [[ax, dx, b.halfLength], [ay, dy, b.halfWidth]]) {
    if (Math.abs(d) < 1e-9) {
      if (Math.abs(p) > half) return false;
      continue;
    }
    const t0 = (-half - p) / d;
    const t1 = (half - p) / d;
    enter = Math.max(enter, Math.min(t0, t1));
    leave = Math.min(leave, Math.max(t0, t1));
  }
  return enter < leave;
}
