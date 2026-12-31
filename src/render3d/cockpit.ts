import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import { clamp } from '../core/math.ts';
import type { CarId } from '../render/cars.ts';
import { Model } from './model.ts';

/** Слой салона: его видит только камера водителя, датчики машины и внешняя камера нет. */
export const COCKPIT_LAYER = 2;
/** Глаза водителя относительно середины машины, м: вперёд, вверх, вправо. */
export const DRIVER_EYE = new THREE.Vector3(-0.35, 1.36, -0.34);

const SCREEN_WIDTH = 0.56;
const SCREEN_HEIGHT = 0.35;
/** Во сколько раз руль в салоне крутится сильнее колёс. */
const WHEEL_RATIO = 5;

const DARK = '#24282c';
const BLACK = '#121416';

/** Чем отличаются салоны: отделка, приборы и руль. */
interface Trim {
  soft: string;
  /** Вставка во всю панель, кресла и подлокотники. */
  strip: string;
  seat: string;
  metal: string;
  stitch: string;
  roof: string;
  /** Подсветка панели. */
  light: string;
  /** Верх шкалы спидометра, км/ч. */
  top: number;
  /** Приборы: свои под козырьком, полоса слева на большом экране или один изогнутый экран с ним. */
  dials: 'hood' | 'tablet' | 'curved';
}

