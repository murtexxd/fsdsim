import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Autopilot } from '../src/control/autopilot.ts';
import { Rng } from '../src/core/math.ts';
import { DECISION_STEPS, Simulation } from '../src/core/simulation.ts';
import type { Action } from '../src/core/vehicle.ts';
import { ParkingAssist } from '../src/parking/parkingAssist.ts';
import { Trip } from '../src/parking/trip.ts';
import { DEFAULT_TRAFFIC } from '../src/traffic/types.ts';
import { generateCity } from '../src/world/city.ts';

/** Возит машину по меткам одну за другой, как в приложении. */
export function drive(seed: number, marks: number, options: { highway?: boolean; curves?: boolean }) {
  const sim = new Simulation(generateCity({ seed, ...options }), { traffic: { ...DEFAULT_TRAFFIC, violations: 0 } });
  let start = seed;
  do sim.reset(start++);
  while (sim.city.roads.isTrapped(sim.route.lanes[0]));
  const parking = new ParkingAssist();
  const pilot = new Autopilot();
  let parks = false;
  const trip = new Trip(parking, {
    drive: () => {
      parks = false;
      sim.traffic.yieldZone = null;
      sim.rerouteIfNeeded();
      pilot.reset();
    },
    park: (slot) => {
      parks = true;
      parking.park({ x: slot.x, y: slot.y, angle: (slot.dir * Math.PI) / 2 }, 'tail');
    },
  });
  const rng = new Rng(seed);
  const log: { phase: string; message: string; seconds: number; walk: number; error: number }[] = [];
  for (let m = 0; m < marks; m++) {
    const target = { x: rng.range(sim.city.min, sim.city.max), y: rng.range(sim.city.min, sim.city.max) };
    if (m > 0) parks = true;
    trip.start(sim, target, m > 0);
    let action: Action = { steer: 0, throttle: 0 };
    const from = sim.steps;
    for (let i = 0; i < 60 * 420 && trip.active; i++) {
      if (parks) action = parking.act(sim);
      else if (i % DECISION_STEPS === 0) action = pilot.act(sim);
      sim.step(trip.limit(sim, action));
      trip.update(sim);
    }
    const { slot } = trip;
    const { x, y } = sim.vehicle;
    log.push({ phase: trip.phase, message: trip.message, seconds: (sim.steps - from) / 60, walk: Math.hypot(x - target.x, y - target.y), error: slot ? Math.hypot(x - slot.x, y - slot.y) : Infinity });
    if (trip.phase !== 'parked') break;
  }
  return { log, crashes: sim.collisions + sim.pedestriansHit };
}

for (const options of [{}, { highway: true, curves: true }]) {
  test(`метка на карте: доезжает, находит место рядом и паркуется ${JSON.stringify(options)}`, () => {
    for (let seed = 1; seed <= 3; seed++) {
      const { log, crashes } = drive(seed, 3, options);
      for (const l of log) {
        assert.equal(l.phase, 'parked', `город ${seed}: ${JSON.stringify(l)}`);
        assert.ok(l.error < 0.9 && l.walk < 200, JSON.stringify(l));
      }
      assert.equal(crashes, 0);
    }
  });
}

test('место прямо по пути: паркуется сразу, а не через круг вокруг квартала', () => {
  let tries = 0;
  for (let seed = 1; seed <= 4; seed++) {
    const sim = new Simulation(generateCity({ seed }));
    for (const bay of sim.city.parking.bays) {
      const slot = bay?.slots.filter((s) => !s.car).sort((a, b) => (b.x - a.x) * Math.cos((bay.dir * Math.PI) / 2) + (b.y - a.y) * Math.sin((bay.dir * Math.PI) / 2))[0];
      if (!bay || !slot) continue;
      // Едет по своей полосе за 28 метров до места, как на скриншоте с ошибкой.
      const h = (bay.dir * Math.PI) / 2;
      sim.vehicle.place(slot.x, slot.y, h);
      const { lane, offset } = sim.city.roads.nearestLane(slot.x, slot.y, h);
      if (offset < 42) continue;
      const p = sim.city.roads.lanePoint(lane, offset - 28);
      sim.vehicle.place(p.x, p.y, h);
      sim.vehicle.speed = 9;
      sim.rerouteIfNeeded();
      const trip = new Trip(new ParkingAssist(), { drive: () => {}, park: () => {} });
      trip.start(sim, { x: slot.x, y: slot.y }, false);
      tries++;
      assert.ok(sim.destinationLeft < 70, `город ${seed}: ехать ${sim.destinationLeft.toFixed(0)} м`);
    }
  }
  assert.ok(tries >= 10, `${tries}`);
});
