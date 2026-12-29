import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FramePacer } from '../src/app/pacer.ts';

/** Сколько кадров в секунду рисуется на экране такой частоты. */
function drawn(hz: number, late = 0): number {
  const pacer = new FramePacer();
  let count = 0;
  let time = 1000;
  for (let i = 0; i < hz * 4; i++) {
    time += (1000 / hz) * (late && i % late === 0 ? 3 : 1);
    if (pacer.shouldDraw(time) && i >= hz * 2) count++;
  }
  return count / 2;
}

test('темп кадров: быстрый экран рисуется через раз, обычный каждый раз', () => {
  for (const [hz, fps] of [[60, 60], [75, 75], [120, 60], [144, 72], [165, 82.5], [240, 80]]) assert.ok(Math.abs(drawn(hz) - fps) <= 1.5, `${hz} Гц: ${drawn(hz)}`);
});

test('темп кадров: опоздавший кадр не откладывается ещё раз', () => {
  assert.ok(drawn(165, 5) >= 82);
});
