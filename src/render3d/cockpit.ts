import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import { clamp } from '../core/math.ts';
import { Model } from './model.ts';

/** Слой салона: его видит только камера водителя, датчики машины и внешняя камера нет. */
export const COCKPIT_LAYER = 2;
/** Глаза водителя относительно середины машины, м: вперёд, вверх, вправо. */
export const DRIVER_EYE = new THREE.Vector3(-0.35, 1.36, -0.34);

const SCREEN_WIDTH = 0.56;
const SCREEN_HEIGHT = 0.35;
/** Во сколько раз руль в салоне крутится сильнее колёс. */
const WHEEL_RATIO = 5;
/** Верх шкалы спидометра, км/ч. */
const TOP_SPEED = 120;

const DARK = '#24282c';
const SOFT = '#343a3f';
const BLACK = '#121416';
const LEATHER = '#5a4032';
const CHROME = '#a9b0b5';
const STITCH = '#c8623c';
const HEADLINER = '#8d8f8c';

const rounded = (w: number, h: number, d: number, r = 0.02) => new RoundedBoxGeometry(w, h, d, 2, r);

/** Салон машины: панель, руль, приборы, зеркала и экран, на который выводится готовая картинка. Ось +x это вперёд. */
export class Cockpit {
  readonly root = new THREE.Group();
  readonly screen: THREE.Mesh;
  private readonly wheel = new THREE.Group();
  private readonly texture: THREE.CanvasTexture;
  private readonly gauge = document.createElement('canvas');
  private readonly gaugeTexture = new THREE.CanvasTexture(this.gauge);
  private shownSpeed = -1;

  /** rear: живой кадр задней камеры, он же картинка в зеркалах, поэтому зеркала ничего не рисуют заново. */
  constructor(picture: HTMLCanvasElement, rear: THREE.Texture) {
    const { root, wheel } = this;
    const matte = new THREE.MeshLambertMaterial({ vertexColors: true });
    root.add(new THREE.Mesh(interior(), matte), new THREE.Mesh(glow(), new THREE.MeshBasicMaterial({ vertexColors: true, fog: false })));

    // Руль: плоскость обода повёрнута к водителю.
    const column = new THREE.Group();
    column.position.set(0.32, 1.09, DRIVER_EYE.z);
    column.rotation.set(0, -Math.PI / 2, 0);
    wheel.add(new THREE.Mesh(steeringWheel(), matte));
    const tilt = new THREE.Group();
    tilt.rotation.x = -0.35;
    tilt.add(wheel);
    column.add(tilt);
    root.add(column);

    this.gauge.width = 384;
    this.gauge.height = 144;
    this.gaugeTexture.colorSpace = THREE.SRGBColorSpace;
    this.gaugeTexture.generateMipmaps = false;
    this.gaugeTexture.minFilter = THREE.LinearFilter;
    const cluster = new THREE.Mesh(new THREE.PlaneGeometry(0.27, 0.101), new THREE.MeshBasicMaterial({ map: this.gaugeTexture, fog: false }));
    cluster.position.set(0.515, 1.085, DRIVER_EYE.z);
    cluster.lookAt(DRIVER_EYE);
    root.add(cluster);

    this.texture = new THREE.CanvasTexture(picture);
    this.texture.colorSpace = THREE.SRGBColorSpace;
    this.texture.generateMipmaps = false;
    this.texture.minFilter = THREE.LinearFilter;
    const tablet = new THREE.Group();
    tablet.position.set(0.5, 1.1, 0.1);
    this.screen = new THREE.Mesh(new THREE.PlaneGeometry(SCREEN_WIDTH, SCREEN_HEIGHT), new THREE.MeshBasicMaterial({ map: this.texture, fog: false }));
    this.screen.position.z = 0.013;
    const frame = new Model()
      .add(rounded(SCREEN_WIDTH + 0.03, SCREEN_HEIGHT + 0.03, 0.02, 0.009), '#0b0d0f')
      .add(rounded(SCREEN_WIDTH + 0.036, SCREEN_HEIGHT + 0.036, 0.012, 0.006), CHROME, 0, 0, -0.006);
    tablet.add(new THREE.Mesh(frame.build(), matte), this.screen);
    tablet.lookAt(DRIVER_EYE); // пока без родителя, поэтому координаты салона
    root.add(tablet);

    const glass = new THREE.MeshBasicMaterial({ map: rear, fog: false });
    const mirror = (x: number, y: number, z: number, w: number, h: number, from: number, to: number) => {
      const group = new THREE.Group();
      group.position.set(x, y, z);
      const plane = new THREE.PlaneGeometry(w - 0.014, h - 0.014);
      // Камера смотрит назад, поэтому в зеркале право и лево меняются местами.
      const uv = plane.getAttribute('uv');
      for (let i = 0; i < uv.count; i++) uv.setXY(i, to + (from - to) * uv.getX(i), 0.35 + 0.5 * uv.getY(i));
      const face = new THREE.Mesh(plane, glass);
      face.position.z = 0.016;
      group.add(new THREE.Mesh(new Model().add(rounded(w, h, 0.03, 0.012), BLACK).build(), matte), face);
      group.lookAt(DRIVER_EYE);
      root.add(group);
    };
    mirror(0.36, 1.635, 0, 0.27, 0.08, 0.1, 0.9);
    mirror(0.62, 1.1, -1.04, 0.24, 0.16, 0.6, 0.96);
    mirror(0.62, 1.1, 1.04, 0.24, 0.16, 0.04, 0.4);

    root.traverse((o) => o.layers.set(COCKPIT_LAYER));
  }

