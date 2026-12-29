import type { Rng } from '../core/math.ts';
import type { Simulation } from '../core/simulation.ts';
import { REAR_TO_CENTER, Space } from '../parking/space.ts';

/** Доля снимков у парковок и доля снимков под случайным углом, а не вдоль дороги. */
const NEAR_PARKING = 0.8;
const ANY_ANGLE = 0.55;

/**
 * Ставит машину в случайное место под случайным углом. Один такой кадр учит зрение лучше,
 * чем сотня соседних кадров поездки: те почти одинаковы. false, если подходящего места не нашлось.
 */
export function placeAnywhere(sim: Simulation, rng: Rng, centerX: number, centerY: number): boolean {
  const { city, vehicle: v, traffic } = sim;
  const bays = city.parking.near(centerX, centerY, 90);
  for (let attempt = 0; attempt < 40; attempt++) {
    let x: number;
    let y: number;
    let along: number;
    if (bays.length > 0 && rng.chance(NEAR_PARKING)) {
      const bay = bays[rng.int(bays.length)];
      const slot = bay.slots[rng.int(bay.slots.length)];
      along = (bay.dir * Math.PI) / 2;
      const ahead = rng.range(-16, 16);
      // Вправо от полосы парковка, значит дорога слева.
      const left = rng.range(0, bay.depth / 2 + 7.5);
      x = slot.x + Math.cos(along) * ahead + Math.sin(along) * left;
      y = slot.y + Math.sin(along) * ahead - Math.cos(along) * left;
    } else {
      x = centerX + rng.range(-70, 70);
      y = centerY + rng.range(-70, 70);
      along = (city.roads.nearestLane(x, y, 0).lane & 3) * (Math.PI / 2);
    }
    const heading = rng.chance(ANY_ANGLE)
      ? rng.range(-Math.PI, Math.PI)
      : along + (rng.chance(0.4) ? Math.PI : 0) + rng.normal() * 0.12;

    const rear = { x: x - Math.cos(heading) * REAR_TO_CENTER, y: y - Math.sin(heading) * REAR_TO_CENTER, heading };
    if (!new Space(city, x, y, 5).fits(rear, 0.05)) continue;
    if (traffic.cars.some(({ vehicle: c }) => Math.hypot(c.x - x, c.y - y) < 4.5)) continue;
    if (traffic.pedestrians.some((p) => Math.hypot(p.x - x, p.y - y) < 2.6)) continue;
    v.place(x, y, heading);
    return true;
  }
  return false;
}
