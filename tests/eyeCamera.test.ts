import assert from 'node:assert/strict';
import { test } from 'node:test';
import { wrapAngle } from '../src/core/math.ts';
import { EyeCamera, Glide, NO_MANOEUVRE, overhead, type Surroundings } from '../src/neural/eyeCamera.ts';
import { PaintMap } from '../src/neural/paintMap.ts';
import { SENSOR_LENSES } from '../src/render3d/cameraRig.ts';
import { VIEW } from '../src/sensors/viewGrid.ts';

const CALM: Surroundings = { road: 'city', turn: 0, distance: 60, speed: 9, steer: 0, farthest: 0, rear: 0, drift: 0, limit: 120, manoeuvre: NO_MANOEUVRE, focus: null };

/** Где камера окажется, если всё долго остаётся так. */
function settled(s: Partial<Surroundings>): EyeCamera {
  const camera = new EyeCamera();
  for (let i = 0; i < 600; i++) camera.move({ ...CALM, ...s }, 1 / 60);
  return camera;
}

test('камера: на перекрёстке и в повороте смотрит сверху, на прямой сзади', () => {
  assert.equal(overhead(CALM), 0);
  assert.equal(overhead({ ...CALM, turn: 1, distance: 12 }), 1);
  assert.ok(overhead({ ...CALM, distance: 10 }) > 0.7);
  assert.equal(overhead({ ...CALM, steer: -0.45, speed: 4 }), 1);
});

test('камера: задним ходом разворачивается назад, на короткой остановке ждёт, вперёд возвращается', () => {
  const camera = settled({ speed: -2 });
  assert.ok(Math.abs(wrapAngle(camera.yaw.value - Math.PI)) < 0.01);
  assert.ok(camera.tilt.value < 0.2, 'видно, что сзади, а не карту');
  for (let i = 0; i < 60; i++) camera.move({ ...CALM, speed: 0 }, 1 / 60);
  assert.ok(camera.reversing);
  let last = camera.yaw.value;
  for (let i = 0; i < 400; i++) {
    camera.move({ ...CALM, speed: 2 }, 1 / 60);
    assert.ok(Math.abs(wrapAngle(camera.yaw.value - last)) < 0.08, 'рывок');
    last = camera.yaw.value;
  }
  assert.ok(Math.abs(camera.yaw.value) < 0.01);
});

test('камера: при парковке сверху и близко, но место целиком на экране', () => {
  const manoeuvre = { parking: true, spot: null, farewell: null };
  const [close, far] = [settled({ speed: -1, manoeuvre }), settled({ speed: 1, manoeuvre: { ...manoeuvre, spot: { forward: 12, right: 6 } } })];
  assert.ok(close.tilt.value > 0.99 && Math.abs(close.yaw.value) < 0.01, 'сверху и не крутится, хотя едем назад');
  assert.ok(close.ahead.value + close.behind.value < 17);
  assert.ok(far.ahead.value > 14 && far.side.value > 2);
});

test('камера: припаркованную машину показывает спереди сбоку и продолжает жить', () => {
  const camera = settled({ speed: 0, manoeuvre: { parking: true, spot: null, farewell: 0.6 } });
  const off = Math.abs(wrapAngle(camera.yaw.value - Math.PI));
  assert.ok(off > 0.2 && off < 0.65, String(off));
  assert.ok(camera.tilt.value < 0.01 && camera.bye.value > 0.99 && camera.moving);
});

test('камера: на шоссе и автобане перекрёстков нет, Landstraße пролетает их, не поднимаясь', () => {
  for (const road of ['highway', 'autobahn'] as const) assert.equal(overhead({ ...CALM, road, turn: 1, distance: 0, speed: 25 }), 0);
  assert.equal(overhead({ ...CALM, road: 'land', distance: 0, speed: 25 }), 0);
  assert.equal(overhead({ ...CALM, road: 'land', turn: -1, distance: 5, speed: 6 }), 1);
});

test('камера: на автобане видно дальше, чем на Landstraße, а там дальше, чем в городе', () => {
  const [city, land, autobahn] = [settled({}), settled({ road: 'land', speed: 25 }), settled({ road: 'autobahn', speed: 45 })];
  assert.ok(city.ahead.value < land.ahead.value - 10 && land.ahead.value < autobahn.ahead.value - 30);
  assert.ok(land.low.value < city.low.value, 'на Landstraße камера ниже');
  assert.ok(settled({ farthest: 60 }).ahead.value > city.ahead.value + 20, 'идёт за дальней машиной');
  assert.ok(settled({ turn: 1, distance: 8 }).side.value > 4 && settled({ turn: -1, distance: 8 }).side.value < -4, 'смотрит туда, куда поворачиваем');
});

test('камера: трогается и останавливается плавно и не проскакивает цель при любой частоте кадров', () => {
  for (const dt of [1 / 144, 1 / 60, 1 / 10]) {
    const g = new Glide(0);
    let speed = 0;
    for (let t = 0; t < 6; t += dt) {
      g.to(1, 0.8, dt);
      assert.ok(g.value <= 1 + 1e-9);
      assert.ok(Math.abs(g.speed - speed) < 7 * dt, 'рывок');
      speed = g.speed;
    }
    assert.ok(g.value > 0.999);
  }
});

test('разметка: линия, которую проехали, остаётся на картинке, пока до неё меньше 50 м', () => {
  const lens = SENSOR_LENSES.find((l) => l.name === 'front')!;
  const map = new PaintMap([lens]);
  // Белая линия вдоль дороги в 1,8 м справа.
  const image = new Uint8Array(lens.width * lens.height * 3).fill(70);
  const sin = Math.sin(lens.pitch);
  const cos = Math.cos(lens.pitch);
  for (let y = 0; y < lens.height; y++) {
    for (let x = 0; x < lens.width; x++) {
      const slope = (y + 0.5 - lens.centerY) / lens.focus;
      const down = sin + slope * cos;
      if (down < 0.01) continue;
      const right = lens.right + (((x + 0.5 - lens.centerX) / lens.focus) * lens.up) / down;
      if (Math.abs(right - 1.8) < 0.12) image.fill(230, (y * lens.width + x) * 3, (y * lens.width + x) * 3 + 3);
    }
  }
  const cells = VIEW.rows * VIEW.cols;
  const view = new Float32Array(cells * 2).fill(1);
  const inputs = { front: { data: image, dims: [1, lens.height, lens.width, 3] } };
  const pose = { x: 0, y: 0, heading: 0, steer: 0 };
  map.look(inputs, view, pose, []);
  const shown = (px: number) => {
    const { pixels, width, column, row } = map.picture(pose);
    return pixels[((Math.floor(1.8 / 0.16) - row) * width + Math.floor(px / 0.16) - column) * 4 + 3] / 255;
  };
  assert.ok(shown(10) > 0.5);
  // Дальше едем вслепую: кадров нет, линия должна остаться на своём месте.
  pose.x = 50;
  assert.ok(shown(10) > 0.5, 'линия в 40 м позади забыта');
});
