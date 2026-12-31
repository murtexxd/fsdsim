import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Pose } from '../src/core/vehicle.ts';
import type { Danger } from '../src/neural/assistants.ts';
import { findLaneLines, lineAt } from '../src/neural/laneLines.ts';
import type { Thought } from '../src/neural/neuralDriver.ts';
import { SECTORS, sonar, SONAR_REACH } from '../src/neural/sonar.ts';
import { SteadyScene } from '../src/neural/steadyScene.ts';
import { VIEW } from '../src/sensors/viewGrid.ts';

const CELLS = VIEW.rows * VIEW.cols;
const FRAME = 1 / 60;

interface Seen {
  forward: number;
  right: number;
}

interface World {
  speed: number;
  /** Насколько машина сместилась вправо и под каким углом едет, рад. */
  drift?: number;
  car?: (t: number) => Seen;
  person?: (t: number) => Seen;
  red?: number;
  wants?: number;
}

/** Дорога с полосами по 4 м: линии в 2 м от середины полосы, край в 6 м. put рисует предмет на своём слое. */
function paint(draw: (put: (layer: number, forward: number, right: number, length: number, width: number) => void) => void, line: (forward: number, right: number) => boolean): Float32Array {
  const view = new Float32Array(CELLS * 8);
  const each = (run: (k: number, forward: number, right: number) => void) => {
    for (let k = 0; k < CELLS; k++) run(k, VIEW.ahead - (Math.floor(k / VIEW.cols) + 0.5) * VIEW.cell, ((k % VIEW.cols) + 0.5) * VIEW.cell - VIEW.side);
  };
  each((k, forward, right) => {
    view[k] = +(Math.abs(right) < 8);
    if (line(forward, right)) view[CELLS + k] = 0.9;
  });
  draw((layer, f, r, length, width) => each((k, forward, right) => {
    if (Math.abs(forward - f) < length / 2 && Math.abs(right - r) < width / 2) view[CELLS * layer + k] = 1;
  }));
  return view;
}

/** Едет несколько секунд и говорит, какие предупреждения успели загореться. Предметы заданы в городе: x вперёд, y вправо. */
function ride({ speed, drift = 0, car, person, red, wants = speed }: World, seconds = 3, helm = { net: false, row: null as number | null, weaving: false }) {
  const scene = new SteadyScene();
  const { assistants } = scene;
  const lit = new Set<Danger>();
  let zoomed = false;
  let thought: Thought | null = null;
  assistants.helm = helm;
  for (let f = 0; f < seconds * 60; f++) {
    const t = f * FRAME;
    const pose: Pose = { x: speed * t, y: drift * t, heading: 0, steer: 0 };
    if (f % 6 === 0) {
      const view = paint((put) => {
        const at = (p: Seen) => [p.forward - pose.x, p.right - pose.y] as const;
        if (car) put(2, ...at(car(t)), 4.4, 2);
        if (person) put(3, ...at(person(t)), 1.1, 1.1);
        if (red) put(5, red - pose.x, 4 - pose.y, 1.6, 1.6);
      }, (_, right) => Math.abs(Math.abs(right + pose.y) - 2) < 0.3);
      thought = { inputs: {}, pose: { ...pose }, at: t, steer: 0, targetSpeed: wants, speed, view, objects: null, farView: null, farObjects: null, guide: { road: 'city', turn: 0, distance: 60 }, light: red ? new Float32Array([0, 1, 0, 0]) : null, lane: null, row: 0 };
    }
    scene.update(thought, pose, t, FRAME);
    for (const a of Object.values(assistants.alerts)) if (a.level > 0.5) lit.add(a.kind);
    zoomed ||= assistants.focus !== null;
  }
  return { lit: [...lit].sort(), zoomed, scene };
}

test('ассистенты: на пустой дороге молчат', () => {
  assert.deepEqual(ride({ speed: 12 }).lit, []);
});

test('ассистенты: линия мигает с той стороны, куда уходим, но не при перестроении и не медленно', () => {
  const right = ride({ speed: 14, drift: 0.5 });
  assert.deepEqual(right.lit, ['lane']);
  assert.equal(right.scene.assistants.alerts.lane.side, 1);
  assert.equal(ride({ speed: 14, drift: -0.5 }).scene.assistants.alerts.lane.side, -1);
  assert.deepEqual(ride({ speed: 4, drift: 0.5 }).lit, []);
  assert.deepEqual(ride({ speed: 14, drift: 0.5 }, 3, { net: false, row: 1, weaving: true }).lit, []);
});