  /** Картинка на экране изменилась: её нужно заново отправить видеокарте. */
  refreshScreen(): void {
    this.texture.needsUpdate = true;
  }

  /** steer: угол колёс, рад; speed: м/с. */
  update(steer: number, speed: number): void {
    this.wheel.rotation.z = -steer * WHEEL_RATIO;
    const kmh = Math.round(speed * 3.6);
    if (kmh === this.shownSpeed) return; // приборы перерисовываются, только когда цифра меняется
    this.shownSpeed = kmh;
    this.drawGauge(kmh);
    this.gaugeTexture.needsUpdate = true;
  }

  private drawGauge(kmh: number): void {
    const ctx = this.gauge.getContext('2d')!;
    ctx.fillStyle = '#0a0d10';
    ctx.fillRect(0, 0, 384, 144);
    const from = Math.PI * 0.8;
    const span = Math.PI * 1.4;
    const arc = (part: number, color: string) => {
      ctx.strokeStyle = color;
      ctx.lineWidth = 9;
      ctx.beginPath();
      ctx.arc(192, 80, 62, from, from + span * part);
      ctx.stroke();
    };
    arc(1, '#252c32');
    const part = clamp(Math.abs(kmh) / TOP_SPEED, 0.001, 1);
    arc(part, part > 0.8 ? '#ff6a4a' : '#4d9bff');
    ctx.fillStyle = '#f2f5f7';
    ctx.textAlign = 'center';
    ctx.font = '700 52px system-ui, sans-serif';
    ctx.fillText(String(Math.abs(kmh)), 192, 95);
    ctx.fillStyle = '#8b979f';
    ctx.font = '500 17px system-ui, sans-serif';
    ctx.fillText('км/ч', 192, 119);
    ctx.font = '700 34px system-ui, sans-serif';
    ctx.fillStyle = kmh < 0 ? '#ffb24a' : '#6fd08c';
    ctx.fillText(kmh < 0 ? 'R' : 'D', 62, 90);
  }
}

