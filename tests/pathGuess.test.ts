import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PathGuess } from '../src/neural/pathGuess.ts';
import { VIEW } from '../src/sensors/viewGrid.ts';

/** Вид сверху, где дорога это всё, для чего road возвращает true. */
function view(road: (forward: number, right: number) => boolean): Float32Array {
  const cells = VIEW.rows * VIEW.cols;
  const out = new Float32Array(cells * 8);
  for (let k = 0; k < cells; k++) {
    const forward = VIEW.ahead - (Math.floor(k / VIEW.cols) + 0.5) * VIEW.cell;
    out[k] = +road(forward, ((k % VIEW.cols) + 0.5) * VIEW.cell - VIEW.side);
  }
  return out;
}

test('линия пути: лёгкий поворот руля не уводит её с прямой дороги на тротуар', () => {
  const straight = view((_, right) => right > -6 && right < 2);
  for (const steer of [-0.15, 0, 0.15, 0.25]) {
    const path = new PathGuess().find(straight, steer, 0, 19);
    assert.ok(path.length > 20);
    for (const p of path) assert.ok(p.right < 2 && p.right > -6, `руль ${steer}: ${p.right.toFixed(1)} м вбок на ${p.forward.toFixed(0)} м`);
  }
});

test('линия пути: начало идёт по рулю, а продолжение повторяет изгиб дороги', () => {
  const radius = 59;
  const bend = view((f, r) => Math.abs(Math.hypot(f, r - radius) - radius) < 4);
  const path = new PathGuess().find(bend, 0.095, 24, 35);
  for (const p of path) assert.ok(Math.abs(Math.hypot(p.forward, p.right - radius) - radius) < 3, `${p.forward.toFixed(0)} м`);
  const anywhere = view(() => true);
  const turn = new PathGuess().find(anywhere, 0.8, 5, 6);
  assert.ok(turn.at(-1)!.heading > 0.7, 'на перекрёстке линия поворачивает вслед за рулём');
});
