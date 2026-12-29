import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Simulation } from '../src/core/simulation.ts';
import { findSlots } from '../src/neural/slotFinder.ts';
import { drawTruth } from '../src/sensors/birdsEye.ts';
import { LAYER, VIEW } from '../src/sensors/viewGrid.ts';
import { generateCity } from '../src/world/city.ts';

test('места находятся по отдельности, даже когда стоят вплотную и машина повёрнута', () => {
  const cells = VIEW.rows * VIEW.cols;
  const grid = new Uint8Array(cells);
  let total = 0;
  let found = 0;
  let kinds = 0;
  let extra = 0;
  for (let seed = 1; seed <= 6; seed++) {
    const city = generateCity({ seed });
    const sim = new Simulation(city);
    for (const bay of city.parking.bays.filter((b) => b !== null).slice(0, 4)) {
      const free = bay.slots.filter((s) => !s.car);
      const h = (bay.dir * Math.PI) / 2 + seed * 0.4;
      const v = sim.vehicle;
      v.place(free[0].x + Math.sin((bay.dir * Math.PI) / 2) * 5, free[0].y - Math.cos((bay.dir * Math.PI) / 2) * 5, h);
      drawTruth(sim, grid);
      const view = new Float32Array(cells * 5);
      for (let i = 0; i < cells; i++) {
        view[i] = grid[i] & LAYER.road ? 0.97 : 0.03;
        view[4 * cells + i] = grid[i] & LAYER.slot ? 0.97 : 0.03;
      }
      const spots = findSlots(view, 4).map((b) => ({ parallel: b.parallel, angle: h + b.angle, x: v.x + Math.cos(h) * b.forward - Math.sin(h) * b.right, y: v.y + Math.sin(h) * b.forward + Math.cos(h) * b.right }));
      const near = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.hypot(a.x - b.x, a.y - b.y) < 1;
      for (const f of free.filter((s) => Math.hypot(s.x - v.x, s.y - v.y) < 10)) {
        total++;
        const spot = spots.find((s) => near(s, f));
        if (!spot) continue;
        found++;
        if (spot.parallel === (f.kind === 'parallel')) kinds++;
        assert.ok(Math.abs(Math.sin(spot.angle - (f.dir * Math.PI) / 2)) < 0.12, 'место повёрнуто неверно');
      }
      const all = city.parking.near(v.x, v.y, 60).flatMap((b) => b.slots).filter((s) => !s.car);
      extra += spots.filter((s) => Math.hypot(s.x - v.x, s.y - v.y) < 10 && !all.some((f) => near(s, f))).length;
    }
  }
  assert.ok(total > 30, `мало мест для проверки: ${total}`);
  assert.ok(found / total > 0.95, `найдено ${found} из ${total}`);
  assert.ok(kinds / found > 0.95, `вид места верен у ${kinds} из ${found}`);
  assert.ok(extra <= total * 0.03, `лишних ${extra}`);
});
