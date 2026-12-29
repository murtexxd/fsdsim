import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Autopilot } from '../src/control/autopilot.ts';
import { DECISION_STEPS, Simulation } from '../src/core/simulation.ts';
import { vehicleOverlap } from '../src/core/obb.ts';
import { DEFAULT_TRAFFIC } from '../src/traffic/types.ts';
import { generateCity } from '../src/world/city.ts';

const cities = [1, 2, 3, 4].map((seed) => generateCity({ seed }));

function drive(sim: Simulation, seconds: number, each: () => void = () => {}): void {
  const pilot = new Autopilot();
  let action = pilot.act(sim);
  for (let i = 0; i < seconds * 60; i++) {
    if (i % DECISION_STEPS === 0) action = pilot.act(sim);
    sim.step(action);
    each();
  }
}

test('светофор: пересекающиеся направления никогда не едут вместе', () => {
  const { roads, signals } = cities[0];
  for (let n = 0; n < roads.nodeCount; n++) {
    for (let t = 0; t < 60; t += 0.25) {
      const x = signals.light(n, 0, t);
      const y = signals.light(n, 1, t);
      assert.ok(x === 'red' || y === 'red');
      assert.equal(x, signals.light(n, 2, t));
    }
  }
});

test('трафик без нарушений: никто не сталкивается, поток не встаёт, пешеходы целы', () => {
  const sim = new Simulation(cities[0], { traffic: { ...DEFAULT_TRAFFIC, violations: 0 } });
  for (const seed of [1, 2, 3]) {
    sim.reset(seed);
    let moving = 0;
    let total = 0;
    let overlaps = 0;
    drive(sim, 300, () => {
      if (sim.steps % 30) return;
      const { cars } = sim.traffic;
      total += cars.length;
      moving += cars.filter((c) => c.vehicle.speed > 1).length;
      for (const a of cars) for (const b of cars) if (a.id < b.id && vehicleOverlap(a.vehicle, b.vehicle)) overlaps++;
    });
    assert.ok(moving / total > 0.4, `едет ${moving / total}`);
    assert.ok(overlaps / total < 0.002, `касаний ${overlaps} на ${total}`);
    assert.equal(sim.redLights, 0);
    assert.equal(sim.pedestriansHit, 0);
  }
});

test('при включённых нарушениях встречаются встречка, красный и переход где попало', () => {
  const sim = new Simulation(cities[1], { traffic: { ...DEFAULT_TRAFFIC, violations: 4 } });
  sim.reset(5);
  let wrongWay = 0;
  let jaywalk = 0;
  drive(sim, 200, () => {
    wrongWay += sim.traffic.cars.filter((c) => c.wrongWayTime > 0 && c.route.lateral < -2.5).length;
    jaywalk += sim.traffic.pedestrians.filter((p) => p.jaywalking && sim.city.roads.isOnRoad(p.x, p.y)).length;
  });
  assert.ok(wrongWay > 60 && jaywalk > 60, `${wrongWay} ${jaywalk}`);
});

test('GPS ошибается на метры, но держится рядом; навигатор верно объявляет повороты', () => {
  const sim = new Simulation(cities[2]);
  const errors: number[] = [];
  let agree = 0;
  let checks = 0;
  for (let seed = 0; seed < 10; seed++) {
    sim.reset(seed);
    drive(sim, 120, () => {
      if (sim.steps % 12) return;
      if (sim.gps.hasFix) errors.push(Math.hypot(sim.gps.x - sim.vehicle.x, sim.gps.y - sim.vehicle.y));
      const j = sim.route.nextJunction()!;
      if (j.s - sim.route.s < 5 || j.s - sim.route.s > 45) return;
      checks++;
      agree += +(sim.navigator.turn === j.turn);
    });
  }
  errors.sort((a, b) => a - b);
  const median = errors[errors.length >> 1];
  assert.ok(median > 1 && median < 4, `медиана ${median}`);
  assert.ok(errors[errors.length - 1] < 12);
  assert.ok(agree / checks > 0.99, `${agree}/${checks}`);
});
