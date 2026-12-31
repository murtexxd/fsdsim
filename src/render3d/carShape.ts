import * as THREE from 'three';
import { mergeGeometries, toCreasedNormals } from 'three/addons/utils/BufferGeometryUtils.js';
import { DEFAULT_VEHICLE } from '../core/vehicle.ts';
import { Model } from './model.ts';

type P = readonly [number, number];

/** Силуэт машины сбоку: x вперёд, y вверх, м. Чтобы добавить кузов, допиши его в SHAPES. */
interface Outline {
  /** Верх нижней части: от передка через капот к багажнику. */
  deck: readonly P[];
  /** Кабина: низ и верх лобового стекла, верх и низ заднего. */
  cabin: readonly [P, P, P, P];
}

const SHAPES = {
  sedan: { deck: [[2.02, 0.74], [1.86, 0.8], [0.98, 0.93], [-1.42, 0.95], [-2.0, 0.92]], cabin: [[1.02, 0.9], [0.28, 1.38], [-0.88, 1.38], [-1.58, 0.92]] },
  hatch: { deck: [[2.02, 0.74], [1.84, 0.82], [1.12, 0.95], [-1.6, 0.98], [-2.04, 0.94]], cabin: [[1.16, 0.92], [0.42, 1.43], [-1.5, 1.4], [-2.0, 0.94]] },
  suv: { deck: [[2.04, 0.84], [1.92, 0.94], [1.0, 1.02], [-1.7, 1.04], [-2.05, 1.0]], cabin: [[1.02, 0.98], [0.5, 1.56], [-1.68, 1.56], [-2.02, 1.0]] },
} satisfies Record<string, Outline>;

export const BODIES = Object.keys(SHAPES) as (keyof typeof SHAPES)[];
export type BodyKind = keyof typeof SHAPES;

/** Одна и та же машина всегда выглядит одинаково. */
export function bodyFor(tint: number): number {
  return Math.floor(tint * 97) % BODIES.length;
}

export interface CarShape {
  /** Крашеные части. */
  body: THREE.BufferGeometry;
  roof: THREE.BufferGeometry;
  glass: THREE.BufferGeometry;
  /** Бамперы, решётка, фары, номера, ручки; цвета в вершинах. */
  trim: THREE.BufferGeometry;
  /** Детали кабины, которые прячутся вместе с ней: зеркала. */
  mirrors: THREE.BufferGeometry;
  brake: THREE.BufferGeometry;
}

const { width: W, wheelbase } = DEFAULT_VEHICLE;
const AXLE = wheelbase / 2;
export const WHEEL = 0.34;
const ARCH = 0.41;
const FLOOR = 0.27;
/** Щели между деталями кузова. */
const GAP = '#26282b';
/** К носу и корме кузов сужается: откуда начинает и на какую долю. */
const TAPER = { from: 1.25, to: 2.12, by: 0.09 };
/** Полуширина кабины внизу и доля, до которой она сужается на высоте 0.45 м. */
const CABIN_HALF = W * 0.445;
const CABIN_TAPER = 0.2;

/** Полуширина кузова на этом расстоянии от середины машины. */
function halfWidth(x: number): number {
  const t = Math.min(Math.max((Math.abs(x) - TAPER.from) / (TAPER.to - TAPER.from), 0), 1);
  return (W / 2) * (1 - TAPER.by * t * t);
}

