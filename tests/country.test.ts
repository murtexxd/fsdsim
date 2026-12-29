import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Autopilot } from '../src/control/autopilot.ts';
import { Simulation } from '../src/core/simulation.ts';
import { Vehicle } from '../src/core/vehicle.ts';
import { DEFAULT_TRAFFIC } from '../src/traffic/types.ts';
import { generateCity } from '../src/world/city.ts';

const build = (seed: number, more = {}) => generateCity({ seed, highway: true, curves: true, country: true, ...more });

test('город без загорода не изменился, а с ним сохранил свои улицы', () => {
  const plain = generateCity({ seed: 3, highway: true, curves: true });
  const wide = build(3);
  assert.equal(plain.roads.country, null);
  assert.equal(plain.roads.laneCount, plain.roads.nodeCount * 4);
  assert.deepEqual(plain.world, { minX: plain.min, minY: plain.min, maxX: plain.max, maxY: plain.max });
  assert.ok(wide.world.maxX > wide.max + 900);
});

test('полосы стыкуются без разрывов и изломов, лежат на асфальте и никуда не обрываются', () => {
  for (const [size, highway] of [[7, true], [15, false], [40, true]] as const) {
    const { roads } = build(2, { size, highway });
    const { country } = roads;
    for (const strand of country!.strands) {
      const end = strand.line.at(strand.line.length);
      assert.ok(roads.nextLanes(strand.id).length > 0, `тупик ${strand.id}`);
      for (const next of strand.next) {
        const start = country!.strand(next)!.line.at(0);
        assert.ok(Math.hypot(start.x - end.x, start.y - end.y) < 0.3 && Math.cos(start.heading - end.heading) > 0.995, `излом ${strand.id} → ${next}`);
      }
      for (const p of strand.line.points) assert.ok(country!.contains(p.x, p.y), `${strand.id} мимо асфальта`);
    }
  }
});

test('на мосту и под мостом разная высота, и машины там не сталкиваются', () => {
  const { roads } = build(1);
  const country = roads.country!;
  const land = country.strands.filter((s) => s.kind === 'land');
  let bridges = 0;
  for (const { line } of land) {
    for (let s = 0; s < line.length; s += 5) {
      const p = line.at(s);
      if (p.z < 4) continue;
      bridges++;
      assert.ok(Math.abs(roads.heightAt(p.x, p.y, p.z) - p.z) < 0.2);
      assert.equal(roads.heightAt(p.x, p.y, 0), 0);
    }
    // Высота меняется плавно, машина заезжает на мост и не проваливается.
    const car = new Vehicle();
    const start = line.at(0);
    car.place(start.x, start.y, start.heading, start.z);
    for (let s = 0; s < line.length; s++) {
      const p = line.at(s);
      Object.assign(car, { x: p.x, y: p.y, heading: p.heading });
      roads.settle(car);
      assert.ok(Math.abs(car.z - p.z) < 0.35 && Math.abs(car.slope) < 0.12, `${car.z} вместо ${p.z}`);
    }
  }
  assert.ok(bridges > 0);
});

test('с автобана можно попасть в город и обратно', () => {
  const { roads } = build(4);
  const reach = (from: number) => {
    const seen = new Set([from]);
    for (const lane of seen) for (const next of roads.nextLanes(lane)) seen.add(next);
    return seen;
  };
  const autobahn = roads.country!.strands.filter((s) => s.kind === 'autobahn');
  const city = roads.country!.gates[0].node * 4 + 2;
  for (const { id } of autobahn) assert.ok(reach(id).has(city) && reach(city).has(id));
});

test('автопилот ездит за городом без аварий и по своей дороге', () => {
  for (const [seed, place] of [[1, 'land'], [2, 'autobahn'], [5, 'land']] as const) {
    const sim = new Simulation(build(seed), { traffic: { ...DEFAULT_TRAFFIC, violations: 0 } });
    sim.reset(seed, place);
    const pilot = new Autopilot();
    let off = 0;
    let action = { steer: 0, throttle: 0 };
    for (let i = 0; i < 60 * 80; i++) {
      if (i % pilot.everySteps === 0) action = pilot.act(sim);
      sim.step(action);
      if (!sim.onRoad) off++;
    }
    assert.equal(sim.collisions, 0, `авария, город ${seed}`);
    assert.equal(off, 0, `съехал с дороги, город ${seed}`);
  }
});
