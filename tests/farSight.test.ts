import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Autopilot } from '../src/control/autopilot.ts';
import { Simulation } from '../src/core/simulation.ts';
import { KeepDistance } from '../src/neural/keepDistance.ts';
import { joinCars, readObjects, type SeenObject } from '../src/neural/objects.ts';
import { SteadyScene } from '../src/neural/steadyScene.ts';
import { drawFarTruth } from '../src/sensors/birdsEye.ts';
import { sizable } from '../src/sensors/objects.ts';
import { FAR, LAYER, VIEW } from '../src/sensors/viewGrid.ts';
import { DEFAULT_TRAFFIC } from '../src/traffic/types.ts';
import { generateCity } from '../src/world/city.ts';

const ROWS = FAR.rows / 2;
const COLS = FAR.cols / 2;
const CELLS = ROWS * COLS;
const car = (forward: number, right: number, score = 0.9): SeenObject => ({ forward, right, angle: 0, length: 4.2, width: 1.8, score, speedForward: 25, speedRight: 0 });

/** Ответ дальней сетки с машинами в этих местах, как его даёт сеть. */
function farAnswer(cars: readonly [number, number][]): Float32Array {
  const out = new Float32Array(7 * CELLS);
  for (let i = 0; i < CELLS; i++) {
    for (const [forward, right] of cars) {
      const df = forward - (FAR.ahead - (Math.floor(i / COLS) + 0.5) * 2);
      const dr = right - (((i % COLS) + 0.5) * 2 - FAR.side);
      const heat = Math.exp(-(df * df + dr * dr) / 3.4);
      if (heat < 0.05 || heat <= out[i]) continue;
      [heat, df, dr, 1, 0, 2.5, 0].forEach((v, k) => (out[k * CELLS + i] = v));
    }
  }
  return out;
}

test('дальняя сетка: машины за 100 м и сзади находятся на своих местах, соседние полосы не слипаются', () => {
  const cars = readObjects(farAnswer([[104.3, 1.2], [103.6, -2.9], [-37.5, 4.1]]), 'far').sort((a, b) => a.right - b.right);
  assert.equal(cars.length, 3);
  for (const [i, [forward, right]] of [[103.6, -2.9], [104.3, 1.2], [-37.5, 4.1]].entries()) {
    assert.ok(Math.hypot(cars[i].forward - forward, cars[i].right - right) < 0.1, `${cars[i].forward} ${cars[i].right}`);
    assert.ok(Math.abs(cars[i].speedForward - 25) < 0.1);
  }
});

test('машина на границе двух сеток одна, а пропущенную вблизи добавляет дальняя, если уверена', () => {
  assert.equal(joinCars([car(54, 0)], [car(55.5, 0.4)]).length, 1);
  assert.equal(joinCars([car(54, 0)], [car(55, 4)]).length, 2);
  assert.equal(joinCars([], [car(30, 0, 0.5)]).length, 0);
  assert.equal(joinCars([], [car(30, 0, 0.8)]).length, 1);
  assert.equal(joinCars([], [car(90, 0, 0.5)]).length, 1);
});

test('различима ли машина: впереди до края сетки, сзади почти до края, сбоку только рядом', () => {
  assert.ok(sizable(118, 5) && sizable(-45, 4) && sizable(0, 15));
  assert.ok(!sizable(0, 31) && !sizable(80, 60));
});

test('правильный ответ для дальней сетки: видно изгиб автобана и разметку за 100 м', () => {
  const sim = new Simulation(generateCity({ seed: 1, country: true }), { traffic: { ...DEFAULT_TRAFFIC, cars: 0 } });
  const country = sim.city.roads.country!;
  const { line } = country.strands.filter((s) => s.kind === 'autobahn').sort((a, b) => b.line.length - a.line.length)[0];
  let s = 200;
  while (line.curvatureAt(s) < 1 / 800 || line.curvatureAt(s + 110) < 1 / 800) s += 20;
  const p = line.at(s);
  sim.vehicle.place(p.x, p.y, p.heading, p.z);
  const grid = new Uint8Array(FAR.rows * FAR.cols);
  drawFarTruth(sim, grid);
  const q = line.at(s + 105);
  const forward = (q.x - p.x) * Math.cos(p.heading) + (q.y - p.y) * Math.sin(p.heading);
  const right = (q.y - p.y) * Math.cos(p.heading) - (q.x - p.x) * Math.sin(p.heading);
  const row = Math.floor(FAR.ahead - forward);
  assert.ok(Math.abs(right) > 5, 'дорога должна заметно уйти вбок');
  assert.ok(grid[row * FAR.cols + Math.floor(right + FAR.side)] & LAYER.road);
  assert.ok(grid.subarray(row * FAR.cols, (row + 1) * FAR.cols).some((v) => v & LAYER.marking));
});