export function carShape(kind: BodyKind): CarShape {
  const { deck, cabin } = SHAPES[kind];
  const [foot, brow, back, tail] = cabin;
  const base = foot[1];
  const half = (y: number) => CABIN_HALF * (1 - (CABIN_TAPER * Math.max(y - base, 0)) / 0.45);

  const side = new THREE.Shape();
  side.moveTo(-2.04, FLOOR + 0.06);
  for (const x of [-AXLE, AXLE]) {
    side.lineTo(x - ARCH, FLOOR);
    side.absarc(x, WHEEL, ARCH, Math.PI + 0.15, -0.15, true);
  }
  side.lineTo(2.0, FLOOR + 0.04);
  side.quadraticCurveTo(2.12, FLOOR + 0.1, 2.12, 0.52);
  side.quadraticCurveTo(2.12, deck[0][1] - 0.02, ...deck[0]);
  for (const p of deck.slice(1)) side.lineTo(...p);
  side.quadraticCurveTo(-2.12, deck.at(-1)![1] - 0.02, -2.12, 0.68);
  side.quadraticCurveTo(-2.14, FLOOR + 0.12, -2.04, FLOOR + 0.06);

  const top = new THREE.Shape();
  top.moveTo(tail[0], tail[1] - 0.05);
  top.lineTo(foot[0], foot[1] - 0.05);
  top.lineTo(...foot);
  top.quadraticCurveTo((foot[0] + brow[0]) / 2 + 0.03, (foot[1] + brow[1]) / 2 + 0.05, ...brow);
  top.quadraticCurveTo((brow[0] + back[0]) / 2, brow[1] + 0.07, ...back);
  top.quadraticCurveTo((back[0] + tail[0]) / 2 - 0.03, (back[1] + tail[1]) / 2 + 0.06, ...tail);
  const roof = extrude(top, CABIN_HALF, 0.06);
  const at = roof.getAttribute('position');
  for (let i = 0; i < at.count; i++) at.setZ(i, (at.getZ(i) * half(at.getY(i))) / CABIN_HALF);

  // Стёкла лежат на пару сантиметров снаружи кабины.
  const glass: THREE.BufferGeometry[] = [];
  const pane = (x: number, y: number, z: number) => [x, y, z] as const;
  const across = (a: P, b: P, out: number, from: number, to: number) => {
    const p = (t: number): P => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const nx = (Math.abs(b[1] - a[1]) / len) * 0.045 * out;
    const ny = (Math.abs(b[0] - a[0]) / len) * 0.045;
    const [lo, hi] = [p(from), p(to)];
    glass.push(
      polygon(
        [pane(lo[0] + nx, lo[1] + ny, -half(lo[1]) * 0.9), pane(lo[0] + nx, lo[1] + ny, half(lo[1]) * 0.9), pane(hi[0] + nx, hi[1] + ny, half(hi[1]) * 0.88), pane(hi[0] + nx, hi[1] + ny, -half(hi[1]) * 0.88)],
        [out, 0.3, 0],
      ),
    );
  };
  across(foot, brow, 1, 0.08, 0.93);
  across(tail, back, -1, 0.2, 0.92);
  const low = base + 0.07;
  const high = brow[1] - 0.05;
  const slope = (a: P, b: P, y: number) => a[0] + ((b[0] - a[0]) * (y - a[1])) / (b[1] - a[1]);
  const pillar = (brow[0] + back[0]) / 2 + 0.12;
  for (const s of [-1, 1]) {
    const window = (points: P[]) => glass.push(polygon(points.map(([x, y]) => pane(x, y, s * (half(y) + 0.012))), [0, 0.2, s]));
    window([[slope(foot, brow, low) - 0.16, low], [slope(foot, brow, high) - 0.1, high], [pillar + 0.04, high], [pillar + 0.04, low]]);
    window([[pillar - 0.04, low], [pillar - 0.04, high], [slope(tail, back, high) + 0.12, high], [slope(tail, back, low) + 0.26, low]]);
  }

  const dark = '#1d2124';
  const chrome = '#c3c8cb';
  const nose = deck[0][1];
  const rear = deck.at(-1)![1];
  const trim = new Model()
    .box('#101214', 3.9, 0.34, W * 0.74, 0, 0.42, 0)
    // Перед: решётка в рамке, нижний воздухозаборник, губа.
    .box('#0b0d0e', 0.05, 0.15, 0.84, 2.1, nose - 0.14, 0)
    .box(chrome, 0.05, 0.018, 0.9, 2.115, nose - 0.06, 0)
    .box('#0b0d0e', 0.05, 0.13, 1.06, 2.105, 0.37, 0)
    .box(dark, 0.12, 0.05, W * 0.78, 2.05, 0.3, 0)
    .add(new THREE.CylinderGeometry(0.052, 0.052, 0.03, 16).rotateZ(Math.PI / 2), chrome, 2.135, nose - 0.13, 0)
    // Зад: диффузор, щель багажника.
    .box(dark, 0.1, 0.17, W * 0.84, -2.085, 0.36, 0)
    .box('#0b0d0e', 0.02, 0.012, 1.24, -2.12, rear - 0.24, 0);
  for (let i = 0; i < 3; i++) trim.box('#3a4045', 0.03, 0.012, 0.8, 2.125, nose - 0.19 + i * 0.038, 0).box('#2a2f33', 0.03, 0.012, 1.02, 2.13, 0.335 + i * 0.036, 0);
  for (const z of [-0.45, -0.15, 0.15, 0.45]) trim.box('#0b0d0e', 0.1, 0.1, 0.02, -2.1, 0.32, z);
  plate(trim, 2.15, 0.5, 1);
  plate(trim, -2.145, 0.55, -1);
  const lens = (r: number, depth: number) => new THREE.CylinderGeometry(r, r, depth, 14).rotateZ(Math.PI / 2);
  for (const s of [-1, 1]) {
    // Фара: тёмный корпус, две линзы, светлая полоска ходовых огней и поворотник с краю.
    const tilt: [number, number, number] = [0, s * -0.08, 0.06];
    trim.box('#23282c', 0.09, 0.12, 0.36, 2.085, nose - 0.11, s * 0.61, tilt);
    trim.add(lens(0.042, 0.03), '#fffdf2', 2.128, nose - 0.1, s * 0.52, tilt).add(lens(0.038, 0.03), '#f3f6f8', 2.122, nose - 0.1, s * 0.62, tilt);
    trim.box('#ffffff', 0.1, 0.018, 0.35, 2.09, nose - 0.166, s * 0.61, tilt).box('#ff9a2e', 0.09, 0.07, 0.035, 2.082, nose - 0.095, s * 0.755, tilt);
    // Противотуманки в чёрных нишах.
    trim.box('#0b0d0e', 0.04, 0.12, 0.2, 2.095, 0.38, s * 0.64, [0, s * -0.12, 0]).add(lens(0.036, 0.03), '#e9edf0', 2.115, 0.38, s * 0.64);
    // Задние фонари в тёмной оправе, белый задний ход, отражатели и выхлоп.
    trim.box('#1a0c0c', 0.07, 0.15, 0.37, -2.085, rear - 0.15, s * 0.6, [0, s * 0.08, 0]).box('#f4f4f0', 0.02, 0.03, 0.12, -2.125, rear - 0.205, s * 0.5, [0, s * 0.08, 0]);
    trim.box('#a01717', 0.02, 0.035, 0.16, -2.125, 0.46, s * 0.62);
    trim.add(new THREE.CylinderGeometry(0.036, 0.036, 0.12, 12).rotateZ(Math.PI / 2), '#81878b', -2.1, 0.31, s * 0.52).add(lens(0.028, 0.01), '#08090a', -2.163, 0.31, s * 0.52);
    // Порог, щели дверей, молдинг под стёклами, ручки.
    trim.box(dark, wheelbase - ARCH * 2, 0.09, 0.05, 0, FLOOR + 0.05, s * (W / 2 - 0.008));
    const door = (x: number, from: number) => trim.box(GAP, 0.007, base - 0.03 - from, 0.012, x, (base - 0.03 + from) / 2, s * (W / 2 - 0.003));
    // Крайние щели упираются в арки, средняя идёт до порога.
    door(0.92, 0.56);
    door(pillar, 0.415);
    door(-0.95, 0.6);
    trim.box(GAP, 1.7, 0.007, 0.012, 0, 0.415, s * (W / 2 - 0.003));
    trim.box('#15191c', 0.92 + 1.5, 0.022, 0.02, -0.28, base - 0.012, s * (CABIN_HALF + 0.004));
    for (const x of [pillar + 0.17, -0.78]) trim.box('#101214', 0.19, 0.05, 0.006, x, base - 0.13, s * (W / 2 + 0.001)).box(chrome, 0.16, 0.024, 0.026, x, base - 0.122, s * (W / 2 + 0.014));
    // Окантовка арок: у внедорожника широкая.
    const lip = kind === 'suv' ? 0.034 : 0.014;
    for (const x of [-AXLE, AXLE]) trim.add(new THREE.TorusGeometry(ARCH + lip * 0.4, lip, 4, 16, Math.PI), dark, x, WHEEL, s * (halfWidth(x) - 0.004));
    // Повторитель поворота на крыле.
    trim.box('#ff9a2e', 0.07, 0.03, 0.012, 0.86 + 0.14, base - 0.2, s * (W / 2 + 0.001));
  }
  // Щели капота и багажника лежат на самом кузове.
  const [, , hood, trunk] = deck;
  const run = (a: P, b: P, z0: number, z1: number) => {
    const len = Math.hypot(b[0] - a[0], b[1] - a[1], z1 - z0);
    const turn = new THREE.Euler().setFromQuaternion(new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(1, 0, 0), new THREE.Vector3(b[0] - a[0], b[1] - a[1], z1 - z0).normalize()));
    trim.box(GAP, len, 0.006, 0.008, (a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (z0 + z1) / 2, [turn.x, turn.y, turn.z]);
  };
  const [, lipEdge] = deck;
  for (const s of [-1, 1]) run(lipEdge, hood, s * 0.6, s * 0.72);
  run([lipEdge[0], lipEdge[1]], [lipEdge[0] + 0.001, lipEdge[1]], -0.6, 0.6);
  if (kind === 'sedan') for (const s of [-1, 1]) run([-1.55, trunk[1] - 0.008], [-1.98, rear + 0.003], s * 0.68, s * 0.64);

  // Прячется вместе с кабиной: зеркала, дворники, плавник антенны, рейлинги.
  const mirrors = new Model();
  for (const s of [-1, 1]) {
    const x = foot[0] - 0.24;
    mirrors.box(dark, 0.06, 0.03, 0.16, x, base + 0.05, s * (W / 2 - 0.02));
    mirrors.add(new THREE.SphereGeometry(0.1, 14, 10).scale(0.62, 0.72, 1.12), '#24292d', x, base + 0.11, s * (W / 2 + 0.085));
    mirrors.box('#8fa3b2', 0.008, 0.098, 0.165, x - 0.05, base + 0.11, s * (W / 2 + 0.085));
  }
  const lean = Math.atan2(brow[1] - foot[1], brow[0] - foot[0]);
  const up = (t: number): P => [foot[0] + (brow[0] - foot[0]) * t + 0.055, foot[1] + (brow[1] - foot[1]) * t + 0.055];
  for (const z of [-0.4, 0.14]) mirrors.box('#0c0e0f', 0.02, 0.014, 0.52, ...up(0.12), z + 0.1, [0.0, 0.0, lean]).box('#0c0e0f', 0.2, 0.014, 0.018, ...up(0.08), z + 0.02, [0, 0.35, lean]);
  const fin = new THREE.ExtrudeGeometry(new THREE.Shape([new THREE.Vector2(0.09, 0), new THREE.Vector2(-0.09, 0), new THREE.Vector2(-0.07, 0.075)]), { depth: 0.024, bevelEnabled: false }).translate(0, 0, -0.012);
  mirrors.add(fin, dark, back[0] + 0.28, brow[1] + 0.03, 0);
  if (kind === 'suv') for (const s of [-1, 1]) mirrors.box('#aeb4b8', brow[0] - back[0] - 0.4, 0.03, 0.035, (brow[0] + back[0]) / 2, brow[1] + 0.07, s * 0.58);

  const brake = new Model();
  for (const s of [-1, 1]) brake.box('#ffffff', 0.08, 0.085, 0.33, -2.092, rear - 0.138, s * 0.6, [0, s * 0.08, 0]);
  brake.box('#ffffff', 0.02, 0.022, 0.94, -2.122, rear - 0.12, 0);

  const body = extrude(side, W / 2, 0.09);
  const skin = body.getAttribute('position');
  for (let i = 0; i < skin.count; i++) skin.setZ(i, (skin.getZ(i) * halfWidth(skin.getX(i))) / (W / 2));
  return { body, roof, glass: mergeGeometries(glass), trim: trim.build(), mirrors: mirrors.build(), brake: brake.build() };
}