const TRIMS: Record<CarId, Trim> = {
  classic: { soft: '#343a3f', strip: '#5a4032', seat: '#5a4032', metal: '#a9b0b5', stitch: '#c8623c', roof: '#8d8f8c', light: '#3f8cff', top: 120, dials: 'hood' },
  tesla: { soft: '#25282b', strip: '#3a3d40', seat: '#1f2224', metal: '#8f969b', stitch: '#4a4f53', roof: '#2b2d2f', light: '#f4f0e6', top: 262, dials: 'tablet' },
  bmw: { soft: '#212427', strip: '#17191b', seat: '#23262a', metal: '#7f868b', stitch: '#4c86d6', roof: '#26282a', light: '#2f7fd1', top: 290, dials: 'curved' },
};
const M_COLORS = ['#5bb3e6', '#1c3f94', '#d2232a'];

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
  private readonly trim: Trim;

  /** rear: живой кадр задней камеры, он же картинка в зеркалах, поэтому зеркала ничего не рисуют заново. */
  constructor(picture: HTMLCanvasElement, rear: THREE.Texture, model: CarId) {
    const { root, wheel } = this;
    const trim = (this.trim = TRIMS[model]);
    const { dials } = trim;
    const matte = new THREE.MeshLambertMaterial({ vertexColors: true });
    root.add(new THREE.Mesh(interior(trim), matte), new THREE.Mesh(glow(trim), new THREE.MeshBasicMaterial({ vertexColors: true, fog: false })));

    // Руль: плоскость обода повёрнута к водителю.
    const column = new THREE.Group();
    column.position.set(0.32, 1.09, DRIVER_EYE.z);
    column.rotation.set(0, -Math.PI / 2, 0);
    wheel.add(new THREE.Mesh(steeringWheel(trim, model), matte));
    // У Tesla руль меньше и ниже, чтобы не закрывать экран.
    if (dials === 'tablet') {
      wheel.scale.setScalar(0.9);
      column.position.y -= 0.035;
    }
    const tilt = new THREE.Group();
    tilt.rotation.x = -0.35;
    tilt.add(wheel);
    column.add(tilt);
    root.add(column);

    // У Tesla вместо приборов узкая полоса на большом экране.
    this.gauge.width = dials === 'tablet' ? 150 : 384;
    this.gauge.height = dials === 'hood' ? 144 : dials === 'tablet' ? 350 : 190;
    const size = { hood: [0.27, 0.101], tablet: [0.15, SCREEN_HEIGHT], curved: [0.36, 0.178] }[dials];
    this.gaugeTexture.colorSpace = THREE.SRGBColorSpace;
    this.gaugeTexture.generateMipmaps = false;
    this.gaugeTexture.minFilter = THREE.LinearFilter;
    const cluster = new THREE.Mesh(new THREE.PlaneGeometry(size[0], size[1]), new THREE.MeshBasicMaterial({ map: this.gaugeTexture, fog: false }));

    this.texture = new THREE.CanvasTexture(picture);
    this.texture.colorSpace = THREE.SRGBColorSpace;
    this.texture.generateMipmaps = false;
    this.texture.minFilter = THREE.LinearFilter;
    const tablet = new THREE.Group();
    tablet.position.set(0.5, 1.1, dials === 'tablet' ? 0.19 : 0.1);
    this.screen = new THREE.Mesh(new THREE.PlaneGeometry(SCREEN_WIDTH, SCREEN_HEIGHT), new THREE.MeshBasicMaterial({ map: this.texture, fog: false }));
    this.screen.position.z = 0.013;
    const extra = dials === 'tablet' ? size[0] : 0;
    const frame = new Model()
      .add(rounded(SCREEN_WIDTH + extra + 0.03, SCREEN_HEIGHT + 0.03, 0.02, 0.009), '#0b0d0f', -extra / 2)
      .add(rounded(SCREEN_WIDTH + extra + 0.036, SCREEN_HEIGHT + 0.036, 0.012, 0.006), trim.metal, -extra / 2, 0, -0.006);
    tablet.add(new THREE.Mesh(frame.build(), matte), this.screen);
    if (dials === 'tablet') {
      cluster.position.set(-(SCREEN_WIDTH + extra) / 2, 0, 0.013);
      tablet.add(cluster);
    } else {
      cluster.position.set(dials === 'curved' ? 0.53 : 0.515, dials === 'curved' ? 1.09 : 1.085, DRIVER_EYE.z);
      cluster.lookAt(DRIVER_EYE);
      root.add(cluster);
    }
    tablet.lookAt(DRIVER_EYE); // пока без родителя, поэтому координаты салона
    root.add(tablet);
    if (dials === 'curved') {
      // Рамка приборов продолжает рамку экрана, вместе они один изогнутый дисплей.
      const bezel = new THREE.Mesh(new Model().add(rounded(size[0] + 0.03, size[1] + 0.03, 0.02, 0.009), '#0b0d0f', 0, 0, -0.012).build(), matte);
      bezel.position.copy(cluster.position);
      bezel.quaternion.copy(cluster.quaternion);
      root.add(bezel);
    }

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

  /** Освобождает память видеокарты: салон меняется вместе с машиной. */
  dispose(): void {
    this.root.removeFromParent();
    this.root.traverse((o) => {
      if (!(o instanceof THREE.Mesh)) return;
      o.geometry.dispose();
      (o.material as THREE.Material).dispose();
    });
    this.texture.dispose();
    this.gaugeTexture.dispose();
  }

  private drawGauge(kmh: number): void {
    const ctx = this.gauge.getContext('2d')!;
    const { width, height } = this.gauge;
    ctx.fillStyle = '#0a0d10';
    ctx.fillRect(0, 0, width, height);
    ctx.textAlign = 'center';
    const gear = kmh < 0 ? 'R' : 'D';
    const part = clamp(Math.abs(kmh) / this.trim.top, 0.001, 1);
    const text = (value: string, x: number, y: number, font: string, color: string) => {
      ctx.font = `${font} system-ui, sans-serif`;
      ctx.fillStyle = color;
      ctx.fillText(value, x, y);
    };
    if (this.trim.dials === 'tablet') {
      ['P', 'R', 'N', 'D'].forEach((g, i) => text(g, 33 + i * 28, 134, '700 21px', g === gear ? '#f2f5f7' : '#4b555c'));
      text(String(Math.abs(kmh)), 75, 66, '600 62px', '#f2f5f7');
      text('км/ч', 75, 92, '500 18px', '#8b979f');
      ctx.fillStyle = '#252c32';
      ctx.fillRect(20, 182, 110, 7);
      ctx.fillStyle = '#e8ecef';
      ctx.fillRect(20, 182, 110 * part, 7);
      text('Performance', 75, 316, '600 17px', '#c2131f');
      return;
    }
    if (this.trim.dials === 'curved') {
      // Шкала углом, как в режиме M: деления слева направо, пройденные горят.
      const n = 29;
      for (let i = 0; i <= n; i++) {
        const t = i / n;
        const x = 26 + 332 * t;
        const y = 48 - 26 * Math.sin(t * Math.PI);
        ctx.fillStyle = t <= part ? (t > 0.8 ? '#e3262e' : t > 0.5 ? '#e6ecf0' : '#5bb3e6') : '#2a3238';
        ctx.fillRect(x - 4, y, 8, i % 5 ? 16 : 26);
      }
      text(String(Math.abs(kmh)), 192, 132, '700 70px', '#f2f5f7');
      text('км/ч', 192, 160, '500 18px', '#8b979f');
      text(gear, 60, 132, '700 42px', kmh < 0 ? '#ffb24a' : '#f2f5f7');
      M_COLORS.forEach((color, i) => {
        ctx.fillStyle = color;
        ctx.fillRect(296 + i * 9, 106, 7, 26);
      });
      text('M4', 344, 130, '700 26px', '#f2f5f7');
      return;
    }
    const from = Math.PI * 0.8;
    const span = Math.PI * 1.4;
    const arc = (share: number, color: string) => {
      ctx.strokeStyle = color;
      ctx.lineWidth = 9;
      ctx.beginPath();
      ctx.arc(192, 80, 62, from, from + span * share);
      ctx.stroke();
    };
    arc(1, '#252c32');
    arc(part, part > 0.8 ? '#ff6a4a' : '#4d9bff');
    text(String(Math.abs(kmh)), 192, 95, '700 52px', '#f2f5f7');
    text('км/ч', 192, 119, '500 17px', '#8b979f');
    text(gear, 62, 90, '700 34px', kmh < 0 ? '#ffb24a' : '#6fd08c');
  }
}

