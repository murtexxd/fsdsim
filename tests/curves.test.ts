import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Autopilot } from '../src/control/autopilot.ts';
import { wrapAngle } from '../src/core/math.ts';
import { DECISION_STEPS, DT, Simulation } from '../src/core/simulation.ts';
import { DEFAULT_TRAFFIC } from '../src/traffic/types.ts';
import { generateCity } from '../src/world/city.ts';
import { curvedLand } from '../src/world/outline.ts';
import { DIR_X, DIR_Y, ROAD } from '../src/world/roadNetwork.ts';

const cities = [1, 2, 3, 4, 5, 6].map((seed) => generateCity({ seed, curves: true, highway: seed % 2 === 0 }));

test('изогнутые дороги: в городе есть и дуги, и диагонали, все улицы связаны', () => {
  for (const { roads } of cities) {
    let corners = 0;
    let bends = 0;
    for (let n = 0; n < roads.nodeCount; n++) {
      if (roads.isCorner(n)) corners++;
      for (const d of [0, 1]) if (roads.hasRoad(n, d) && Math.abs(roads.shiftAt(n * 4 + d, 28).side) > 0.5) bends++;
    }
    assert.ok(corners >= 4, `плавных углов ${corners}`);
    assert.ok(bends >= 8, `изгибов ${bends}`);
    assert.ok(roads.isConnected());
  }
});

test('изогнутые дороги: маршрут без изломов идёт по асфальту, ось и поиск полосы согласованы', () => {
  for (const [i, city] of cities.entries()) {
    const sim = new Simulation(city, { routeLength: 6000 });
    sim.reset(i);
    const { route } = sim;
    const p = { x: 0, y: 0 };
    let last: number | null = null;
    for (let s = 0; s < 5900; s += 0.5) {
      route.pointAt(s, p);
      const h = route.pointHeading;
      if (last !== null) assert.ok(Math.abs(wrapAngle(h - last)) < 0.3, `излом ${wrapAngle(h - last)} в ${p.x.toFixed(0)}, ${p.y.toFixed(0)}`);
      last = h;
      for (const side of [-1.5, 1.5]) assert.ok(city.isPaved(p.x - Math.sin(h) * side, p.y + Math.cos(h) * side), `мимо дороги ${p.x.toFixed(1)}, ${p.y.toFixed(1)}`);
      const near = city.roads.nearestLane(p.x, p.y, h);
      if (city.roads.isHighway(near.lane) || !city.roads.isCurved(near.lane)) continue;
      const cross = city.roads.nearestNode(p.x, p.y);
      if (!city.roads.isCorner(cross) && Math.hypot(p.x - city.roads.nodeX(cross), p.y - city.roads.nodeY(cross)) < 11) continue; // поворот на перекрёстке
      const at = city.roads.locate(near.lane, p.x, p.y);
      assert.ok(Math.abs(at.side - ROAD.laneWidth / 2) < 0.7, `полоса ${at.side.toFixed(2)} в ${p.x.toFixed(1)}, ${p.y.toFixed(1)}`);
      assert.ok(Math.abs(wrapAngle(at.heading - h)) < 0.3, `курс ${wrapAngle(at.heading - h)} в ${p.x.toFixed(1)}, ${p.y.toFixed(1)}`);
    }
  }
});

test('изогнутые дороги: дома, деревья и столбы не стоят на асфальте', () => {
  for (const city of cities) {
    for (const o of city.obstacles) {
      if (o.kind === 'parked' || o.kind === 'barrier') continue;
      for (const x of [o.minX, (o.minX + o.maxX) / 2, o.maxX]) for (const y of [o.minY, (o.minY + o.maxY) / 2, o.maxY]) assert.ok(!city.isPaved(x, y), `${o.kind} на дороге ${x}, ${y}`);
    }
  }
});

test('изогнутые дороги: автопилот ездит в трафике без аварий, пешеходы не ходят по дороге', () => {
  for (const [i, city] of cities.entries()) {
    const sim = new Simulation(city, { traffic: { ...DEFAULT_TRAFFIC, violations: 0 } });
    sim.reset(i + 10);
    const pilot = new Autopilot();
    let off = 0;
    let way = 0;
    for (let k = 0; k < 240 / (DT * DECISION_STEPS); k++) {
      const action = pilot.act(sim);
      for (let j = 0; j < DECISION_STEPS; j++) sim.step(action);
      way += sim.vehicle.speed * DT * DECISION_STEPS;
      if (sim.cornersOffRoad() > 0) off++;
      for (const w of sim.traffic.pedestrians) if (w.state === 'walk' && sim.city.roads.isOnRoad(w.x, w.y)) assert.fail(`пешеход на дороге ${w.x.toFixed(1)}, ${w.y.toFixed(1)}`);
    }
    const where = `город ${i + 1}: ${way.toFixed(0)} м, вне дороги ${off}`;
    assert.equal(sim.collisions + sim.pedestriansHit + sim.redLights, 0, `${where}, аварий ${sim.collisions}, людей ${sim.pedestriansHit}, на красный ${sim.redLights}`);
    assert.ok(off < 5 && way > 600, where);
  }
});

test('изогнутые дороги: на карте закрыто всё, что не дорога', () => {
  // Точка либо на асфальте, либо под плитой квартала, иначе рядом с дорогой виден лишний асфальт.
  const inside = (points: { x: number; y: number }[], x: number, y: number) => {
    let hit = false;
    for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
      const a = points[i];
      const b = points[j];
      if (a.y > y !== b.y > y && x < ((b.x - a.x) * (y - a.y)) / (b.y - a.y) + a.x) hit = !hit;
    }
    return hit;
  };
  for (const city of cities) {
    const { land } = curvedLand(city);
    const { roads } = city;
    for (let n = 0; n < roads.nodeCount; n++) {
      for (const dir of [0, 1]) {
        const lane = n * 4 + dir;
        if (!roads.hasRoad(n, dir) || !roads.isCurved(lane)) continue;
        for (let a = 12; a <= 58; a += 1) {
          const p = roads.axisAt(lane, a);
          for (const side of [-5, -3.5, 0, 3.5, 5]) {
            const x = p.x - Math.sin(p.heading) * side;
            const y = p.y + Math.cos(p.heading) * side;
            const covered = land.some(({ slab }) => inside(slab, x, y));
            if (Math.abs(side) < 4) assert.ok(!covered, `плита на дороге ${x.toFixed(1)}, ${y.toFixed(1)}`);
          }
          // Прямая линия сетки там, где дорога от неё ушла.
          const d = lane & 3;
          for (const side of [-3.5, 0, 3.5]) {
            const x = roads.nodeX(n) + DIR_X[d] * a - DIR_Y[d] * side;
            const y = roads.nodeY(n) + DIR_Y[d] * a + DIR_X[d] * side;
            if (!city.isPaved(x, y) && roads.curveDistance(x, y) > ROAD.halfWidth + 0.2) assert.ok(land.some(({ slab }) => inside(slab, x, y)), `голый асфальт ${x.toFixed(1)}, ${y.toFixed(1)}`);
          }
        }
      }
    }
  }
});