/** Номер: синяя полоска слева и чёрные знаки. */
export function plate(m: Model, x: number, y: number, out: number): void {
  m.box('#1b1e20', 0.02, 0.13, 0.55, x - out * 0.012, y, 0).box('#f3f4f1', 0.02, 0.11, 0.52, x, y, 0);
  const at = (z: number) => -out * z;
  m.box('#2450a8', 0.022, 0.11, 0.045, x + out * 0.0005, y, at(-0.2375));
  for (const [z, w] of [[-0.17, 0.04], [-0.12, 0.034], [-0.04, 0.04], [0.012, 0.036], [0.09, 0.034], [0.138, 0.018], [0.18, 0.036], [0.226, 0.03]]) m.box('#15181a', 0.022, 0.066, w, x + out * 0.0006, y, at(z));
}

/** Мягкая тень под днищем: солнце её не даёт, а без неё машина будто парит. */
export function underShade(): { geometry: THREE.BufferGeometry; material: THREE.Material } {
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 64;
  const c = canvas.getContext('2d')!;
  c.filter = 'blur(7px)';
  c.fillStyle = '#000';
  c.fillRect(14, 12, 100, 40);
  const map = new THREE.CanvasTexture(canvas);
  const material = new THREE.MeshBasicMaterial({ map, color: '#000000', transparent: true, opacity: 0.62, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4 });
  return { geometry: new THREE.PlaneGeometry(5.1, 2.6).rotateX(-Math.PI / 2).translate(0, 0.05, 0), material };
}