/** Всё неподвижное в салоне одной формой. */
function interior({ soft: SOFT, strip, seat, metal: CHROME, stitch: STITCH, roof: HEADLINER, dials }: Trim): THREE.BufferGeometry {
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
  m.box(strip, 0.02, 0.055, 1.66, 0.5, 0.93, 0);
  m.box(CHROME, 0.022, 0.006, 1.66, 0.497, 0.9, 0);
  m.box(STITCH, 0.006, 0.004, 1.66, 0.535, 1.002, 0);

  // Козырёк приборов и воздуховоды.
  if (dials === 'hood') {
    m.add(rounded(0.16, 0.022, 0.34, 0.01), DARK, 0.575, 1.147, DRIVER_EYE.z, [0, 0, 0.12]);
    m.add(rounded(0.05, 0.12, 0.33, 0.015), BLACK, 0.555, 1.075, DRIVER_EYE.z, [0, 0, -0.3]);
  }
  // У Tesla дефлекторов не видно: одна щель во всю панель.
  if (dials === 'tablet') m.box(BLACK, 0.03, 0.014, 1.6, 0.492, 0.975, 0);
  else for (const z of [-0.72, 0.52, 0.74]) {
    m.add(rounded(0.03, 0.07, 0.17, 0.012), BLACK, 0.492, 0.955, z);
    for (let k = -1; k <= 1; k++) m.box(CHROME, 0.034, 0.004, 0.15, 0.488, 0.955 + k * 0.018, z);
  }

  // Пол закрывает кузов, который иначе виден изнутри.
  m.box(DARK, 2.6, 0.04, 1.8, -0.72, 0.9, 0);
  // Тоннель между сиденьями: селектор, подстаканники, подлокотник.
  m.add(rounded(0.95, 0.09, 0.22, 0.025), SOFT, 0.03, 0.945, 0.02);
  m.add(rounded(0.36, 0.05, 0.2, 0.02), seat, -0.28, 1.005, 0.02);
  m.box(BLACK, 0.34, 0.006, 0.17, 0.22, 0.992, 0.02);
  // У Tesla передачи переключают на экране, рычага нет.
  if (dials === 'curved') m.add(rounded(0.075, 0.045, 0.04, 0.012), '#2c3033', 0.14, 1.01, 0.02, [0, 0, 0.25]).box('#d2232a', 0.018, 0.004, 0.014, 0.125, 1.035, 0.02, [0, 0, 0.25]);
  if (dials === 'hood') {
    m.add(new THREE.CylinderGeometry(0.012, 0.016, 0.07, 8), CHROME, 0.14, 1.02, 0.02);
    m.add(new THREE.SphereGeometry(0.026, 12, 8), BLACK, 0.14, 1.06, 0.02);
  }
  for (const z of [-0.025, 0.065]) m.add(new THREE.TorusGeometry(0.032, 0.005, 6, 18), CHROME, 0.3, 0.997, z, [Math.PI / 2, 0, 0]);

  // Соседнее сиденье.
  m.add(rounded(0.52, 0.12, 0.5, 0.05), seat, -0.08, 0.97, 0.47);
  m.add(rounded(0.14, 0.66, 0.48, 0.05), seat, -0.42, 1.24, 0.47, [0, 0, 0.18]);
  m.add(rounded(0.1, 0.17, 0.26, 0.04), seat, -0.53, 1.63, 0.47, [0, 0, 0.12]);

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
    m.add(rounded(1.1, 0.035, 0.1, 0.015), seat, 0, 1.015, side * 0.8);
    m.box(STITCH, 1.05, 0.003, 0.004, 0, 1.034, side * 0.765);
    m.box(CHROME, 0.13, 0.014, 0.012, 0.32, 1.045, side * 0.81);
    m.box(BLACK, 0.16, 0.012, 0.05, 0.1, 1.036, side * 0.805);
    // Ножка бокового зеркала.
    m.box(BLACK, 0.05, 0.03, 0.2, 0.66, 1.03, side * 0.95);
  }
  return m.build();
}

