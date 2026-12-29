import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Autopilot } from '../src/control/autopilot.ts';
import { Simulation } from '../src/core/simulation.ts';
import { generateCity } from '../src/world/city.ts';

test('навигатор: предупреждает о дугах шоссе в обе стороны и не тормозит на прямой', () => {
  for (const seed of [2, 3, 4, 5]) {
    const sim = new Simulation(generateCity({ seed, highway: true }));
    sim.reset(seed, true);
    const pilot = new Autopilot();
    let straight = 0;
    let arcs = 0;
    for (let i = 0; i < 900; i++) {
      const action = pilot.act(sim);
      for (let k = 0; k < 6; k++) sim.step(action);
      if (!sim.route.onHighway || !sim.navigator.onHighway) continue;
      const limit = sim.navigator.bendSpeed();
      const highway = sim.city.roads.highway!;
      const { s, d } = highway.locate(sim.vehicle.x, sim.vehicle.y);
      // Середина дуги: дорога поворачивает и за 25 м до нас, и через 25 м после.
      const turn = (from: number, to: number) => Math.abs(Math.sin(highway.pointAt(s + to, d).heading - highway.pointAt(s + from, d).heading));
      const bend = turn(-25, -15) > 0.1 && turn(15, 25) > 0.1;
      if (bend) arcs++;
      if (limit === Infinity) straight++;
      if (bend) assert.ok(limit < 21, `на дуге разрешает ${limit}`);
      assert.ok(limit > 13, `слишком медленно: ${limit}`);
    }
    if (arcs > 100) assert.ok(straight > 20, `прямых ${straight}`);
  }
});
