import { clamp, lerp } from '../core/math.ts';
import { DEFAULT_VEHICLE, understeer } from '../core/vehicle.ts';
import type { SeenObject } from './objects.ts';
import type { Blob } from './perception.ts';
import type { Tracked } from './watch.ts';

/** Страховка начинает следить за машиной только быстрее этой скорости, м/с: в городе сеть справляется сама. */
const MIN_SPEED = 11.5;
/** Какой просвет до бампера держать, м. */
const GAP = 4;
/** Ближе этого вбок машину не объехать, м. */
const SIDE = 2.4;
/** Человек ближе этого вбок от нашего пути: ждём, м. */
const PERSON_SIDE = 2.2;
/** Машину дальше этого учитываем, только если сеть видит её не первый раз, м. */
const DISTANT = 50;
/** Сколько секунд помнить машину, если сеть на миг перестала её видеть. */
const MEMORY = 0.5;

/**
 * Не даёт на скорости въехать в машину, которую сеть сама видит перед собой.
 * Знает только ответ сети и показания своей машины, настоящих положений не получает.
 */
export class KeepDistance {
  private lead: { forward: number; right: number; speed: number; seen: number; at: number } | null = null;

  reset(): void {
    this.lead = null;
  }

  /** Наибольшая безопасная скорость, м/с. now: время в секундах, steer: угол колёс, рад. path: насколько правее пройдёт наш путь через столько метров. */
  limit(cars: readonly Tracked[], speed: number, steer: number, now: number, aggression = 0, path?: (forward: number) => number): number {
    let { lead } = this;
    if (lead) {
      const dt = now - lead.at;
      if (dt < 0 || dt > MEMORY) lead = null;
      else lead = { ...lead, forward: lead.forward + (lead.speed - speed) * dt, at: now };
    }

    const bend = Math.tan(steer) / DEFAULT_VEHICLE.wheelbase / understeer(speed) / 2;
    let next: Tracked | null = null;
    for (const car of cars) {
      if (car.forward < 1 || Math.abs(car.right - (path?.(car.forward) ?? bend * car.forward ** 2)) > SIDE) continue;
      if (car.forward > DISTANT && car.speedForward === undefined) continue;
      if (!next || car.forward < next.forward) next = car;
    }

    if (next) {
      const same = lead && Math.abs(next.forward - lead.forward) < 4 + next.forward / 25 && Math.abs(next.right - lead.right) < 2;
      if (lead && same) {
        // Место прыгает на клетку, поэтому скорость уточняем понемногу.
        const miss = next.forward - lead.forward;
        lead = { forward: lerp(lead.forward, next.forward, 0.5), right: next.right, speed: Math.max(next.forward > DISTANT ? lerp(lead.speed + miss * 0.2, next.speedForward ?? lead.speed, 0.2) : lead.speed + miss * 0.8, 0), seen: now, at: now };
      } else if (lead || speed > MIN_SPEED) {
        // На автобане сближаемся быстро, ждать, пока скорость посчитается по перемещению, некогда.
        lead = { forward: next.forward, right: next.right, speed: Math.max(Math.min(next.speedForward ?? next.firstSpeed ?? Infinity, speed - 5), 0), seen: now, at: now };
      }
    } else if (lead && (now - lead.seen > MEMORY || Math.abs(lead.right) > SIDE)) {
      lead = null;
    }
    this.lead = lead;
    if (!lead) {
      // В городе только последний рубеж: успеть затормозить, даже если машина впереди стоит.
      let limit = Infinity;
      for (const { forward, right } of cars) {
        if (forward < 2.5 || Math.abs(right - bend * forward ** 2) > 1.2) continue;
        limit = Math.min(limit, Math.sqrt(12 * Math.max(forward - DEFAULT_VEHICLE.length - 1, 0)));
      }
      return limit;
    }

    const room = lead.forward - DEFAULT_VEHICLE.length - GAP + 1.5 * aggression;
    return Math.max(lead.speed + Math.min(0.7 * room, Math.sqrt((speed > 28 ? 10 : 8) * Math.max(room, 0))), 0);
  }
}

