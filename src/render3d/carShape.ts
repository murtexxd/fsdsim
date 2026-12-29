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
/** Полуширина кабины внизу и доля, до которой она сужается на высоте 0.45 м. */
const CABIN_HALF = W * 0.445;
const CABIN_TAPER = 0.2;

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
  const nose = deck[0][1];
  const trim = new Model()
    .box('#101214', 3.9, 0.34, W * 0.74, 0, 0.42, 0)
    .box(dark, 0.08, 0.14, W * 0.94, 2.1, 0.36, 0)
    .box(dark, 0.08, 0.14, W * 0.94, -2.1, 0.38, 0)
    .box('#0f1113', 0.05, 0.13, 0.86, 2.1, nose - 0.13, 0)
    .box('#9aa1a6', 0.03, 0.02, 0.8, 2.13, nose - 0.13, 0)
    .box('#f0f1ee', 0.03, 0.11, 0.5, 2.15, 0.42, 0)
    .box('#f0f1ee', 0.03, 0.11, 0.5, -2.14, 0.56, 0);
  for (const s of [-1, 1]) {
    trim.box('#fff8e2', 0.12, 0.11, 0.34, 2.06, nose - 0.1, s * 0.66, [0, s * -0.25, 0.1]);
    trim.box('#c9ced2', 0.05, 0.05, 0.3, 2.12, 0.5, s * 0.66);
    trim.box(dark, wheelbase - ARCH * 2, 0.08, 0.05, 0, FLOOR + 0.05, s * (W / 2 - 0.01));
    for (const x of [0.92, pillar, -0.95]) trim.box('#121417', 0.012, base - 0.5, 0.012, x, (base + 0.42) / 2 + 0.02, s * (W / 2 + 0.001));
    for (const x of [pillar + 0.17, -0.78]) trim.box('#c3c8cb', 0.15, 0.025, 0.025, x, base - 0.12, s * (W / 2 + 0.012));
  }
  const mirrors = new Model();
  for (const s of [-1, 1]) mirrors.add(new THREE.SphereGeometry(0.1, 8, 6).scale(0.7, 0.75, 1.1), dark, foot[0] - 0.22, base + 0.1, s * (W / 2 + 0.07));
  const brake = new Model();
  for (const s of [-1, 1]) brake.box('#ffffff', 0.08, 0.13, 0.36, -2.09, deck.at(-1)![1] - 0.15, s * 0.66, [0, s * 0.2, 0]);

  return { body: extrude(side, W / 2, 0.09), roof, glass: mergeGeometries(glass), trim: trim.build(), mirrors: mirrors.build(), brake: brake.build() };
}

/** Колесо со спицами; ось вдоль z, side: с какой стороны машины смотрит диск. */
export function wheelShape(side: number, segments = 18): THREE.BufferGeometry {
  const face = side * 0.115;
  const m = new Model()
    .add(new THREE.CylinderGeometry(WHEEL, WHEEL, 0.23, segments).rotateX(Math.PI / 2), '#17191b')
    .add(new THREE.CylinderGeometry(WHEEL * 0.7, WHEEL * 0.7, 0.02, segments).rotateX(Math.PI / 2), '#2b2f33', 0, 0, face)
    .add(new THREE.CylinderGeometry(0.055, 0.055, 0.05, 8).rotateX(Math.PI / 2), '#cfd4d8', 0, 0, face);
  for (let i = 0; i < 5; i++) {
    const a = (i / 5) * Math.PI * 2;
    m.box('#b9bfc4', WHEEL * 0.66, 0.06, 0.03, Math.cos(a) * WHEEL * 0.35, Math.sin(a) * WHEEL * 0.35, face + side * 0.008, [0, 0, a]);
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
  canvas.width = 256;
  canvas.height = 128;
  const c = canvas.getContext('2d')!;
  const fill = c.createLinearGradient(0, 0, 0, 128);
  for (const [at, color] of [[0, '#6ea6d2'], [0.36, '#cfe0ea'], [0.49, '#eef3f5'], [0.51, '#6c7470'], [0.62, '#4b5156'], [1, '#33383c']] as const) fill.addColorStop(at, color);
  c.fillStyle = fill;
  c.fillRect(0, 0, 256, 128);
  c.fillStyle = 'rgb(116 118 116 / 0.75)';
  for (let i = 0; i < 16; i++) c.fillRect(i * 16, 64 - 6 - ((i * 7) % 11), 11, 18);
  sky = new THREE.CanvasTexture(canvas);
  sky.colorSpace = THREE.SRGBColorSpace;
  sky.mapping = THREE.EquirectangularReflectionMapping;
  return sky;
}

export const paintMaterial = (color = '#ffffff') =>
  new THREE.MeshPhongMaterial({ color, specular: '#5c6064', shininess: 60, envMap: reflection(), combine: THREE.MixOperation, reflectivity: 0.08 });
export const glassMaterial = () =>
  new THREE.MeshPhongMaterial({ color: '#141a1f', specular: '#2c3338', shininess: 90, envMap: reflection(), combine: THREE.MixOperation, reflectivity: 0.38 });

/** Вытягивает силуэт в ширину и скругляет края. */
function extrude(shape: THREE.Shape, half: number, bevel: number): THREE.BufferGeometry {
  const depth = (half - bevel) * 2;
  const g = new THREE.ExtrudeGeometry(shape, { depth, curveSegments: 6, bevelEnabled: true, bevelThickness: bevel, bevelSize: bevel * 0.6, bevelOffset: -bevel * 0.6, bevelSegments: 2 });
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