/** Колесо со спицами; ось вдоль z, side: с какой стороны машины смотрит диск. */
export function wheelShape(side: number, segments = 18): THREE.BufferGeometry {
  // Шина в разрезе: протектор, скруглённое плечо, боковина и закраина диска. Точки: радиус и сдвиг вдоль оси.
  const tire = [[0.232, -0.1], [0.3, -0.118], [0.326, -0.108], [WHEEL, -0.085], [WHEEL, -0.03], [WHEEL - 0.008, -0.026], [WHEEL - 0.008, -0.018], [WHEEL, -0.014], [WHEEL, 0.014], [WHEEL - 0.008, 0.018], [WHEEL - 0.008, 0.026], [WHEEL, 0.03], [WHEEL, 0.085], [0.326, 0.108], [0.3, 0.118], [0.232, 0.1]];
  // У чужих машин канавок не разглядеть.
  const profile = segments < 20 ? tire.filter((_, i) => i < 4 || i > 11) : tire;
  const lathe = (points: number[][], parts = segments) => new THREE.LatheGeometry(points.map(([r, y]) => new THREE.Vector2(r, y)), parts).rotateX(Math.PI / 2);
  const disc = (r: number, depth: number, parts = segments) => new THREE.CylinderGeometry(r, r, depth, parts).rotateX(Math.PI / 2);
  const z = (out: number) => side * out;
  const m = new Model()
    .add(lathe(profile), '#1a1c1e')
    // Обод: светлая закраина и тёмный колодец, в нём тормозной диск.
    .add(new THREE.TorusGeometry(0.236, 0.011, segments < 20 ? 4 : 6, segments), '#cdd2d6', 0, 0, z(0.104))
    .add(disc(0.234, 0.12), '#15181a', 0, 0, z(0.015))
    .add(disc(0.165, 0.012), '#7d8489', 0, 0, z(0.079))
    .add(disc(0.085, 0.02, 12), '#33383c', 0, 0, z(0.084))
    .add(disc(0.05, 0.034, 12), '#cdd2d6', 0, 0, z(0.098))
    .add(disc(0.026, 0.01, 10), '#23272a', 0, 0, z(0.117));
  for (let i = 0; i < 5; i++) {
    const a = (i / 5) * Math.PI * 2;
    // Двойная спица, к ободу расходится.
    for (const k of [-1, 1]) {
      const b = a + k * 0.13;
      m.box('#bfc5ca', 0.2, 0.028, 0.026, Math.cos(b) * 0.135, Math.sin(b) * 0.135, z(0.098), [0, z(0.06), a + k * 0.2]);
    }
    m.add(disc(0.009, 0.01, 6), '#70777c', Math.cos(a + 0.63) * 0.036, Math.sin(a + 0.63) * 0.036, z(0.117));
  }
  return m.build();
}

