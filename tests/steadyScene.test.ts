import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Rng } from '../src/core/math.ts';
import type { Pose } from '../src/core/vehicle.ts';
import type { Thought } from '../src/neural/neuralDriver.ts';
import { SteadyScene } from '../src/neural/steadyScene.ts';
import { VIEW } from '../src/sensors/viewGrid.ts';

const CELLS = VIEW.rows * VIEW.cols;
const FRAME = 1 / 60;

/** Ответ сети: дорога прямо и, если нужно, машина в этом месте. */
function answer(at: number, pose: Pose, car: { forward: number; right: number } | null): Thought {
  const view = new Float32Array(CELLS * 8);
  for (let k = 0; k < CELLS; k++) {
    const forward = VIEW.ahead - (Math.floor(k / VIEW.cols) + 0.5) * VIEW.cell;
    const right = ((k % VIEW.cols) + 0.5) * VIEW.cell - VIEW.side;
    view[k] = +(Math.abs(right) < 6);
    if (car && Math.abs(forward - car.forward) < 2.2 && Math.abs(right - car.right) < 1) view[CELLS * 2 + k] = 1;
  }
  return { inputs: {}, pose: { ...pose }, at, steer: 0, targetSpeed: 10, speed: 10, view, objects: null, farView: null, farObjects: null, guide: { road: 'city', turn: 0, distance: 60 }, light: null, lane: null, row: 0 };
}

/** Едем вперёд со скоростью speed. car(t) место машины в городе. Возвращает, где она видна в каждом кадре. */
function drive(scene: SteadyScene, speed: number, car: (t: number, i: number) => number | null, seconds = 4) {
  const out: { t: number; x: number; alpha: number; count: number }[] = [];
  let thought: Thought | null = null;
  for (let f = 0; f < seconds * 60; f++) {
    const t = f * FRAME;
    const pose = { x: speed * t, y: 0, heading: 0, steer: 0 };
    if (f % 6 === 0) {
      const x = car(t, f / 6);
      thought = answer(t, pose, x === null ? null : { forward: x - pose.x, right: 0 });
    }
    scene.update(thought, pose, t, FRAME);
    const [c] = scene.things.cars;
    out.push({ t, x: c ? pose.x + c.forward : NaN, alpha: c?.alpha ?? 0, count: scene.things.cars.length });
  }
  return out;
}

test('экран сети: дрожащая стоящая машина почти не дёргается и остаётся на месте', () => {
  const steps = (soft: boolean) => {
    const rng = new Rng(3);
    const scene = new SteadyScene();
    scene.soft = soft;
    const seen = drive(scene, 0, () => 15 + rng.normal() * 0.5).slice(60);
    const jumps = seen.slice(1).map((s, i) => Math.abs(s.x - seen[i].x));
    return { worst: Math.max(...jumps), middle: seen.reduce((sum, s) => sum + s.x, 0) / seen.length };
  };
  const raw = steps(false);
  const soft = steps(true);
  assert.ok(soft.worst < raw.worst / 6, `рывок ${soft.worst.toFixed(2)} м против ${raw.worst.toFixed(2)} м`);
  assert.ok(Math.abs(soft.middle - 15) < 0.25, `среднее место ${soft.middle.toFixed(2)}`);
});

test('экран сети: сглаживание не отстаёт от движущейся машины', () => {
  const seen = drive(new SteadyScene(), 20, (t) => 12 + 24 * t);
  for (const s of seen.slice(90)) assert.ok(Math.abs(s.x - 12 - 24 * s.t) < 0.8, `${s.t.toFixed(2)} с: ${(s.x - 12 - 24 * s.t).toFixed(2)} м`);
  assert.ok(seen.every((s) => s.count <= 1), 'машина не двоится');
});

test('экран сети: пропуск ответа не мигает, случайная вспышка едва видна, пропавшая машина исчезает', () => {
  const blink = drive(new SteadyScene(), 5, (t, i) => (i % 5 === 4 ? null : 15 + 5 * t)).slice(60);
  assert.ok(Math.min(...blink.map((s) => s.alpha)) > 0.95);
  const flash = drive(new SteadyScene(), 0, (_, i) => (i === 10 ? 15 : null));
  assert.ok(Math.max(...flash.map((s) => s.alpha)) < 0.35);
  const gone = drive(new SteadyScene(), 0, (t) => (t < 2 ? 15 : null));
  assert.equal(gone.filter((s) => s.t < 3.5).at(-1)!.count, 0);
});

test('экран сети: накопленная дорога остаётся на месте, когда машина едет и поворачивает', () => {
  const scene = new SteadyScene();
  let pose: Pose = { x: 0, y: 0, heading: 0, steer: 0 };
  for (let i = 0; i < 30; i++) {
    pose = { x: i * 0.8, y: 0, heading: i * 0.01, steer: 0 };
    const t = answer(i * 0.1, pose, null);
    // Край дороги в городе прямой: y от -6 до 6.
    for (let k = 0; k < CELLS; k++) {
      const f = VIEW.ahead - (Math.floor(k / VIEW.cols) + 0.5) * VIEW.cell;
      const r = ((k % VIEW.cols) + 0.5) * VIEW.cell - VIEW.side;
      t.view![k] = +(Math.abs(f * Math.sin(pose.heading) + r * Math.cos(pose.heading)) < 6);
    }
    scene.update(t, pose, i * 0.1, 0.1);
    let wrong = 0;
    for (let k = 0; k < CELLS; k++) if (scene.ground[k] > 0.5 !== t.view![k] > 0.5) wrong++;
    assert.ok(wrong / CELLS < 0.02, `ответ ${i}: ${wrong} клеток`);
  }
});

test('экран сети: после перестановки машины старая картина пропадает сразу', () => {
  const scene = new SteadyScene();
  drive(scene, 0, () => 15);
  const pose = { x: 500, y: 300, heading: 1, steer: 0 };
  scene.update(answer(4, pose, null), pose, 4, FRAME);
  assert.equal(scene.things.cars.length, 0);
  assert.equal(scene.groundBlend, 1);
});