test('ассистенты: к человеку на пути камера приближается, а на тротуар внимания не обращает', () => {
  const crossing = ride({ speed: 8, person: (t) => ({ forward: 34, right: 4.5 - 1.3 * t }) });
  assert.ok(crossing.lit.includes('person'));
  assert.ok(crossing.zoomed);
  const calm = ride({ speed: 8 });
  assert.ok(crossing.scene.camera.ahead.value < calm.scene.camera.ahead.value - 10);
  assert.deepEqual(ride({ speed: 8, person: () => ({ forward: 30, right: 6.5 }) }).lit, []);
  assert.deepEqual(ride({ speed: 0, person: () => ({ forward: 8, right: 0 }) }).lit, []);
});

test('ассистенты: стоящая впереди машина опасна, только если пора резко тормозить', () => {
  assert.ok(ride({ speed: 14, car: () => ({ forward: 50, right: 0 }) }, 2.4).lit.includes('crash'));
  assert.ok(!ride({ speed: 6, car: () => ({ forward: 40, right: 0 }) }, 2.4).lit.includes('crash'));
  assert.ok(!ride({ speed: 14, car: () => ({ forward: 50, right: -4 }) }, 2.4).lit.includes('crash'));
});

test('ассистенты: дистанция на скорости и подрезающий сосед', () => {
  assert.ok(ride({ speed: 25, car: (t) => ({ forward: 14 + 25 * t, right: 0 }) }).lit.includes('gap'));
  assert.ok(!ride({ speed: 25, car: (t) => ({ forward: 40 + 25 * t, right: 0 }) }).lit.includes('gap'));
  const cut = ride({ speed: 20, car: (t) => ({ forward: 15 + 20 * t, right: -4 + Math.max(t - 1, 0) * 1.6 }) }, 2.4);
  assert.ok(cut.lit.includes('cut'));
  assert.equal(cut.scene.assistants.alerts.cut.side, -1);
  assert.ok(!ride({ speed: 20, car: (t) => ({ forward: 15 + 20 * t, right: -4 }) }).lit.includes('cut'));
});

test('ассистенты: сосед сбоку важен, когда мы едем на него', () => {
  const beside = (t: number) => ({ forward: 14 * t - 1, right: 4 });
  assert.ok(ride({ speed: 14, drift: 0.5, car: beside }).lit.includes('side'));
  assert.ok(!ride({ speed: 14, car: beside }).lit.includes('side'));
});

test('ассистенты: красный впереди и слишком быстрый водитель', () => {
  assert.ok(ride({ speed: 9, red: 45 }).lit.includes('red'));
  assert.ok(ride({ speed: 20, wants: 9 }).lit.includes('haste'));
  assert.ok(!ride({ speed: 20, wants: 9 }, 3, { net: true, row: 0, weaving: false }).lit.includes('haste'), 'сеть за рулём сама тормозит');
});

test('ассистенты: выключенные не показывают ничего', () => {
  const scene = new SteadyScene();
  scene.assistants.on = false;
  scene.assistants.update(scene, FRAME);
  assert.ok(!scene.assistants.busy && scene.assistants.focus === null);
});

test('линии полосы: находятся точнее клетки сети и вместе с наклоном, а зебра не линия', () => {
  const real = { offset: 1.3, slope: 0.05, bend: 0.001 };
  const near = (f: number, r: number, l: typeof real) => Math.abs(r - lineAt(l, f)) < 0.3;
  const lines = findLaneLines(paint(() => {}, (f, r) => near(f, r, real) || (near(f, r, { ...real, offset: -2.7 }) && Math.abs(f % 9) < 5)));
  const found = lines.find((l) => l.offset > 0)!;
  assert.ok(Math.abs(found.offset - real.offset) < 0.15, `${found.offset}`);
  assert.ok(Math.abs(lineAt(found, 15) - lineAt(real, 15)) < 0.3);
  assert.ok(lines.some((l) => Math.abs(l.offset + 2.7) < 0.2));
  const zebra = findLaneLines(paint(() => {}, (f, r) => Math.abs(f - 6) < 2 && Math.abs(r) < 7 && Math.abs(r % 1.4) < 0.7));
  assert.ok(zebra.every((l) => Math.abs(l.offset) > 4), 'только края дороги');
});

test('парктроник: расстояние до машины сзади и сбоку, пустые стороны молчат', () => {
  const car = { length: 4.2, width: 1.8 };
  const back = sonar([{ forward: -4.9, right: 0, angle: 0, ...car }]);
  assert.ok(Math.abs(Math.min(...back) - 0.7) < 0.05);
  assert.ok(back.slice(0, 4).every((d) => d === SONAR_REACH));
  const side = sonar([{ forward: 0, right: 2.3, angle: 0, ...car }]);
  assert.ok(Math.abs(side[3] - 0.5) < 0.05);
  assert.equal(side[SECTORS - 4], SONAR_REACH);
});
