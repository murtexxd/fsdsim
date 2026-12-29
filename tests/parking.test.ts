import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Autopilot } from '../src/control/autopilot.ts';
import { Simulation } from '../src/core/simulation.ts';
import { ParkingAssist } from '../src/parking/parkingAssist.ts';
import { DEFAULT_TRAFFIC } from '../src/traffic/types.ts';
import type { Vehicle } from '../src/core/vehicle.ts';
import type { ParkingSlot } from '../src/world/parking.ts';
import { generateCity } from '../src/world/city.ts';

test('в каждом городе есть оба вида парковок, со стоящими машинами и свободными местами', () => {
  for (let seed = 0; seed < 20; seed++) {
    const { parking, roads, obstacles } = generateCity({ seed });
    for (const kind of ['parallel', 'across'] as const) {
      const bays = parking.bays.filter((b) => b?.kind === kind);
      assert.ok(bays.length >= 5, `${kind}: ${bays.length}`);
      for (const b of bays) {
        assert.ok(b!.slots.some((s) => !s.car));
        for (const s of b!.slots) {
          assert.ok(parking.contains(s.x, s.y) && !roads.isOnRoad(s.x, s.y));
          // Место не заставлено ничем, кроме своей машины.
          const inside = obstacles.filter((o) => o.minX < s.x && o.maxX > s.x && o.minY < s.y && o.maxY > s.y);
          assert.equal(inside.length, s.car ? 1 : 0);
        }
      }
    }
  }
});

test('пешеходы обходят парковки и дома', () => {
  const sim = new Simulation(generateCity({ seed: 2 }), { traffic: { ...DEFAULT_TRAFFIC, pedestrians: 150 } });
  let bypassed = 0;
  for (let i = 0; i < 6000; i++) {
    sim.step({ steer: 0, throttle: 0 });
    if (i % 20) continue;
    for (const p of sim.traffic.pedestrians) {
      assert.ok(!sim.city.parking.contains(p.x, p.y), `${p.state} ${p.x},${p.y}`);
      if (sim.city.parking.near(p.x, p.y, 1).length) bypassed++;
      for (const o of sim.city.obstacles) assert.ok(p.x < o.minX || p.x > o.maxX || p.y < o.minY || p.y > o.maxY, o.kind);
    }
  }
  assert.ok(bypassed > 50);
});

test('автопарковка встаёт на свободные места, задом, передом и вдоль дороги, и выезжает обратно', () => {
  const results: Record<string, { tries: number; parked: number; left: number; slowest: number; seconds: number }> = {};
  for (let seed = 0; seed < 6; seed++) {
    const city = generateCity({ seed });
    const sim = new Simulation(city, { traffic: DEFAULT_TRAFFIC });
    const assist = new ParkingAssist();
    let used = 0;
    for (const bay of city.parking.bays) {
      if (!bay || used >= 6) continue;
      used++;
      for (const entry of ['tail', 'nose'] as const) {
        if (bay.kind === 'parallel' && entry === 'nose') continue;
        const slot: ParkingSlot = bay.slots.filter((s) => !s.car)[0];
        const name: string = bay.kind === 'parallel' ? 'parallel' : entry;
        const r = (results[name] ??= { tries: 0, parked: 0, left: 0, slowest: 0, seconds: 0 });
        r.tries++;
        sim.reset(seed);
        // Машина в полосе рядом с карманом, примерно напротив места.
        const { lane, offset } = city.roads.nearestLane(slot.x, slot.y, (bay.dir * Math.PI) / 2);
        const p = city.roads.lanePoint(lane, Math.max(offset - 6, 12));
        sim.vehicle.place(p.x, p.y, (bay.dir * Math.PI) / 2);
        // Место указано с ошибкой, как у нейросети.
        assist.park({ x: slot.x + 0.25, y: slot.y - 0.25, angle: (slot.dir * Math.PI) / 2 + 0.04 }, entry);
        for (let i = 0; i < 60 * 120 && (assist.state === 'stopping' || assist.state === 'moving'); i++) sim.step(assist.act(sim));
        r.slowest = Math.max(r.slowest, assist.planTime);
        r.seconds = Math.max(r.seconds, sim.time);
        assert.equal(sim.collisions + sim.pedestriansHit, 0, `${name} seed ${seed}: удар`);
        const v: Vehicle = sim.vehicle;
        if ((assist.state as string) !== 'parked') {
          console.log(name, seed, assist.state, assist.message);
          continue;
        }
        assert.ok(Math.hypot(v.x - slot.x, v.y - slot.y) < 0.75, `${name}: ${Math.hypot(v.x - slot.x, v.y - slot.y)}`);
        assert.ok(Math.abs(Math.sin(v.heading - (slot.dir * Math.PI) / 2)) < 0.12, name);
        r.parked++;
        assist.leave();
        for (let i = 0; i < 60 * 90 && (assist.state === 'stopping' || (assist.state as string) === 'moving'); i++) sim.step(assist.act(sim));
        assert.equal(sim.collisions + sim.pedestriansHit, 0, `${name} seed ${seed}: удар при выезде`);
        if ((assist.state as string) === 'left') r.left++;
        else console.log('выезд', name, seed, assist.message);
      }
    }
  }
  console.log(JSON.stringify(results));
  for (const [name, r] of Object.entries(results)) {
    assert.ok(r.parked >= r.tries * 0.9, `${name}: ${r.parked} из ${r.tries}`);
    assert.ok(r.left >= r.parked * 0.9, `${name}: выехал ${r.left} из ${r.parked}`);
  }
});

test('после выезда с другой стороны дороги автопилот едет дальше, а не поперёк', () => {
  let tries = 0;
  for (let seed = 0; seed < 5; seed++) {
    const city = generateCity({ seed });
    const sim = new Simulation(city);
    for (const bay of city.parking.bays.filter((b) => b !== null).slice(0, 3)) {
      const slot = bay.slots.find((s) => !s.car)!;
      sim.reset(seed);
      // Едем навстречу: место слева, через дорогу.
      const h = ((bay.dir + 2) * Math.PI) / 2;
      const { lane, offset } = city.roads.nearestLane(slot.x, slot.y, h);
      const p = city.roads.lanePoint(lane, Math.max(offset - 7, 12));
      sim.vehicle.place(p.x, p.y, h);
      sim.rerouteIfNeeded();
      const assist = new ParkingAssist();
      const finish = () => {
        for (let i = 0; i < 60 * 120 && assist.busy; i++) sim.step(assist.act(sim));
      };
      assist.park({ x: slot.x, y: slot.y, angle: (slot.dir * Math.PI) / 2 }, 'tail');
      finish();
      if ((assist.state as string) !== 'parked') continue;
      assist.leave();
      finish();
      assert.equal(assist.state, 'left');
      sim.rerouteIfNeeded();
      const pilot = new Autopilot();
      tries++;
      for (let i = 0; i < 60 * 15; i++) {
        sim.step(pilot.act(sim));
        assert.ok(sim.onRoad && sim.route.distance < 2.5, `seed ${seed}: съехал через ${(i / 60).toFixed(1)} с`);
      }
      assert.equal(sim.collisions, 0);
    }
  }
  assert.ok(tries >= 10, `проверено только ${tries}`);
});