/** Все четыре колеса вместе: у чужих машин они не крутятся. */
export function wheelSet(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  for (const x of [-AXLE, AXLE]) for (const s of [-1, 1]) parts.push(wheelShape(s, 14).translate(x, WHEEL, s * (W / 2 - 0.12)));
  return mergeGeometries(parts);
}

let sky: THREE.Texture | null = null;

/** Небо, горизонт и дорога, которые отражаются в кузове и стёклах. Одна картинка на всех. */
function reflection(): THREE.Texture {
  if (sky) return sky;
  const canvas = document.createElement('canvas');
  canvas.width = 1024;
  canvas.height = 512;
  const c = canvas.getContext('2d')!;
  const fill = c.createLinearGradient(0, 0, 0, 512);
  for (const [at, color] of [[0, '#5f9bcb'], [0.3, '#a9cde3'], [0.46, '#e6eff4'], [0.497, '#f4f7f8'], [0.503, '#6f7770'], [0.56, '#565c5f'], [1, '#33383c']] as const) fill.addColorStop(at, color);
  c.fillStyle = fill;
  c.fillRect(0, 0, 1024, 512);
  // Облака и неровная линия деревьев на горизонте.
  c.filter = 'blur(9px)';
  c.fillStyle = 'rgb(255 255 255 / 0.75)';
  for (let i = 0; i < 26; i++) {
    c.beginPath();
    c.ellipse((i * 167) % 1024, 90 + ((i * 53) % 110), 34 + ((i * 31) % 60), 7 + ((i * 17) % 12), 0, 0, 7);
    c.fill();
  }
  c.filter = 'blur(2px)';
  c.fillStyle = 'rgb(82 96 78 / 0.85)';
  for (let i = 0; i < 128; i++) c.fillRect(i * 8 - 1, 256 - 5 - ((i * 37) % 17), 10, 26);
  sky = new THREE.CanvasTexture(canvas);
  sky.colorSpace = THREE.SRGBColorSpace;
  sky.mapping = THREE.EquirectangularReflectionMapping;
  return sky;
}

