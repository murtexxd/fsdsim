import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Simulation } from '../src/core/simulation.ts';
import { drawTruth } from '../src/sensors/birdsEye.ts';
import { LAYER, VIEW } from '../src/sensors/viewGrid.ts';
import { DEFAULT_TRAFFIC } from '../src/traffic/types.ts';
import { generateCity } from '../src/world/city.ts';

test('вид сверху: машина на дороге, осевая линия слева, соседняя машина на своём месте', () => {
  const sim = new Simulation(generateCity({ seed: 1 }), { traffic: { ...DEFAULT_TRAFFIC, cars: 1 } });
  const grid = new Uint8Array(VIEW.rows * VIEW.cols);
  const at = (forward: number, right: number) =>
    grid[Math.floor((VIEW.ahead - forward) / VIEW.cell) * VIEW.cols + Math.floor((right + VIEW.side) / VIEW.cell)];
  for (let seed = 0; seed < 20; seed++) {
    sim.reset(seed);
    const me = sim.vehicle;
    if (sim.city.parking.near(me.x, me.y, 20).length) continue; // парковка сдвигает край асфальта
    const other = sim.traffic.cars[0].vehicle;
    other.place(me.x + Math.cos(me.heading) * 9, me.y + Math.sin(me.heading) * 9, me.heading);
    drawTruth(sim, grid);
    assert.ok(at(0, 0) & LAYER.road);
    assert.ok(at(9, 0) & LAYER.car);
    assert.ok(!(at(4, 0) & LAYER.car));
    // Дорога кончается в двух метрах справа и в шести слева, ось проходит в двух метрах слева.
    assert.ok(!(at(0, 3) & LAYER.road) && at(0, -5) & LAYER.road);
    let left = 0;
    for (let f = -8; f < 8; f += 0.5) left += +!!((at(f, -2.1) | at(f, -1.9)) & LAYER.marking);
    assert.ok(left > 6, `штрихов ${left}`);
  }
});

test('вид сверху: свободное место рядом и светофор с нужным цветом впереди', () => {
  const city = generateCity({ seed: 1 });
  const sim = new Simulation(city);
  const grid = new Uint8Array(VIEW.rows * VIEW.cols);
  const seen = (x: number, y: number) => {
    const { x: mx, y: my, heading } = sim.vehicle;
    const f = (x - mx) * Math.cos(heading) + (y - my) * Math.sin(heading);
    const r = (y - my) * Math.cos(heading) - (x - mx) * Math.sin(heading);
    return grid[Math.floor((VIEW.ahead - f) / VIEW.cell) * VIEW.cols + Math.floor((r + VIEW.side) / VIEW.cell)];
  };
  let lights = 0;
  for (const bay of city.parking.bays.filter((b) => b !== null).slice(0, 12)) {
    const free = bay.slots.find((s) => !s.car)!;
    const taken = bay.slots.find((s) => s.car);
    const heading = (bay.dir * Math.PI) / 2;
    const { lane, offset } = city.roads.nearestLane(free.x, free.y, heading);
    const p = city.roads.lanePoint(lane, offset);
    sim.vehicle.place(p.x, p.y, heading);
    drawTruth(sim, grid);
    assert.ok(seen(free.x, free.y) & LAYER.slot && !(seen(free.x, free.y) & LAYER.car));
    if (taken && Math.hypot(taken.x - p.x, taken.y - p.y) < 11) assert.ok(seen(taken.x, taken.y) & LAYER.car && !(seen(taken.x, taken.y) & LAYER.slot));
    const node = city.roads.laneEnd(lane);
    for (const h of city.signals.heads(node)) {
      if (h.dir !== bay.dir || Math.hypot(h.x - p.x, h.y - p.y) > 35) continue;
      assert.ok(seen(h.x, h.y) & LAYER[city.signals.light(node, h.dir, sim.traffic.time)]);
      lights++;
    }
  }
  assert.ok(lights > 4);
});
