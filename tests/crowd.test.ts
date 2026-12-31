import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RANGES } from '../src/app/settings.ts';
import { Autopilot } from '../src/control/autopilot.ts';
import { vehicleOverlap } from '../src/core/obb.ts';
import { Simulation, type Place } from '../src/core/simulation.ts';
import { CROWDS, DEFAULT_TRAFFIC, type TrafficOptions } from '../src/traffic/types.ts';
import { generateCity } from '../src/world/city.ts';

/** Поездка автопилота в заданном потоке. each вызывается раз в секунду. */
function ride(seed: number, place: Place, traffic: TrafficOptions, seconds: number, each: (sim: Simulation, second: number) => void): Simulation {
  const sim = new Simulation(generateCity({ seed: 300 + seed, highway: true, country: typeof place === 'string', curves: true }), { traffic });
  sim.reset(seed, place);
  const pilot = new Autopilot();
  for (let i = 0; i < seconds * 10; i++) {
    const action = pilot.act(sim);
    for (let k = 0; k < 6; k++) sim.step(action);
    if (i % 10 === 9) each(sim, (i + 1) / 10);
  }
  return sim;
}

test('час пик на автобане: поток плотный по всем полосам, едет, а автопилот в нём никого не задевает', () => {
  let cars = 0;
  let near = 0;
  let speed = 0;
  let overlaps = 0;
  let looks = 0;
  for (const seed of [0, 1, 4]) {
    const rows = [0, 0, 0];
    const sim = ride(seed, 'autobahn', { ...DEFAULT_TRAFFIC, ...CROWDS.rush, violations: 0 }, 35, ({ traffic, vehicle: me }) => {
      looks++;
      cars += traffic.cars.length;
      for (const { vehicle: a, id, route } of traffic.cars) {
        speed += a.speed;
        if (Math.hypot(a.x - me.x, a.y - me.y) < 60) near++;
        if (route.strand?.kind === 'autobahn') rows[Math.max(Math.min(Math.round(-route.lateral / 4), 2), 0)]++;
        for (const { vehicle: b, id: other } of traffic.cars) if (id < other && Math.abs(a.z - b.z) < 2 && vehicleOverlap(a, b)) overlaps++;
      }
    });
    assert.ok(Math.min(...rows) > 200, `по полосам ${rows}`);
    assert.equal(sim.collisions, 0);
  }
  assert.ok(cars / looks > 80 && near / looks > 11, `машин ${(cars / looks).toFixed(0)}, рядом ${(near / looks).toFixed(1)}`);
  assert.ok((speed / cars) * 3.6 > 55, `поток ${((speed / cars) * 3.6).toFixed(0)} км/ч`);
  assert.ok(overlaps / cars < 0.002, `касаний ${overlaps} на ${cars}`);
});

test('плотность, скорость и характер потока меняются на ходу', () => {
  const traffic: TrafficOptions = { ...DEFAULT_TRAFFIC, ...CROWDS.none, violations: 0 };
  const counts: number[] = [];
  ride(1, 'autobahn', traffic, 60, (sim, second) => {
    if (second === 1) Object.assign(traffic, CROWDS.rush, { pace: 0.6, bold: 0.5, jolts: 4 });
    if (second === 40) Object.assign(traffic, CROWDS.none);
    counts.push(sim.traffic.cars.length);
  });
  assert.equal(counts[0], 0);
  assert.ok(counts[38] > 50, `набралось ${counts[38]}`);
  assert.equal(counts[59], 0);
});

test('час пик в городе: автопилот никого не задевает и не стоит вечно на левом повороте', () => {
  for (const seed of [0, 3]) {
    let still = 0;
    let longest = 0;
    const sim = ride(seed, false, { ...DEFAULT_TRAFFIC, cars: 60, pedestrians: 100, violations: 0 }, 150, ({ vehicle }) => {
      still = vehicle.speed < 0.3 ? still + 1 : 0;
      longest = Math.max(longest, still);
    });
    assert.equal(sim.collisions + sim.pedestriansHit + sim.redLights, 0);
    assert.ok(longest < 60, `простоял ${longest} с`);
  }
});

test('кто не успел в правую полосу, проезжает съезд мимо', () => {
  const sim = new Simulation(generateCity({ seed: 1, country: true }));
  const { roads } = sim.city;
  const before = roads.country!.strands.find((s) => s.kind === 'autobahn' && s.next.some((n) => roads.strand(n)?.kind === 'ramp'))!;
  const ramp = before.next.find((n) => roads.strand(n)?.kind === 'ramp')!;
  sim.reset(1, 'autobahn');
  const p = roads.lanePoint(before.id, before.line.length - 120);
  const heading = roads.laneHeading(before.id, before.line.length - 120);
  sim.vehicle.place(p.x, p.y, heading);
  sim.rerouteIfNeeded();
  assert.ok(sim.driveTo(ramp, 200));
  assert.equal(sim.route.lanes[sim.route.lane + 1], ramp);
  assert.ok(sim.route.skipExit());
  assert.equal(roads.strand(sim.route.lanes[sim.route.lane + 1])?.kind, 'autobahn');
  assert.equal(sim.route.skipExit(), false);
  // Цель остаётся: навигатор сразу ведёт к ней другой дорогой.
  sim.step({ steer: 0, throttle: 0 });
  assert.ok(sim.destination && sim.destinationLeft > 300, `осталось ${sim.destinationLeft}`);
});

test('готовые наборы трафика помещаются в ползунки', () => {
  for (const { cars, far, pedestrians } of Object.values(CROWDS)) {
    for (const [value, [min, max, step]] of [[cars, RANGES.crowdCity], [far, RANGES.crowdFar], [pedestrians, RANGES.crowdPeople]] as const) {
      assert.ok(value >= min && value <= max && (value - min) % step === 0);
    }
  }
});
