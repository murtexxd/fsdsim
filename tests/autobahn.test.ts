import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Autopilot } from '../src/control/autopilot.ts';
import { STYLES } from '../src/control/style.ts';
import { Simulation, type Place } from '../src/core/simulation.ts';
import { DEFAULT_TRAFFIC } from '../src/traffic/types.ts';
import { generateCity } from '../src/world/city.ts';

/** Поездки учителя за городом: по нему учится сеть, поэтому он обязан ехать быстро и чисто. */
function ride(place: Place, style: keyof typeof STYLES, seeds: number, seconds: number) {
  const out = { meters: 0, seconds: 0, crashes: 0, passed: 0, off: 0, rows: new Set<number>() };
  for (let seed = 0; seed < seeds; seed++) {
    const sim = new Simulation(generateCity({ seed: 40 + seed, highway: true, country: true, curves: true }), { traffic: { ...DEFAULT_TRAFFIC, violations: 0 } });
    sim.reset(seed, place);
    const pilot = new Autopilot(STYLES[style]);
    const ahead = new Map<number, boolean>();
    for (let i = 0; i < seconds * 10; i++) {
      const action = pilot.act(sim);
      for (let k = 0; k < 6; k++) sim.step(action);
      if (!sim.onRoad) out.off += 0.1;
      if (sim.route.strand?.kind !== place) continue;
      const { vehicle: v } = sim;
      out.meters += v.speed / 10;
      out.seconds += 0.1;
      out.rows.add(pilot.plan.row);
      for (const { id, vehicle: o } of sim.traffic.cars) {
        if (Math.cos(o.heading - v.heading) < 0.8 || Math.hypot(o.x - v.x, o.y - v.y) > 40) continue;
        const before = (o.x - v.x) * Math.cos(v.heading) + (o.y - v.y) * Math.sin(v.heading) > 0;
        if (ahead.get(id) && !before) out.passed++;
        ahead.set(id, before);
      }
    }
    out.crashes += sim.collisions + sim.pedestriansHit;
  }
  return { ...out, kmh: (out.meters / out.seconds) * 3.6 };
}

test('автобан: быстрее 120 км/ч в среднем, обгоняет по всем полосам и никого не задевает', () => {
  const r = ride('autobahn', 'calm', 5, 70);
  assert.ok(r.kmh > 120, `${r.kmh.toFixed(0)} км/ч`);
  assert.ok(r.passed >= 25, `обгонов ${r.passed}`);
  assert.equal(r.rows.size, 3);
  assert.equal(r.crashes, 0);
  assert.equal(r.off, 0);
});

test('Landstraße: едет ходко и чисто', () => {
  const r = ride('land', 'calm', 5, 60);
  assert.ok(r.kmh > 48, `${r.kmh.toFixed(0)} км/ч`);
  assert.equal(r.crashes, 0);
  assert.equal(r.off, 0);
});

test('навигатор на автобане: знает, что это автобан, далеко ли съезд, и не просит тормозить на прямой', () => {
  let exits = 0;
  let fastest = 0;
  for (let seed = 0; seed < 6; seed++) {
    const sim = new Simulation(generateCity({ seed: 60 + seed, country: true }));
    sim.reset(seed, 'autobahn');
    const pilot = new Autopilot();
    const nav = new Float32Array(10);
    let last = Infinity;
    for (let i = 0; i < 300; i++) {
      const action = pilot.act(sim);
      for (let k = 0; k < 6; k++) sim.step(action);
      sim.navigator.inputs(sim.gps, nav);
      // Без сигнала GPS навигатор стоит на месте, а потом догоняет: это не ошибка.
      if (!sim.navigator.onAutobahn || !sim.gps.hasFix) {
        last = Infinity;
        continue;
      }
      const left = sim.navigator.exitDistance();
      if (left < Infinity) {
        exits++;
        // Съезд приближается, а не скачет: навигатор ошибается на метры, но не на сотни.
        if (last < Infinity && last > left) assert.ok(last - left < 60, `скачок на ${(last - left).toFixed(0)} м`);
      }
      last = left;
      fastest = Math.max(fastest, sim.navigator.bendSpeed(0));
    }
  }
  assert.ok(exits > 0);
  assert.ok(fastest > 50, `самое большее ${fastest.toFixed(0)} м/с`);
});
