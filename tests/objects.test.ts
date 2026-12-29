import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Simulation } from '../src/core/simulation.ts';
import { MotionFilter } from '../src/neural/motionFilter.ts';
import { readObjects } from '../src/neural/objects.ts';
import { CAR_FIELDS, listObjects } from '../src/sensors/objects.ts';
import { VIEW } from '../src/sensors/viewGrid.ts';
import { generateCity } from '../src/world/city.ts';

const ROWS = VIEW.rows / 2;
const COLS = VIEW.cols / 2;
const CELLS = ROWS * COLS;

/** Ответ сети, в котором одна машина: центр размазан по соседним клеткам, как у настоящей сети. */
function paintCar(out: Float32Array, forward: number, right: number, heading: number, speed: number): void {
  for (let r = 0; r < ROWS; r++) {
    for (let c = 0; c < COLS; c++) {
      const df = forward - (VIEW.ahead - (r + 0.5));
      const dr = right - (c + 0.5 - VIEW.side);
      const heat = Math.exp(-(df * df + dr * dr) / 2);
      const i = r * COLS + c;
      if (heat <= out[i] || heat < 0.05) continue;
      out[i] = heat;
      [df, dr, Math.cos(heading), Math.sin(heading), (speed * Math.cos(heading)) / 10, (speed * Math.sin(heading)) / 10].forEach((v, k) => (out[(2 + k) * CELLS + i] = v));
    }
  }
}

test('ответ сети: две машины бок о бок остаются двумя, место и скорость точные', () => {
  const out = new Float32Array(12 * CELLS);
  paintCar(out, 30.3, -1.6, 0, 12);
  paintCar(out, 30.1, 1.4, Math.PI, 8);
  const cars = readObjects(out, 'cars').sort((a, b) => a.right - b.right);
  assert.equal(cars.length, 2);
  assert.ok(Math.abs(cars[0].forward - 30.3) < 0.05 && Math.abs(cars[0].right + 1.6) < 0.05);
  assert.ok(Math.abs(cars[0].speedForward - 12) < 0.1);
  assert.ok(Math.abs(cars[1].speedForward + 8) < 0.1 && Math.abs(Math.abs(cars[1].angle) - Math.PI) < 0.01);
  assert.equal(readObjects(out, 'people').length, 0);
});

test('правильный ответ: машина прямо за другой машиной считается закрытой', () => {
  const sim = new Simulation(generateCity({ seed: 1 }), { traffic: { cars: 6, pedestrians: 0 } as never });
  sim.reset(1);
  const { vehicle: me, traffic } = sim;
  const place = (car: (typeof traffic.cars)[number], forward: number) =>
    Object.assign(car.vehicle, { x: me.x + Math.cos(me.heading) * forward, y: me.y + Math.sin(me.heading) * forward, heading: me.heading });
  traffic.cars.forEach((car) => place(car, 500));
  place(traffic.cars[0], 10);
  place(traffic.cars[1], 18);
  const { cars } = listObjects(sim);
  const ahead = [10, 18].map((d) => {
    for (let i = 0; i < cars.length; i += CAR_FIELDS) if (Math.abs(cars[i] - d) < 0.1 && Math.abs(cars[i + 1]) < 0.1) return cars[i + 5];
    return null;
  });
  assert.deepEqual(ahead, [0, 1]);
});

test('слежение: дрожание расстояния вдали почти не двигает машину на экране', () => {
  const trust = { along: 2.5, across: 0.6, agility: 3 };
  const track = new MotionFilter(40, 0, trust, 12);
  let worst = 0;
  for (let k = 0; k < 60; k++) {
    const x = track.x;
    track.advance(0.1, trust.agility);
    track.measure(40 + (k % 2 ? 1.5 : -1.5), 0, 0, trust);
    track.measureSpeed(0, 0, 3);
    if (k > 10) worst = Math.max(worst, Math.abs(track.x - x));
  }
  assert.ok(worst < 0.75, `прыжок ${worst.toFixed(2)} м при дрожании 3 м`);
});
