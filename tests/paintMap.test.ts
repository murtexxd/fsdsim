import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PAINT_CELL, PaintMap, type Lens } from '../src/neural/paintMap.ts';
import { VIEW } from '../src/sensors/viewGrid.ts';

const LENS: Lens = { name: 'front', forward: 0.4, up: 1.6, right: 0, yaw: 0, pitch: 0.1, focus: 150, centerX: 128, centerY: 56, width: 256, height: 112 };
const POSE = { x: 40, y: 70, heading: 0.6, steer: 0 };
const ROAD = new Float32Array(VIEW.rows * VIEW.cols * 2).fill(1);

/** Кадр плоской дороги; paint говорит, какого цвета точка земли. */
function frame(shade: (forward: number, right: number) => number) {
  const { width, height, focus, up, pitch, centerX, centerY, forward } = LENS;
  const data = new Uint8Array(width * height * 3).fill(200);
  for (let y = 0; y < height; y++) {
    const down = pitch + Math.atan((y + 0.5 - centerY) / focus);
    if (down < 0.01) continue;
    const along = up / Math.tan(down);
    const depth = along * Math.cos(pitch) + up * Math.sin(pitch);
    for (let x = 0; x < width; x++) data.fill(shade(along + forward, ((x + 0.5 - centerX) * depth) / focus), (y * width + x) * 3, (y * width + x) * 3 + 3);
  }
  return { front: { data, dims: [1, height, width, 3] } };
}

/** Непрозрачность линии на экране в точке относительно машины. */
function shown(map: PaintMap, forward: number, right: number): number {
  const { pixels, width, column, row } = map.picture(POSE);
  const x = POSE.x + forward * Math.cos(POSE.heading) - right * Math.sin(POSE.heading);
  const y = POSE.y + forward * Math.sin(POSE.heading) + right * Math.cos(POSE.heading);
  return pixels[((Math.floor(y / PAINT_CELL) - row) * width + Math.floor(x / PAINT_CELL) - column) * 4 + 3] / 255;
}

test('разметка: тонкая линия из кадра ложится на своё место, рядом чисто', () => {
  const map = new PaintMap([LENS]);
  map.look(frame((_, r) => (Math.abs(r - 1.8) < 0.1 ? 225 : 70)), ROAD, POSE, []);
  for (const f of [7, 9, 12]) {
    assert.ok(shown(map, f, 1.8) > 0.5, `линии нет в ${f} м`);
    assert.ok(shown(map, f, 1) < 0.1 && shown(map, f, 2.6) < 0.1, `грязь в ${f} м`);
  }
});

test('разметка: широкое светлое (тротуар) не считается линией', () => {
  const map = new PaintMap([LENS]);
  map.look(frame((_, r) => (r > 1.5 ? 190 : 70)), ROAD, POSE, []);
  for (const f of [7, 9, 12]) assert.ok(shown(map, f, 3) < 0.1);
});

test('разметка: светлую полосу, которую сеть не считает разметкой, не рисуем', () => {
  const map = new PaintMap([LENS]);
  map.look(frame((_, r) => (Math.abs(r - 1.8) < 0.1 ? 225 : 70)), ROAD.slice().fill(0, ROAD.length / 2), POSE, []);
  assert.ok(shown(map, 9, 1.8) < 0.1);
});

test('разметка: вне дороги, которую видит сеть, и за машиной линий нет', () => {
  const line = frame((_, r) => (Math.abs(r - 1.8) < 0.1 ? 225 : 70));
  const off = new PaintMap([LENS]);
  off.look(line, new Float32Array(ROAD.length), POSE, []);
  assert.ok(shown(off, 9, 1.8) < 0.1);
  const behind = new PaintMap([LENS]);
  behind.look(line, ROAD, POSE, [{ forward: 9, right: 1.8, angle: 0, length: 4, width: 1.8 }] as never);
  assert.ok(shown(behind, 12, 1.8) < 0.1);
});
