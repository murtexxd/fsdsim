import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CARS, PEOPLE, Watch } from '../src/neural/watch.ts';

const pose = { x: 5, y: -3, heading: 0.7, steer: 0 };
const blob = (forward: number, right: number) => ({ forward, right, angle: 0, length: 4.2, width: 1.8 });

test('слежение страховки: скорость считается по перемещению, даже если сеть называет обратную', () => {
  const watch = new Watch(CARS);
  let car;
  for (let k = 0; k <= 10; k++) {
    [car] = watch.update([{ ...blob(8, 10 - 0.6 * k + (k % 2 ? 0.1 : -0.1)), speedForward: 0, speedRight: 5 } as never], pose, k / 10);
  }
  assert.ok(Math.abs(car!.speedRight! + 6) < 1 && Math.abs(car!.speedForward!) < 0.7, `${car!.speedForward} ${car!.speedRight}`);
});

test('слежение страховки: пропавшего человека помнит около секунды, случайную вспышку сразу забывает', () => {
  const watch = new Watch(PEOPLE);
  for (let k = 0; k < 5; k++) watch.update([blob(6, 0)], pose, k / 10);
  assert.equal(watch.update([], pose, 1.2).length, 1);
  assert.equal(watch.update([], pose, 1.6).length, 0);
  watch.update([blob(9, 1)], pose, 2);
  assert.equal(watch.update([], pose, 2.1).length, 0);
});
