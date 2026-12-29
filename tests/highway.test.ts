import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Autopilot } from '../src/control/autopilot.ts';
import { Rng } from '../src/core/math.ts';
import { Simulation } from '../src/core/simulation.ts';
import { DEFAULT_TRAFFIC } from '../src/traffic/types.ts';
import { generateCity } from '../src/world/city.ts';
import { Route } from '../src/world/route.ts';

test('шоссе: координаты обратимы, полосы и маршруты лежат на асфальте', () => {
  for (const size of [7, 15]) {
    const city = generateCity({ seed: size, size, highway: true });
    const { roads } = city;
    const h = roads.highway!;
    for (let s = 0; s < h.length; s += 7.3) {
      for (const d of [-7, -3, 0, 3, 7]) {
        const p = h.pointAt(s, d);
        const back = h.locate(p.x, p.y);
        assert.ok(Math.abs(h.ahead(s, back.s)) < 1e-6 && Math.abs(back.d - d) < 1e-6, `${s} ${d}: ${back.s} ${back.d}`);
        assert.ok(city.isPaved(p.x, p.y));
      }
      const out = h.pointAt(s, 11);
      assert.ok(!city.isPaved(out.x, out.y));
    }
    const rng = new Rng(3);
    for (let lane = 0; lane < roads.nodeCount * 4; lane++) {
      if (!roads.hasRoad(lane >> 2, lane & 3)) continue;
      assert.ok(roads.nextLanes(lane).length > 0, `из полосы ${lane} некуда ехать`);
      const route = new Route(roads, lane, 20);
      route.extendWalk(rng, 6);
      const a = { x: 0, y: 0 };
      const b = { x: 0, y: 0 };
      for (let s = 1; s < route.length; s += 1) {
        route.pointAt(s, a);
        const heading = route.pointHeading;
        route.pointAt(s - 1, b);
        assert.ok(city.isPaved(a.x, a.y), `маршрут сходит с дороги в ${a.x},${a.y}`);
        assert.ok(Math.abs(Math.sin(heading - Math.atan2(a.y - b.y, a.x - b.x))) < 0.2, 'излом маршрута');
      }
    }
  }
});

test('автопилот ездит по шоссе: разгоняется, обгоняет, въезжает и съезжает без аварий', () => {
  const total = { km: 0, fast: 0, overtakes: 0, exits: 0, merges: 0, crashes: 0, people: 0, off: 0, reds: 0, longestStop: 0 };
  let top = 0;
  for (let seed = 1; seed <= Number(process.env.SEEDS ?? 24); seed++) {
    const sim = new Simulation(generateCity({ seed, highway: true }), { traffic: { ...DEFAULT_TRAFFIC, violations: 0 } });
    // Две трети стартов из города, чтобы чаще въезжать на шоссе.
    sim.reset(seed, seed % 3 === 0);
    const pilot = new Autopilot();
    let action = { steer: 0, throttle: 0 };
    let was = sim.route.onHighway;
    let left = false;
    let still = 0;
    for (let i = 0; i < 60 * 150; i++) {
      if (i % pilot.everySteps === 0) action = pilot.act(sim);
      sim.step(action);
      total.km += (sim.vehicle.speed / 60) / 1000;
      top = Math.max(top, sim.vehicle.speed);
      if (sim.vehicle.speed > 20) total.fast++;
      if (was && !sim.route.onHighway) total.exits++;
      if (!was && sim.route.onHighway) total.merges++;
      was = sim.route.onHighway;
      if (!left && sim.route.onHighway && sim.route.lateral < -3) total.overtakes++;
      left = sim.route.onHighway && sim.route.lateral < -3;
      if (!sim.onRoad) total.off++;
      still = sim.vehicle.speed < 0.3 ? still + 1 / 60 : 0;
      total.longestStop = Math.max(total.longestStop, Math.round(still));
    }
    if (sim.collisions + sim.pedestriansHit) console.log('авария', seed);
    total.reds += sim.redLights;
    total.crashes += sim.collisions;
    total.people += sim.pedestriansHit;
  }
  console.log(JSON.stringify({ ...total, km: +total.km.toFixed(1), top: +(top * 3.6).toFixed(0) }));
  assert.ok(top * 3.6 > 80, `разогнался только до ${top * 3.6}`);
  assert.ok(total.overtakes > 3 && total.exits >= 5 && total.merges >= 5);
  assert.equal(total.crashes + total.people + total.off + total.reds, 0);
  assert.ok(total.longestStop < 60, 'застрял');
});

test('автопилоту можно отдать руль в любом месте шоссе, в том числе на дуге', () => {
  const city = generateCity({ seed: 2, highway: true });
  const h = city.roads.highway!;
  const sim = new Simulation(city);
  for (let s = 0; s < h.length; s += 17) {
    for (const d of [-7, -3, 3, 7]) {
      const p = h.pointAt(s, d);
      sim.reset(1);
      sim.vehicle.place(p.x, p.y, p.heading + (d > 0 ? Math.PI : 0));
      sim.vehicle.speed = 13;
      sim.rerouteIfNeeded();
      const pilot = new Autopilot();
      let action = { steer: 0, throttle: 0 };
      for (let i = 0; i < 60 * 8; i++) {
        if (i % pilot.everySteps === 0) action = pilot.act(sim);
        sim.step(action);
      }
      assert.ok(sim.collisions === 0 && sim.onRoad && sim.route.distance < 2, `s=${s} d=${d}: ударов ${sim.collisions}, от маршрута ${sim.route.distance.toFixed(1)} м`);
    }
  }
});
