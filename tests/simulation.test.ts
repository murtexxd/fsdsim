import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Autopilot } from '../src/control/autopilot.ts';
import { DT, Simulation } from '../src/core/simulation.ts';
import { Vehicle } from '../src/core/vehicle.ts';
import { DatasetWriter } from '../src/env/dataset.ts';
import { DrivingEnv } from '../src/env/drivingEnv.ts';
import { generateCity } from '../src/world/city.ts';

const cities = [1, 2, 3, 4].map((seed) => generateCity({ seed }));

test('машина разгоняется, тормозит до нуля и поворачивает вправо при steer > 0', () => {
  const v = new Vehicle();
  for (let i = 0; i < 300; i++) v.step({ steer: 0, throttle: 1 }, true, DT);
  assert.ok(v.speed > 12 && v.speed < 30);
  for (let i = 0; i < 60; i++) v.step({ steer: 1, throttle: 0 }, true, DT);
  assert.ok(v.heading > 0.2);
  while (v.speed > 0.1) v.step({ steer: 0, throttle: -1 }, true, DT);
  for (let i = 0; i < 60; i++) v.step({ steer: 0, throttle: 0 }, true, DT);
  assert.equal(v.speed, 0);
});

test('на полном газу машина не проходит сквозь здания и стены', () => {
  const sim = new Simulation(cities[0]);
  for (let seed = 0; seed < 40; seed++) {
    sim.reset(seed);
    for (let i = 0; i < 1200; i++) sim.step({ steer: Math.sin(seed + i * 0.01), throttle: 1 });
    const { x, y } = sim.vehicle;
    assert.ok(Number.isFinite(x) && Number.isFinite(y));
    for (const o of cities[0].obstacles) {
      assert.ok(!(x > o.minX && x < o.maxX && y > o.minY && y < o.maxY), `внутри ${o.kind}`);
    }
    assert.ok(x > cities[0].min && x < cities[0].max && y > cities[0].min && y < cities[0].max);
  }
});

test('автопилот доезжает до финиша по дороге, без аварий и строго воспроизводимо', () => {
  const env = new DrivingEnv(cities);
  const run = (seed: number) => {
    const pilot = new Autopilot();
    env.reset(seed);
    let total = 0;
    let offRoad = 0;
    let maxLateral = 0;
    for (;;) {
      const r = env.step(pilot.act(env.sim));
      total += r.reward;
      offRoad += env.sim.cornersOffRoad();
      maxLateral = Math.max(maxLateral, Math.abs(env.sim.route.lateral));
      assert.ok(r.nav.every((v) => Number.isFinite(v) && Math.abs(v) <= 2.5));
      if (r.terminated || r.truncated) return { outcome: r.outcome, total, offRoad, maxLateral };
    }
  };
  for (let seed = 0; seed < 100; seed++) {
    const r = run(seed);
    assert.equal(r.outcome, 'finish', `seed ${seed}`);
    assert.equal(r.offRoad, 0, `seed ${seed} съехал с дороги`);
    assert.ok(r.maxLateral < 1.2, `seed ${seed}: отклонение ${r.maxLateral}`);
    assert.ok(r.total > 0);
  }
  assert.deepEqual(run(7), run(7));
});

test('бесконечная поездка: час без аварий', () => {
  const sim = new Simulation(cities[1]);
  sim.reset(1);
  const pilot = new Autopilot();
  let action = pilot.act(sim);
  for (let i = 0; i < 3600 * 60; i++) {
    if (i % pilot.everySteps === 0) action = pilot.act(sim);
    sim.step(action);
  }
  assert.equal(sim.collisions, 0);
  assert.ok(sim.route.s > 14000, `проехал ${sim.route.s} м`); // со стоянками на светофорах
});

test('автопилот возвращается на дорогу, если его бросили в случайном месте', () => {
  // Из дворов, зажатых домами, выбирается не всегда. По одному городу доля сильно пляшет, поэтому городов три.
  let recovered = 0;
  for (let seed = 0; seed < 90; seed++) {
    const sim = new Simulation(cities[1 + (seed % 3)]);
    sim.reset(seed);
    for (let i = 0; i < 400; i++) sim.step({ steer: seed % 2 ? 0.5 : -0.5, throttle: 1 });
    const pilot = new Autopilot();
    let action = pilot.act(sim);
    for (let i = 0; i < 120 * 60; i++) {
      if (i % pilot.everySteps === 0) action = pilot.act(sim);
      sim.step(action);
    }
    if (sim.onRoad && sim.route.distance < 1.5) recovered++;
  }
  assert.ok(recovered >= 72, `вернулся ${recovered} из 90`);
});

test('бездействие завершает эпизод как stuck', () => {
  const env = new DrivingEnv(cities);
  env.reset(0);
  let r = env.step({ steer: 0, throttle: 0 });
  while (!r.terminated) r = env.step({ steer: 0, throttle: 0 });
  assert.equal(r.outcome, 'stuck');
});

test('датасет кодируется с выровненными данными', () => {
  const w = new DatasetWriter([{ name: 'a', size: 2 }], { note: 'привет' }, [{ name: 'front', width: 1, height: 1 }]);
  for (let i = 0; i < 3000; i++) w.add([[i, -i]], new Uint8Array([1, 2, 3]));
  const [head, rows, ...frames] = w.encode();
  assert.equal(head.length % 4, 0);
  assert.equal(JSON.parse(new TextDecoder().decode(head.subarray(4))).rows, 3000);
  assert.deepEqual([...new Float32Array(rows.buffer).slice(-2)], [2999, -2999]);
  assert.equal(frames.length, 3000);
  assert.throws(() => w.add([[1]], new Uint8Array(3)));
});