/** На сколько секунд вперёд смотреть, не пересечётся ли наш путь с чужим. */
const FORESEE = 2.4;
/** Запас вокруг машины при таком предсказании, м. */
const CLEARANCE = 0.35;
/** Медленнее этого, м/с, машина считается стоящей: сама она к нам не приедет. */
const MOVING = 1.2;

/**
 * С какой скоростью можно ехать, чтобы пропустить машину, которая едет наперерез, м/с.
 * Место и скорость машин даёт Watch. Попутными занимается KeepDistance.
 */
export function yieldToCars(cars: readonly Blob[], speed: number, steer: number): number {
  const bend = Math.tan(steer) / DEFAULT_VEHICLE.wheelbase / understeer(speed);
  // Стоя на месте, проверяем, что будет, если тронуться.
  const pace = Math.max(speed, 3);
  let limit = Infinity;
  for (const car of cars) {
    const { speedForward: vf, speedRight: vr } = car as Partial<SeenObject>;
    if (vf === undefined || vr === undefined || Math.hypot(vf, vr) < MOVING) continue;
    if (car.forward < -1 || Math.abs(Math.sin(Math.atan2(vr, vf))) < 0.35) continue;
    const angle = Math.atan2(vr, vf);
    for (let t = 0.2; t <= FORESEE; t += 0.2) {
      const s = pace * t;
      const turn = bend * s;
      const me = { forward: s * Math.cos(turn / 2), right: s * Math.sin(turn / 2), angle: turn };
      if (!touches(me, { forward: car.forward + vf * t, right: car.right + vr * t, angle })) continue;
      limit = Math.min(limit, Math.sqrt(6 * Math.max(s - 2, 0)));
      break;
    }
  }
  // Почти остановились: лучше постоять и пропустить, чем ползти под удар.
  return limit < 2.5 || (speed < 1 && limit < Infinity) ? 0 : limit;
}

interface Spot {
  forward: number;
  right: number;
  angle: number;
}

/** Задевают ли друг друга две машины обычного размера: каждая заменена тремя кругами. */
function touches(a: Spot, b: Spot): boolean {
  const { length, width } = DEFAULT_VEHICLE;
  const reach = (length - width) / 2;
  for (const i of [-reach, 0, reach]) {
    for (const k of [-reach, 0, reach]) {
      const df = a.forward + Math.cos(a.angle) * i - b.forward - Math.cos(b.angle) * k;
      const dr = a.right + Math.sin(a.angle) * i - b.right - Math.sin(b.angle) * k;
      if (Math.hypot(df, dr) < width + CLEARANCE) return true;
    }
  }
  return false;
}

/** С какой скоростью можно ехать, чтобы остановиться перед людьми, которых сеть видит на пути или у самого его края, м/с. */
export function yieldToPeople(people: readonly Blob[], speed: number, steer: number): number {
  const bend = Math.tan(steer) / DEFAULT_VEHICLE.wheelbase / understeer(speed) / 2;
  const nose = DEFAULT_VEHICLE.length / 2;
  let limit = Infinity;
  for (const person of people) {
    const { forward, right } = person;
    if (forward < nose - 0.5 || forward > 22) continue;
    const side = right - bend * forward ** 2;
    // Кто идёт к нашему пути, тот может оказаться на нём, пока мы доедем.
    const walk = (person as Partial<SeenObject>).speedRight ?? 0;
    const later = side + clamp(walk, -2, 2) * Math.min((forward - nose) / Math.max(speed, 2), 1.5);
    if (Math.min(Math.abs(side), Math.abs(later)) > PERSON_SIDE && side * later > 0) continue;
    limit = Math.min(limit, Math.sqrt(9 * Math.max(forward - nose - 1.8, 0)));
  }
  return limit;
}