/** Светится само: подсветка панели и кнопки. */
function glow({ light, dials }: Trim): THREE.BufferGeometry {
  const m = new Model().box(light, 0.006, 0.005, 1.6, 0.497, 0.967, 0);
  if (dials !== 'tablet') for (let i = 0; i < 5; i++) m.box(i === 2 ? '#ff5a45' : '#c9d3da', 0.004, 0.008, 0.022, 0.488, 0.918, 0.0 + i * 0.045);
  return m.build();
}

function steeringWheel({ soft: SOFT, seat, metal: CHROME, stitch: STITCH }: Trim, model: CarId): THREE.BufferGeometry {
  const m = new Model().add(new THREE.TorusGeometry(0.17, 0.0165, 12, 48), DARK);
  // Кожа по бокам, где лежат руки, и метка сверху.
  const grip = (from: number, length: number, color: string, r: number) => m.add(new THREE.TorusGeometry(0.17, r, 10, 14, length), color, 0, 0, 0, [0, 0, from]);
  grip(-0.45, 0.9, seat, 0.0178);
  grip(Math.PI - 0.45, 0.9, seat, 0.0178);
  if (model !== 'tesla') grip(Math.PI / 2 - 0.06, 0.12, model === 'bmw' ? '#d2232a' : STITCH, 0.018);
  if (model === 'tesla') {
    // Гладкая ступица, две спицы с колёсиками и метка T.
    m.add(rounded(0.13, 0.075, 0.035, 0.016), SOFT, 0, 0, 0.004);
    m.box(CHROME, 0.026, 0.005, 0.004, 0, 0.012, 0.022).box(CHROME, 0.005, 0.022, 0.004, 0, 0, 0.022);
    for (const side of [-1, 1]) {
      m.add(rounded(0.11, 0.034, 0.016, 0.007), SOFT, side * 0.11, 0, 0);
      m.add(new THREE.CylinderGeometry(0.011, 0.011, 0.012, 16), CHROME, side * 0.09, 0, 0.008, [0, 0, Math.PI / 2]);
    }
    m.add(rounded(0.05, 0.1, 0.014, 0.006), SOFT, 0, -0.105, 0);
    return m.build();
  }
  m.add(rounded(0.115, 0.085, 0.035, 0.016), SOFT, 0, -0.005, 0.004);
  if (model === 'bmw') {
    // Круглый значок, красные кнопки M1 и M2, подрулевые лепестки и полоски M на нижней спице.
    const disc = (r: number, depth: number, from = 0, length = Math.PI * 2) => new THREE.CylinderGeometry(r, r, depth, 24, 1, false, from, length).rotateX(Math.PI / 2);
    m.add(disc(0.019, 0.004), CHROME, 0, 0, 0.022).add(disc(0.0175, 0.005), BLACK, 0, 0, 0.022);
    for (let i = 0; i < 4; i++) m.add(disc(0.011, 0.006, (i * Math.PI) / 2, Math.PI / 2), i % 2 ? '#2f7fd1' : '#f2f4f5', 0, 0, 0.022);
    for (const side of [-1, 1]) {
      m.add(rounded(0.022, 0.014, 0.012, 0.004), '#d2232a', side * 0.066, 0.034, 0.01, [0, 0, side * -0.5]);
      m.add(rounded(0.03, 0.06, 0.006, 0.003), '#3a3f43', side * 0.135, 0.012, -0.022, [0, 0, side * 0.3]);
    }
    M_COLORS.forEach((color, i) => m.box(color, 0.004, 0.03, 0.004, (i - 1) * 0.006, -0.12, 0.008));
  } else m.add(new THREE.TorusGeometry(0.018, 0.003, 6, 20), CHROME, 0, 0, 0.023);
  for (const side of [-1, 1]) {
    m.add(rounded(0.12, 0.03, 0.016, 0.007), SOFT, side * 0.105, 0.002, 0);
    m.box(CHROME, 0.1, 0.004, 0.018, side * 0.105, -0.014, 0);
    for (const x of [0.075, 0.095]) m.box('#c9d3da', 0.01, 0.01, 0.004, side * x, 0.004, 0.009);
  }
  m.add(rounded(0.03, 0.13, 0.016, 0.007), SOFT, 0, -0.1, 0);
  return m.build();
}