test('навигатор знает, где пройдёт полоса впереди, с точностью до полосы', () => {
  let worst = 0;
  let count = 0;
  for (let seed = 0; seed < 4; seed++) {
    const sim = new Simulation(generateCity({ seed: 70 + seed, country: true }), { traffic: { ...DEFAULT_TRAFFIC, cars: 0 } });
    sim.reset(seed, 'autobahn');
    const pilot = new Autopilot();
    for (let i = 0; i < 300; i++) {
      const action = pilot.act(sim);
      for (let k = 0; k < 6; k++) sim.step(action);
      const { strand } = sim.route;
      if (strand?.kind !== 'autobahn' || !sim.navigator.onAutobahn || !sim.gps.hasFix || sim.route.along + 100 > strand.line.length || i % 5) continue;
      const v = sim.vehicle;
      const p = strand.line.at(sim.route.along + 100);
      const right = (p.y - v.y) * Math.cos(v.heading) - (p.x - v.x) * Math.sin(v.heading) + sim.route.lateral;
      worst = Math.max(worst, Math.abs(sim.navigator.laneAhead(sim.gps, 100) - right));
      count++;
    }
  }
  assert.ok(count > 100);
  assert.ok(worst < 2.4, `ошибка ${worst.toFixed(1)} м`);
});

test('страховка: медленную машину в дуге далеко впереди замечает на своей полосе, а чужую полосу не трогает', () => {
  const path = (forward: number) => forward ** 2 / 1320;
  const seen = (right: number) => {
    const keep = new KeepDistance();
    let limit = Infinity;
    for (let i = 0; i < 5; i++) limit = keep.limit([{ ...car(90, right), firstSpeed: 20, speedForward: 20 }], 55, 0, i / 10, 0, path);
    return limit;
  };
  assert.ok(seen(path(90)) < 52);
  assert.equal(seen(path(90) - 4), Infinity);
});

test('экран: масштаб плавно идёт за самой дальней машиной и так же плавно возвращается', () => {
  const scene = new SteadyScene();
  const pose = { x: 0, y: 0, heading: 0, steer: 0 };
  let road = 'land';
  const answer = (cars: readonly [number, number][], at: number) =>
    ({ inputs: {}, pose: { ...pose }, at, steer: 0, targetSpeed: 10, speed: 10, view: new Float32Array(VIEW.rows * VIEW.cols * 8), objects: new Float32Array((12 * VIEW.rows * VIEW.cols) / 4), farView: new Float32Array(FAR.rows * FAR.cols * 2), farObjects: farAnswer(cars), guide: { road, turn: 0, distance: 900 }, light: null, lane: null, row: 0 }) as never;
  let last = scene.camera.ahead.value;
  let jump = 0;
  let time = 0;
  const run = (cars: readonly [number, number][], seconds: number) => {
    for (let i = 0; i < seconds * 10; i++, time += 0.1) {
      const t = time;
      const thought = answer(cars, t);
      for (let k = 0; k < 6; k++) {
        scene.update(thought, pose, t + k / 60, 1 / 60);
        jump = Math.max(jump, Math.abs(scene.camera.ahead.value - last));
        last = scene.camera.ahead.value;
      }
    }
  };
  run([], 1);
  jump = 0;
  assert.ok(scene.camera.ahead.value < 55);
  road = 'autobahn';
  run([[100, 0], [-30, 4]], 8);
  assert.ok(scene.camera.ahead.value > 105 && scene.camera.behind.value > 20, `${scene.camera.ahead.value} ${scene.camera.behind.value}`);
  road = 'land';
  run([], 14);
  assert.ok(scene.camera.ahead.value < 55 && scene.camera.behind.value < 8);
  assert.ok(jump < 2, `рывок ${jump.toFixed(1)} м`);
});
