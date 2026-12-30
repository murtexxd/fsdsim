import type { Rng } from '../core/math.ts';
import type { Simulation } from '../core/simulation.ts';
import { REAR_TO_CENTER, Space } from '../parking/space.ts';

/** Доля снимков у парковок и доля снимков под случайным углом, а не вдоль дороги. */
const NEAR_PARKING = 0.4;
const ANY_ANGLE = 0.4;
/** Доля снимков, где люди идут прямо по дороге перед машиной. В обычной езде такого почти нет, а не заметить их нельзя. */
const ON_ROAD = 0.7;

/**
 * Ставит машину в случайное место под случайным углом. Один такой кадр учит зрение лучше,
 * чем сотня соседних кадров поездки: те почти одинаковы. false, если подходящего места не нашлось.
 */
export function placeAnywhere(sim: Simulation, rng: Rng, centerX: number, centerY: number): boolean {
  const { city, vehicle: v, traffic } = sim;
  const bays = city.parking.near(centerX, centerY, 90);
  const { country } = city.roads;
  const outside = sim.route.strand !== null;
  for (let attempt = 0; attempt < 40; attempt++) {
    let x: number;
    let y: number;
    let along: number;
    const spot = outside ? country!.sample(rng, centerX, centerY, 0, 160) : null;
    if (spot) {
      // За городом дороги редки: место берётся на них самих, на любой полосе автобана и на обочине.
      const p = city.roads.lanePoint(spot.lane, spot.offset);
      along = city.roads.laneHeading(spot.lane, spot.offset);
      const side = city.roads.strand(spot.lane)!.kind === 'autobahn' ? rng.range(-9, 4) : rng.range(-4, 1.5);
      const heading = rng.chance(ANY_ANGLE / 2) ? rng.range(-Math.PI, Math.PI) : along + rng.normal() * 0.12;
      x = p.x - Math.sin(along) * side;
      y = p.y + Math.cos(along) * side;
      if (traffic.cars.some(({ vehicle: c }) => Math.hypot(c.x - x, c.y - y) < 5)) continue;
      v.place(x, y, heading, p.z);
      city.roads.settle(v);
      return true;
    }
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

/** Для одного снимка выводит нескольких пешеходов на дорогу перед машиной. Возвращает функцию, которая ставит их обратно. */
export function sendPeopleOnRoad(sim: Simulation, rng: Rng): () => void {
  const { city, traffic, vehicle: v } = sim;
  if (!rng.chance(ON_ROAD)) return () => {};
  const cos = Math.cos(v.heading);
  const sin = Math.sin(v.heading);
  const cars = [
    ...traffic.cars.map((c) => c.vehicle),
    ...city.parking.near(v.x, v.y, 50).flatMap((bay) => bay.slots.flatMap(({ car }) => (car ? [car] : []))),
  ];
  const moved = [...traffic.pedestrians].sort(() => rng.range(-1, 1)).slice(0, 1 + rng.int(5));
  const before = moved.map(({ x, y, prevX, prevY, vx, vy }) => ({ x, y, prevX, prevY, vx, vy }));
  for (const person of moved) {
    // Близкие важнее, поэтому их больше.
    const forward = 3.2 + 42 * rng.range(0, 1) ** 1.6;
    const right = rng.range(-1, 1) * (2.5 + forward * 0.2);
    const x = v.x + cos * forward - sin * right;
    const y = v.y + sin * forward + cos * right;
    if (cars.some((c) => Math.hypot(c.x - x, c.y - y) < 2.7)) continue;
    const way = rng.range(-Math.PI, Math.PI);
    const pace = rng.range(0, 1.8);
    Object.assign(person, { x, y, prevX: x, prevY: y, vx: Math.cos(way) * pace, vy: Math.sin(way) * pace });
  }
  return () => moved.forEach((person, i) => Object.assign(person, before[i]));
}
