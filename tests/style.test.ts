import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Autopilot } from '../src/control/autopilot.ts';
import { STYLES } from '../src/control/style.ts';
import { Simulation } from '../src/core/simulation.ts';
import { DEFAULT_TRAFFIC, SLALOM } from '../src/traffic/types.ts';
import { generateCity } from '../src/world/city.ts';

/** Минуты на шоссе и в городе с автопилотом в заданном стиле. */
function ride(style: keyof typeof STYLES, highway: boolean, weaving = false) {
  const out = { meters: 0, seconds: 0, crashes: 0, people: 0, reds: 0, changes: 0, top: 0 };
  for (let seed = 1; seed <= 5; seed++) {
    const sim = new Simulation(generateCity({ seed, curves: true, highway }), { traffic: { ...DEFAULT_TRAFFIC, violations: 0 } });
    sim.reset(seed, highway);
    const pilot = new Autopilot(STYLES[style]);
    pilot.weaving = weaving;
    let left = false;
    for (let i = 0; i < 1200; i++) {
      const action = pilot.act(sim);
      for (let k = 0; k < 6; k++) sim.step(action);
      if (!highway || sim.route.onHighway) {
        out.meters += sim.vehicle.speed / 10;
        out.seconds += 0.1;
      }
      out.top = Math.max(out.top, sim.vehicle.speed);
      if (pilot.onLeft !== left) out.changes++;
      left = pilot.onLeft;
    }
    out.crashes += sim.collisions;
    out.people += sim.pedestriansHit;
    out.reds += sim.redLights;
  }
  return { ...out, mean: out.meters / out.seconds };
}

test('Hurry на шоссе: быстрее спокойного, шашкует и никого не задевает', () => {
  const calm = ride('calm', true);
  const hurry = ride('hurry', true);
  assert.ok(hurry.mean > calm.mean + 0.5, `${hurry.mean.toFixed(1)} против ${calm.mean.toFixed(1)} м/с`);
  assert.ok(hurry.top > 30 && calm.top < 28);
  assert.ok(hurry.changes >= 10, `перестроений ${hurry.changes}`);
  assert.equal(hurry.crashes + hurry.people + calm.crashes + calm.people, 0);
  assert.equal(calm.reds, 0);
});

test('шашки: спокойный водитель часто перестраивается, успевает дальше обычного и никого не задевает', () => {
  const calm = ride('calm', true);
  const weaving = ride('calm', true, true);
  // Число перестроений у обычного водителя сильно зависит от города, поэтому сравнивается то, ради чего шашкуют.
  assert.ok(weaving.changes >= 25, `перестроений ${weaving.changes}`);
  assert.ok(weaving.mean > calm.mean * 1.01, `${weaving.mean.toFixed(1)} против ${calm.mean.toFixed(1)} м/с`);
  assert.equal(weaving.crashes + weaving.people + weaving.reds, 0);
});

test('стили в городе: людей не сбивает никто, на красный едет только нарушитель', () => {
  for (const style of ['brisk', 'hurry'] as const) {
    const r = ride(style, false);
    assert.equal(r.people, 0);
    assert.ok(r.crashes <= 2, `${style}: аварий ${r.crashes}`);
    assert.equal(r.reds > 0, style === 'hurry');
  }
});

test('трафик для шашек: машины держат полосу, не едут стеной, и шашек много', () => {
  let changes = 0;
  let minutes = 0;
  let walls = 0;
  let looks = 0;
  for (let seed = 1; seed <= 4; seed++) {
    const sim = new Simulation(generateCity({ seed, curves: true, highway: true }), { traffic: { ...DEFAULT_TRAFFIC, violations: 0, slalom: { ...SLALOM } } });
    sim.reset(seed, true);
    const { highway } = sim.city.roads;
    const pilot = new Autopilot(STYLES.calm);
    pilot.weaving = true;
    const lanes = new Map<number, boolean>();
    let left = false;
    for (let i = 0; i < 900; i++) {
      const action = pilot.act(sim);
      for (let k = 0; k < 6; k++) sim.step(action);
      if (pilot.onLeft !== left) changes++;
      left = pilot.onLeft;
      assert.ok(sim.route.onHighway, 'съехал с шоссе');
      if (i % 10) continue;
      const mine = highway!.locate(sim.vehicle.x, sim.vehicle.y);
      const near = sim.traffic.cars
        .map((c) => ({ id: c.id, ...highway!.locate(c.vehicle.x, c.vehicle.y) }))
        .filter((c) => Math.abs(c.d) < 9 && c.d < 0 === mine.d < 0);
      for (const c of near) {
        const inLeft = Math.abs(c.d) < 5;
        assert.equal(lanes.get(c.id) ?? inLeft, inLeft, 'машина трафика сменила полосу');
        lanes.set(c.id, inLeft);
      }
      looks++;
      if (near.some((a) => near.some((b) => Math.abs(a.d) < 5 && Math.abs(b.d) > 5 && Math.abs(highway!.ahead(a.s, b.s)) < 9))) walls++;
    }
    minutes += 1.5;
    assert.equal(sim.collisions + sim.pedestriansHit, 0);
  }
  assert.ok(changes / minutes > 10, `${(changes / minutes).toFixed(1)} в минуту`);
  assert.ok(walls / looks < 0.1, `стена ${walls} из ${looks}`);
});
