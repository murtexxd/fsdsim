import { lerp } from '../core/math.ts';
import { DEFAULT_VEHICLE, understeer } from '../core/vehicle.ts';
import type { Blob } from './perception.ts';

/** Страховка начинает следить за машиной только быстрее этой скорости, м/с: в городе сеть справляется сама. */
const MIN_SPEED = 11.5;
/** Какой просвет до бампера держать, м. */
const GAP = 4;
/** Ближе этого вбок машину не объехать, м. */
const SIDE = 2.4;
/** Человек ближе этого вбок от нашего пути: ждём, м. */
const PERSON_SIDE = 2.2;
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

  /** Наибольшая безопасная скорость, м/с. now: время в секундах, steer: угол колёс, рад. */
  limit(cars: readonly Blob[], speed: number, steer: number, now: number, aggression = 0): number {
    let { lead } = this;
    if (lead) {
      const dt = now - lead.at;
      if (dt < 0 || dt > MEMORY) lead = null;
      else lead = { ...lead, forward: lead.forward + (lead.speed - speed) * dt, at: now };
    }

    const bend = Math.tan(steer) / DEFAULT_VEHICLE.wheelbase / understeer(speed) / 2;
    let next: Blob | null = null;
    for (const car of cars) {
      if (car.forward < 1 || Math.abs(car.right - bend * car.forward ** 2) > SIDE) continue;
      if (!next || car.forward < next.forward) next = car;
    }

    if (next) {
      const same = lead && Math.abs(next.forward - lead.forward) < 4 && Math.abs(next.right - lead.right) < 2;
      if (lead && same) {
        // Место прыгает на клетку, поэтому скорость уточняем понемногу.
        const miss = next.forward - lead.forward;
        lead = { forward: lerp(lead.forward, next.forward, 0.5), right: next.right, speed: Math.max(lead.speed + miss * 0.8, 0), seen: now, at: now };
      } else if (lead || speed > MIN_SPEED) {
        lead = { forward: next.forward, right: next.right, speed: Math.max(speed - 5, 0), seen: now, at: now };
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
    return Math.max(lead.speed + Math.min(0.7 * room, Math.sqrt(8 * Math.max(room, 0))), 0);
  }
}

/** С какой скоростью можно ехать, чтобы остановиться перед людьми, которых сеть видит на пути или у самого его края, м/с. */
export function yieldToPeople(people: readonly Blob[], speed: number, steer: number): number {
  const bend = Math.tan(steer) / DEFAULT_VEHICLE.wheelbase / understeer(speed) / 2;
  const nose = DEFAULT_VEHICLE.length / 2;
  let limit = Infinity;
  for (const { forward, right } of people) {
    if (forward < nose - 0.5 || forward > 22 || Math.abs(right - bend * forward ** 2) > PERSON_SIDE) continue;
    limit = Math.min(limit, Math.sqrt(9 * Math.max(forward - nose - 1.8, 0)));
  }
  return limit;
}