/** Всё неподвижное в салоне одной формой. */
function interior(): THREE.BufferGeometry {
  const m = new Model();
  // Панель: профиль сбоку вытянут на всю ширину.
  const profile = new THREE.Shape();
  profile.moveTo(1.04, 0.7);
  profile.lineTo(0.54, 0.7);
  profile.lineTo(0.5, 0.9);
  profile.quadraticCurveTo(0.49, 0.985, 0.57, 1.005);
  profile.quadraticCurveTo(0.76, 1.04, 1.04, 0.985);
  profile.closePath();
  m.add(new THREE.ExtrudeGeometry(profile, { depth: 1.72, bevelEnabled: false, curveSegments: 10 }), SOFT, 0, 0, -0.86);
  m.box(LEATHER, 0.02, 0.055, 1.66, 0.5, 0.93, 0);
  m.box(CHROME, 0.022, 0.006, 1.66, 0.497, 0.9, 0);
  m.box(STITCH, 0.006, 0.004, 1.66, 0.535, 1.002, 0);

  // Козырёк приборов и воздуховоды.
  m.add(rounded(0.16, 0.022, 0.34, 0.01), DARK, 0.575, 1.147, DRIVER_EYE.z, [0, 0, 0.12]);
  m.add(rounded(0.05, 0.12, 0.33, 0.015), BLACK, 0.555, 1.075, DRIVER_EYE.z, [0, 0, -0.3]);
  for (const z of [-0.72, 0.52, 0.74]) {
    m.add(rounded(0.03, 0.07, 0.17, 0.012), BLACK, 0.492, 0.955, z);
    for (let k = -1; k <= 1; k++) m.box(CHROME, 0.034, 0.004, 0.15, 0.488, 0.955 + k * 0.018, z);
  }

  // Пол закрывает кузов, который иначе виден изнутри.
  m.box(DARK, 2.6, 0.04, 1.8, -0.72, 0.9, 0);
  // Тоннель между сиденьями: селектор, подстаканники, подлокотник.
  m.add(rounded(0.95, 0.09, 0.22, 0.025), SOFT, 0.03, 0.945, 0.02);
  m.add(rounded(0.36, 0.05, 0.2, 0.02), LEATHER, -0.28, 1.005, 0.02);
  m.box(BLACK, 0.34, 0.006, 0.17, 0.22, 0.992, 0.02);
  m.add(new THREE.CylinderGeometry(0.012, 0.016, 0.07, 8), CHROME, 0.14, 1.02, 0.02);
  m.add(new THREE.SphereGeometry(0.026, 12, 8), BLACK, 0.14, 1.06, 0.02);
  for (const z of [-0.025, 0.065]) m.add(new THREE.TorusGeometry(0.032, 0.005, 6, 18), CHROME, 0.3, 0.997, z, [Math.PI / 2, 0, 0]);

  // Соседнее сиденье.
  m.add(rounded(0.52, 0.12, 0.5, 0.05), LEATHER, -0.08, 0.97, 0.47);
  m.add(rounded(0.14, 0.66, 0.48, 0.05), LEATHER, -0.42, 1.24, 0.47, [0, 0, 0.18]);
  m.add(rounded(0.1, 0.17, 0.26, 0.04), LEATHER, -0.53, 1.63, 0.47, [0, 0, 0.12]);

  // Потолок, рамка лобового стекла, солнцезащитные козырьки, ножка зеркала.
  m.box(HEADLINER, 1.7, 0.02, 1.62, -0.45, 1.79, 0);
  m.add(rounded(0.1, 0.05, 1.6, 0.02), DARK, 0.41, 1.765, 0);
  for (const z of [-0.4, 0.4]) m.add(rounded(0.17, 0.018, 0.5, 0.008), '#777a78', 0.3, 1.765, z, [0, 0, -0.12]);
  m.box(BLACK, 0.015, 0.1, 0.02, 0.38, 1.71, 0);
  // Дворники лежат у нижнего края стекла.
  m.box(BLACK, 0.02, 0.012, 0.62, 1.01, 1.005, -0.42, [0, 0.06, 0]);
  m.box(BLACK, 0.02, 0.012, 0.62, 1.01, 1.005, 0.3, [0, 0.06, 0]);

  for (const side of [-1, 1]) {
    const from = new THREE.Vector3(1, 0.98, side * 0.84);
    const to = new THREE.Vector3(0.42, 1.76, side * 0.77);
    const tilt = new THREE.Euler().setFromQuaternion(new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), to.clone().sub(from).normalize()));
    m.add(rounded(0.055, from.distanceTo(to) + 0.03, 0.05, 0.018), DARK, 0.71, 1.37, side * 0.805, [tilt.x, tilt.y, tilt.z]);
    m.add(rounded(1.75, 0.05, 0.06, 0.02), DARK, -0.45, 1.765, side * 0.78);
    m.box(DARK, 0.09, 0.82, 0.05, -0.72, 1.38, side * 0.82);
    // Дверь: верх, обивка, подлокотник, ручка, динамик.
    m.add(rounded(2, 0.1, 0.09, 0.025), SOFT, 0, 0.98, side * 0.86);
    m.add(rounded(1.1, 0.035, 0.1, 0.015), LEATHER, 0, 1.015, side * 0.8);
    m.box(STITCH, 1.05, 0.003, 0.004, 0, 1.034, side * 0.765);
    m.box(CHROME, 0.13, 0.014, 0.012, 0.32, 1.045, side * 0.81);
    m.box(BLACK, 0.16, 0.012, 0.05, 0.1, 1.036, side * 0.805);
    // Ножка бокового зеркала.
    m.box(BLACK, 0.05, 0.03, 0.2, 0.66, 1.03, side * 0.95);
  }
  return m.build();
}

/** Светится само: подсветка панели и кнопки. */
function glow(): THREE.BufferGeometry {
  const m = new Model().box('#3f8cff', 0.006, 0.005, 1.6, 0.497, 0.967, 0);
  for (let i = 0; i < 5; i++) m.box(i === 2 ? '#ff5a45' : '#c9d3da', 0.004, 0.008, 0.022, 0.488, 0.918, 0.0 + i * 0.045);
  return m.build();
}

function steeringWheel(): THREE.BufferGeometry {
  const m = new Model().add(new THREE.TorusGeometry(0.17, 0.0165, 12, 48), DARK);
  // Кожа по бокам, где лежат руки, и метка сверху.
  const grip = (from: number, length: number, color: string, r: number) => m.add(new THREE.TorusGeometry(0.17, r, 10, 14, length), color, 0, 0, 0, [0, 0, from]);
  grip(-0.45, 0.9, LEATHER, 0.0178);
  grip(Math.PI - 0.45, 0.9, LEATHER, 0.0178);
  grip(Math.PI / 2 - 0.06, 0.12, STITCH, 0.018);
  m.add(rounded(0.115, 0.085, 0.035, 0.016), SOFT, 0, -0.005, 0.004);
  m.add(new THREE.TorusGeometry(0.018, 0.003, 6, 20), CHROME, 0, 0, 0.023);
  for (const side of [-1, 1]) {
    m.add(rounded(0.12, 0.03, 0.016, 0.007), SOFT, side * 0.105, 0.002, 0);
    m.box(CHROME, 0.1, 0.004, 0.018, side * 0.105, -0.014, 0);
    for (const x of [0.075, 0.095]) m.box('#c9d3da', 0.01, 0.01, 0.004, side * x, 0.004, 0.009);
  }
  m.add(rounded(0.03, 0.13, 0.016, 0.007), SOFT, 0, -0.1, 0);
  return m.build();
}