/** Лак и стекло отражают тем сильнее, чем острее угол взгляда. edge: доля отражения на самом краю. */
function glossy(material: THREE.MeshPhongMaterial, edge: number): THREE.MeshPhongMaterial {
  const mirror = THREE.ShaderChunk.envmap_fragment.replaceAll('specularStrength * reflectivity', 'specularStrength * gloss');
  material.onBeforeCompile = (shader) => {
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <envmap_fragment>',
      `float gloss = mix(reflectivity, ${edge.toFixed(2)}, pow(1.0 - clamp(dot(normal, normalize(vViewPosition)), 0.0, 1.0), 4.0));\n${mirror}`,
    );
  };
  material.customProgramCacheKey = () => `glossy-${edge}`;
  return material;
}

export const paintMaterial = (color = '#ffffff') =>
  glossy(new THREE.MeshPhongMaterial({ color, specular: '#8a8f94', shininess: 120, envMap: reflection(), combine: THREE.MixOperation, reflectivity: 0.06 }), 0.5);
export const glassMaterial = () =>
  glossy(new THREE.MeshPhongMaterial({ color: '#10161a', specular: '#59626a', shininess: 180, envMap: reflection(), combine: THREE.MixOperation, reflectivity: 0.16 }), 0.8);

/** Вытягивает силуэт в ширину и скругляет края. */
function extrude(shape: THREE.Shape, half: number, bevel: number): THREE.BufferGeometry {
  const depth = (half - bevel) * 2;
  const g = new THREE.ExtrudeGeometry(shape, { depth, curveSegments: 8, bevelEnabled: true, bevelThickness: bevel, bevelSize: bevel * 0.6, bevelOffset: -bevel * 0.6, bevelSegments: 3 });
  g.translate(0, 0, -depth / 2);
  g.deleteAttribute('uv');
  g.clearGroups();
  return toCreasedNormals(g, 0.7);
}

/** Плоский выпуклый многоугольник, повёрнутый лицом в сторону out. */
function polygon(points: (readonly [number, number, number])[], out: readonly [number, number, number]): THREE.BufferGeometry {
  const [a, b, c] = points.map((p) => new THREE.Vector3(...p));
  const normal = b.clone().sub(a).cross(c.clone().sub(a)).normalize();
  const order = normal.dot(new THREE.Vector3(...out)) < 0 ? [...points].reverse() : points;
  if (order !== points) normal.negate();
  const at: number[] = [];
  for (let i = 1; i < order.length - 1; i++) at.push(...order[0], ...order[i], ...order[i + 1]);
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(at, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(Array.from({ length: at.length / 3 }, () => normal.toArray()).flat(), 3));
  return g;
}
