import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { DEFAULT_VEHICLE } from '../core/vehicle.ts';
import { CARS } from '../render/cars.ts';
import { plate, WHEEL, type CarShape } from './carShape.ts';
import { Model } from './model.ts';
import { curve, Skin, type Curve, type SkinSpec } from './skin.ts';

const AXLE = DEFAULT_VEHICLE.wheelbase / 2;
const ARCH = 0.395;
const BLACK = '#0b0d0e';
const CARBON = '#17191c';
const GAP = '#1b1d20';
const CHROME = '#c3c8cb';

/** Колесо: диск и суппорт, который не крутится. */
export interface SportWheel {
  /** От середины машины до середины колеса, м. */
  track: number;
  spokes: number;
  /** Насколько расходятся две половины спицы, рад. 0: спица одна. */
  split: number;
  width: number;
  /** Наклон спиц, как у турбины, рад. */
  twist: number;
  color: string;
  edge: string;
  caliper: string;
}

export interface SportShape extends CarShape {
  wheel: SportWheel;
}

const flat = (v: number): Curve => () => v;
const line = (x0: number, a: number, x1: number, b: number): Curve => (x) => a + ((b - a) * (x - x0)) / (x1 - x0);
const bell = (x: number, middle: number, wide: number) => Math.exp(-(((x - middle) / wide) ** 2));
const ramp = (x: number, from: number, to: number) => {
  const t = Math.min(Math.max((x - from) / (to - from), 0), 1);
  return t * t * (3 - 2 * t);
};

/** Общие части обеих машин: оболочка кузова, кабина, колёсные ниши, пороги, щели. */
class Builder {
  readonly body: Skin;
  readonly cabin: Skin;
  readonly trim = new Model();
  readonly mirrors = new Model();
  readonly brake = new Model();
  readonly glass: THREE.BufferGeometry[] = [];

  constructor(body: Omit<SkinSpec, 'arches'>, cabin: SkinSpec) {
    this.body = new Skin({ ...body, arches: { at: [-AXLE, AXLE], y: WHEEL, radius: ARCH } });
    this.cabin = new Skin(cabin);
    const { trim } = this;
    trim.box('#101214', body.front - body.rear - 0.5, 0.3, 1.3, (body.front + body.rear) / 2, 0.4, 0);
    for (const x of [-AXLE, AXLE]) {
      trim.box('#0c0e0f', ARCH * 2 + 0.06, 0.3, 1.24, x, 0.52, 0);
      for (const s of [-1, 1]) {
        // Подкрылок: изнанка ниши.
        const liner = new THREE.CylinderGeometry(ARCH + 0.002, ARCH + 0.002, 0.27, 20, 1, true, Math.PI / 2 - 0.1, Math.PI + 0.2).rotateX(Math.PI / 2);
        const index = [...liner.index!.array];
        for (let i = 0; i < index.length; i += 3) [index[i], index[i + 1]] = [index[i + 1], index[i]];
        liner.setIndex(index);
        trim.add(liner, '#0c0e0f', x, WHEEL, s * (body.half(x) - 0.155));
      }
    }
  }

  /** Поперечная щель между деталями на боку. */
  seam(x: number, low: number, high: number, color = GAP): this {
    this.trim.add(this.body.onSide(x - 0.0035, x + 0.0035, flat(low), flat(high), 0.0015, 1, 14), color);
    return this;
  }

  side(color: string, x0: number, x1: number, low: Curve, high: Curve, out = 0.004): this {
    this.trim.add(this.body.onSide(x0, x1, low, high, out), color);
    return this;
  }

  end(color: string, end: 1 | -1, z0: number, z1: number, low: Curve, high: Curve, out = 0.006): this {
    this.trim.add(this.body.onEnd(end, z0, z1, low, high, out), color);
    return this;
  }

  glow(z0: number, z1: number, low: Curve, high: Curve, out = 0.014): this {
    this.brake.add(this.body.onEnd(-1, z0, z1, low, high, out), '#ffffff');
    return this;
  }

  top(color: string, x0: number, x1: number, z0: Curve, wide: number): this {
    // Узкая полоска вдоль машины на расстоянии z0 от середины, с обеих сторон.
    for (const s of [-1, 1]) {
      const strip = new THREE.BufferGeometry().copy(this.body.onTop(x0, x1, flat(wide), 0.002, 24, 1));
      const at = strip.getAttribute('position');
      for (let i = 0; i < at.count; i++) {
        const x = at.getX(i);
        const z = s * z0(x) + at.getZ(i);
        at.setXYZ(i, x, this.body.high(x, z) + 0.0025, z);
      }
      this.trim.add(strip, color);
    }
    return this;
  }

  /** Спойлер на кромке багажника: насколько выступает вверх и назад. */
  lip(x: number, up: number, back: number, reach: number, color: string): this {
    const profile = [[0.13, 0.002], [0.05, up * 0.45], [-back, up], [-back - 0.012, up - 0.012], [-back * 0.4, -0.035]];
    const n = 20;
    const at: number[] = [];
    const point = (k: number, i: number) => {
      const z = reach * ((k / n) * 2 - 1);
      const fade = 1 - (Math.abs(z) / reach) ** 6 * 0.75;
      const [dx, dy] = profile[i];
      const px = x + dx + 0.13 * (z / reach) ** 2;
      return [px, this.body.high(Math.max(x + dx, x), Math.min(Math.abs(z), reach)) + dy * fade, z];
    };
    for (let k = 0; k < n; k++) for (let i = 0; i < profile.length - 1; i++) at.push(...point(k, i), ...point(k + 1, i + 1), ...point(k + 1, i), ...point(k, i), ...point(k, i + 1), ...point(k + 1, i + 1));
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(at, 3));
    g.computeVertexNormals();
    this.trim.add(g, color);
    return this;
  }

  /** Боковые зеркала: корпус в цвет color, снизу чёрная ножка. */
  sideMirrors(x: number, y: number, z: number, color: string, twin: boolean): this {
    for (const s of [-1, 1]) {
      this.mirrors.box(BLACK, 0.05, 0.018, 0.17, x, y - 0.055, s * (z - 0.06), [s * 0.25, 0, 0]);
      if (twin) this.mirrors.box(BLACK, 0.05, 0.014, 0.17, x, y - 0.02, s * (z - 0.06), [s * 0.12, 0, 0]);
      this.mirrors.add(new THREE.SphereGeometry(0.1, 20, 14).scale(0.6, 0.6, 1.12), color, x, y, s * (z + 0.06));
      this.mirrors.add(new THREE.SphereGeometry(0.1, 20, 8, 0, Math.PI * 2, Math.PI * 0.62, Math.PI * 0.38).scale(0.61, 0.62, 1.13), BLACK, x, y, s * (z + 0.06));
      this.mirrors.box('#8fa3b2', 0.006, 0.08, 0.165, x - 0.054, y, s * (z + 0.06));
    }
    return this;
  }

  wipers(x: number, y: number): this {
    for (const z of [-0.3, 0.2]) this.mirrors.box(BLACK, 0.03, 0.012, 0.52, x, y, z, [0, 0.1, 0]);
    return this;
  }

  build(wheel: SportWheel, open: { from: number; to: number; side: number }): SportShape {
    return {
      body: this.body.shell(open),
      roof: this.cabin.shell(),
      glass: mergeGeometries(this.glass),
      trim: this.trim.build(),
      mirrors: this.mirrors.build(),
      brake: this.brake.build(),
      wheel,
    };
  }
}

/** Надпись из прямых штрихов на корме: каждая буква в клетке 1 на 1. */
const LETTERS: Record<string, readonly (readonly [number, number, number, number])[]> = {
  T: [[0, 0.88, 1, 1], [0.42, 0, 0.58, 0.8]],
  E: [[0, 0.86, 1, 1], [0, 0.43, 1, 0.57], [0, 0, 1, 0.14]],
  S: [[0, 0.86, 1, 1], [0, 0.43, 1, 0.57], [0, 0, 1, 0.14], [0, 0.43, 0.14, 1], [0.86, 0, 1, 0.57]],
  L: [[0, 0, 0.14, 1], [0, 0, 1, 0.14]],
  A: [[0, 0.86, 1, 1], [0, 0.34, 1, 0.46], [0, 0, 0.14, 0.34], [0.86, 0, 1, 0.34]],
  M: [[0, 0, 0.16, 1], [0.84, 0, 1, 1], [0.42, 0.3, 0.58, 0.9], [0.1, 0.8, 0.9, 1]],
  4: [[0, 0.4, 0.14, 1], [0, 0.36, 1, 0.5], [0.66, 0, 0.82, 1]],
};

function write(m: Model, text: string, x: number, y: number, z: number, size: number, gap: number, color: string): void {
  // На корму смотрят сзади, поэтому слово идёт слева направо в сторону +z.
  [...text].forEach((letter, i) => {
    const from = z + (i - (text.length - 1) / 2) * gap - size / 2;
    for (const [a, b, c, d] of LETTERS[letter]) m.box(color, 0.006, (d - b) * size, (c - a) * size, x, y + ((b + d) / 2 - 0.5) * size, from + ((a + c) / 2) * size);
  });
}

const disc = (r: number, depth: number, parts = 28) => new THREE.CylinderGeometry(r, r, depth, parts).rotateZ(Math.PI / 2);

/** Tesla Model 3 Performance: гладкий нос без решётки, узкие фары, стеклянная крыша, карбоновый спойлер. */
function tesla(): SportShape {
  const roof = curve([-1.8, 0.93], [-1.45, 1.075], [-1.0, 1.235], [-0.5, 1.345], [-0.1, 1.38], [0.15, 1.372], [0.42, 1.305], [0.75, 1.125], [1.16, 0.86]);
  const b = new Builder(
    {
      rear: -2.17, front: 2.1, waist: 0.52, lean: 0.045, tuck: 0.07, flat: 3.6, round: 0.09, bow: { front: 0.3, rear: 0.2, from: 1.1 },
      top: curve([-2.17, 0.95], [-2.0, 0.985], [-1.6, 0.99], [-1.1, 0.97], [0.8, 0.925], [1.25, 0.89], [1.7, 0.805], [1.95, 0.725], [2.1, 0.655]),
      edge: curve([-2.17, 0.85], [-1.7, 0.885], [-1.2, 0.88], [-0.4, 0.855], [0.6, 0.835], [1.3, 0.815], [1.75, 0.735], [2.1, 0.585]),
      half: curve([-2.17, 0.82], [-1.8, 0.89], [-1.3, 0.915], [-0.5, 0.895], [0.5, 0.893], [1.25, 0.912], [1.75, 0.88], [2.1, 0.775]),
      bottom: curve([-2.17, 0.33], [-1.9, 0.27], [-1.4, 0.21], [1.6, 0.2], [2.1, 0.21]),
      crease: (x, y) => -0.012 * bell(y, 0.36, 0.05) * ramp(1.05 - Math.abs(x), 0, 0.25) + 0.006 * bell(y, 0.74, 0.03) * ramp(1.7 - Math.abs(x), 0, 0.6),
      ridge: (x, z) => 0.008 * bell(Math.abs(z), 0.6, 0.12) * ramp(x, 0.8, 1.2) * (1 - ramp(x, 1.7, 2)),
    },
    {
      rear: -1.8, front: 1.16, waist: 0.8, lean: 0.21, tuck: 0, flat: 3.4, round: 0.001, bow: { front: 0.2, rear: 0.16, from: 0.1 },
      top: roof, edge: (x) => Math.max(roof(x) - 0.09, 0.82 + (roof(x) - 0.82) * 0.5), half: curve([-1.8, 0.72], [-1.2, 0.79], [-0.3, 0.8], [0.6, 0.8], [1.16, 0.74]), bottom: flat(0.8),
    },
  );
  const { body, cabin, trim } = b;
  // Стекло от капота до багажника: лобовое, крыша и заднее почти без границ.
  const reach: Curve = (x) => cabin.wide(x, Math.max(roof(x) - 0.09, 0.84)) * 0.9;
  b.glass.push(cabin.onTop(0.3, 1.07, reach), cabin.onTop(-0.62, 0.27, reach), cabin.onTop(-1.66, -0.65, reach));
  b.mirrors.add(cabin.onTop(-0.7, 0.34, reach, 0.003), BLACK);
  const sill = curve([-1.6, 1.0], [-1.35, 0.945], [-1.0, 0.928], [0.95, 0.912]);
  const rail: Curve = (x) => roof(x) - 0.095;
  b.glass.push(cabin.onSide(-1.42, 0.86, sill, rail, 0.006, 40));
  b.mirrors.add(cabin.onSide(-0.3, -0.22, sill, rail, 0.009, 2), BLACK).add(cabin.onSide(-1.03, -0.99, sill, rail, 0.009, 2), BLACK);
  // Чёрный кант вокруг боковых стёкол.
  b.mirrors.add(cabin.onSide(-1.46, 0.9, (x) => sill(x) - 0.018, sill, 0.007, 40, 1), BLACK).add(cabin.onSide(-1.44, 0.84, rail, (x) => Math.max(rail(x) + 0.014, sill(x)), 0.007, 40, 1), BLACK);

  // Нос.
  const lampLow = curve([0.4, 0.578], [0.6, 0.592], [0.84, 0.64]);
  const lampHigh = curve([0.4, 0.594], [0.6, 0.642], [0.84, 0.705]);
  b.end('#14181b', 1, 0.4, 0.84, lampLow, lampHigh, 0.005)
    .end('#ffffff', 1, 0.43, 0.83, (z) => lampHigh(z) - 0.016, (z) => lampHigh(z) - 0.005, 0.009)
    .end('#e8eef2', 1, 0.55, 0.62, (z) => lampLow(z) + 0.01, (z) => lampHigh(z) - 0.022, 0.009)
    .end('#e8eef2', 1, 0.66, 0.73, (z) => lampLow(z) + 0.012, (z) => lampHigh(z) - 0.024, 0.009)
    .end(BLACK, 1, 0, 0.56, curve([0, 0.292], [0.4, 0.292], [0.56, 0.32]), curve([0, 0.362], [0.42, 0.37], [0.56, 0.352]))
    .end(BLACK, 1, 0.64, 0.77, line(0.64, 0.3, 0.77, 0.32), line(0.64, 0.41, 0.77, 0.47))
    .end(CARBON, 1, 0, 0.78, flat(0.205), flat(0.245), 0.03)
    .end(GAP, 1, 0, 0.42, flat(0.553), flat(0.557), 0.002);
  const nose = body.faceX(1, 0, 0.6);
  trim.box(CHROME, 0.008, 0.01, 0.055, nose + 0.004, 0.622, 0).box(CHROME, 0.008, 0.045, 0.011, nose + 0.008, 0.594, 0);
  plate(trim, body.faceX(1, 0, 0.45) + 0.016, 0.45, 1);
  b.top(GAP, 0.95, 1.93, line(0.95, 0.71, 1.93, 0.52), 0.003);

  // Корма.
  const tailLow = curve([0.36, 0.775], [0.6, 0.752], [0.84, 0.745]);
  const tailHigh = curve([0.36, 0.812], [0.6, 0.836], [0.84, 0.862]);
  b.end('#3a0a0d', -1, 0.36, 0.84, tailLow, tailHigh, 0.006)
    .glow(0.4, 0.83, (z) => tailHigh(z) - 0.022, (z) => tailHigh(z) - 0.007, 0.012)
    .glow(0.74, 0.83, (z) => tailLow(z) + 0.01, (z) => tailHigh(z) - 0.022, 0.012)
    .glow(0.5, 0.74, (z) => tailLow(z) + 0.01, (z) => tailLow(z) + 0.022, 0.012)
    .end('#e9edf0', -1, 0.42, 0.5, (z) => tailLow(z) + 0.012, (z) => tailLow(z) + 0.026, 0.011)
    .end(BLACK, -1, 0, 0.7, curve([0, 0.3], [0.7, 0.33]), curve([0, 0.44], [0.55, 0.44], [0.7, 0.39]))
    .end('#a01717', -1, 0.7, 0.8, flat(0.47), flat(0.488))
    .end(GAP, -1, 0, 0.6, flat(0.6), flat(0.605), 0.002);
  for (const z of [-0.36, -0.12, 0.12, 0.36]) trim.box(CARBON, 0.12, 0.09, 0.014, body.faceX(-1, 0, 0.36) - 0.02, 0.35, z);
  write(trim, 'TESLA', body.faceX(-1, 0, 0.82) - 0.008, 0.822, 0, 0.036, 0.085, CHROME);
  plate(trim, body.faceX(-1, 0, 0.7) - 0.016, 0.69, -1);
  b.lip(-2.1, 0.05, 0.035, 0.7, CARBON);

  // Борта.
  b.seam(0.88, 0.5, 0.835).seam(-0.26, 0.31, 0.86).seam(-1.02, 0.7, 0.88);
  b.side(CARBON, -AXLE + ARCH + 0.01, AXLE - ARCH - 0.01, flat(0.2), flat(0.265), 0.014);
  for (const x of [-0.13, -0.92]) b.side('#5f0b11', x - 0.0, x + 0.21, flat(0.768), flat(0.79), 0.003);
  b.sideMirrors(0.7, 0.98, 0.84, CARS.tesla.color, false).wipers(1.0, 0.935);
  return b.build({ track: 0.765, spokes: 5, split: 0.17, width: 0.034, twist: 0.32, color: '#34383c', edge: '#565c61', caliper: '#c2131f' }, { from: -1.15, to: 0.78, side: 0.72 });
}

/** BMW M4 Competition: высокие ноздри, широкие арки, карбоновая крыша, четыре трубы. */
function bmw(): SportShape {
  const roof = curve([-1.88, 0.94], [-1.5, 1.07], [-1.05, 1.21], [-0.55, 1.305], [-0.15, 1.335], [0.08, 1.325], [0.35, 1.25], [0.64, 1.095], [1.02, 0.86]);
  const b = new Builder(
    {
      rear: -2.2, front: 2.12, waist: 0.55, lean: 0.05, tuck: 0.075, flat: 4.4, round: 0.075, bow: { front: 0.27, rear: 0.2, from: 1.15 },
      top: curve([-2.2, 0.955], [-2.05, 0.99], [-1.7, 0.99], [-1.2, 0.965], [0.7, 0.925], [1.3, 0.905], [1.8, 0.845], [2.0, 0.795], [2.12, 0.735]),
      edge: curve([-2.2, 0.875], [-1.8, 0.905], [-1.3, 0.9], [-0.6, 0.85], [0.5, 0.835], [1.3, 0.85], [1.8, 0.795], [2.12, 0.67]),
      half: curve([-2.2, 0.84], [-1.85, 0.915], [-1.3, 0.955], [-0.7, 0.9], [0, 0.88], [0.6, 0.892], [1.25, 0.945], [1.75, 0.915], [2.12, 0.81]),
      bottom: curve([-2.2, 0.31], [-1.9, 0.25], [-1.4, 0.2], [1.6, 0.19], [2.12, 0.2]),
      crease: (x, y) => -0.022 * bell(y, 0.37, 0.07) * ramp(1.0 - Math.abs(x), 0, 0.3) + 0.013 * bell(y, 0.77 - 0.02 * x, 0.028) * ramp(1.55 - Math.abs(x + 0.2), 0, 0.5),
      // Два ребра на капоте и ложбина между ними.
      ridge: (x, z) => (0.02 * bell(Math.abs(z), 0.36 - 0.05 * (x - 1), 0.07) - 0.006 * bell(z, 0, 0.2)) * ramp(x, 0.75, 1.1) * (1 - ramp(x, 1.85, 2.1)),
    },
    {
      rear: -1.88, front: 1.02, waist: 0.8, lean: 0.2, tuck: 0, flat: 3.6, round: 0.001, bow: { front: 0.17, rear: 0.16, from: 0 },
      top: roof, edge: (x) => Math.max(roof(x) - 0.085, 0.82 + (roof(x) - 0.82) * 0.5), half: curve([-1.88, 0.7], [-1.2, 0.785], [-0.3, 0.8], [0.6, 0.79], [1.02, 0.74]), bottom: flat(0.8),
      // Крыша с ложбиной посередине.
      ridge: (x, z) => -0.018 * bell(z, 0, 0.22) * ramp(x, -1, -0.6) * (1 - ramp(x, 0, 0.2)),
    },
  );
  const { body, cabin, trim } = b;
  const reach: Curve = (x) => cabin.wide(x, Math.max(roof(x) - 0.085, 0.84)) * 0.89;
  b.glass.push(cabin.onTop(0.17, 0.93, reach), cabin.onTop(-1.7, -0.74, (x) => reach(x) * 0.96));
  b.mirrors.add(cabin.onTop(-0.68, 0.12, reach, 0.004), CARBON);
  // Окно заканчивается фирменным изломом.
  const sill = curve([-1.4, 1.1], [-1.22, 1.0], [-1.05, 0.938], [-0.8, 0.925], [0.85, 0.915]);
  const rail: Curve = (x) => roof(x) - 0.09;
  b.glass.push(cabin.onSide(-1.32, 0.72, sill, rail, 0.006, 40));
  b.mirrors.add(cabin.onSide(-0.56, -0.5, sill, rail, 0.009, 2), BLACK);
  b.mirrors.add(cabin.onSide(-1.36, 0.76, (x) => sill(x) - 0.018, sill, 0.007, 40, 1), BLACK).add(cabin.onSide(-1.32, 0.7, rail, (x) => Math.max(rail(x) + 0.014, sill(x)), 0.007, 40, 1), BLACK);

  // Ноздри: рамка, чёрное нутро, поперечные рёбра.
  const kidneyLow = curve([0.035, 0.315], [0.12, 0.3], [0.24, 0.325], [0.315, 0.42]);
  const kidneyHigh = curve([0.035, 0.665], [0.1, 0.695], [0.25, 0.69], [0.315, 0.64]);
  b.end('#3b4045', 1, 0.035, 0.315, kidneyLow, kidneyHigh, 0.02).end('#060708', 1, 0.05, 0.3, (z) => kidneyLow(z) + 0.014, (z) => kidneyHigh(z) - 0.014, 0.024);
  for (let i = 0; i < 6; i++) b.end('#2f3438', 1, 0.055, i < 1 ? 0.24 : 0.297, flat(0.352 + i * 0.053), flat(0.366 + i * 0.053), 0.032);
  // Фары с двумя косыми штрихами и щёки бампера.
  const lampLow = curve([0.4, 0.62], [0.65, 0.632], [0.87, 0.67]);
  const lampHigh = curve([0.4, 0.668], [0.65, 0.706], [0.87, 0.748]);
  b.end('#121619', 1, 0.4, 0.87, lampLow, lampHigh, 0.006);
  for (const z of [0.47, 0.64]) {
    b.end('#ffffff', 1, z, z + 0.022, (q) => lampLow(q) + 0.006, (q) => lampHigh(q) - 0.007, 0.011).end('#ffffff', 1, z + 0.022, z + 0.11, (q) => lampLow(q) + 0.006, (q) => lampLow(q) + 0.018, 0.011);
    b.end('#dfe7ec', 1, z + 0.04, z + 0.095, (q) => lampLow(q) + 0.026, (q) => lampHigh(q) - 0.014, 0.01);
  }
  b.end(BLACK, 1, 0.42, 0.82, curve([0.42, 0.33], [0.6, 0.28], [0.82, 0.3]), curve([0.42, 0.36], [0.6, 0.47], [0.82, 0.55]), 0.006)
    .end('#2a2f33', 1, 0.5, 0.8, line(0.5, 0.375, 0.8, 0.42), line(0.5, 0.389, 0.8, 0.434), 0.012)
    .end(BLACK, 1, 0, 0.4, flat(0.215), flat(0.29), 0.006)
    .end(CARBON, 1, 0, 0.82, flat(0.19), flat(0.225), 0.035);
  plate(trim, body.faceX(1, 0, 0.42) + 0.045, 0.42, 1);
  roundel(trim, 2.045, body.high(2.045, 0) + 0.004, 0, 0.6);
  b.top(GAP, 0.85, 1.98, line(0.85, 0.74, 1.98, 0.6), 0.003);

  // Корма: фонари буквой L, спойлер, диффузор и четыре трубы.
  const tailLow = curve([0.33, 0.785], [0.6, 0.77], [0.7, 0.725], [0.87, 0.7]);
  const tailHigh = curve([0.33, 0.825], [0.6, 0.86], [0.87, 0.885]);
  b.end('#38090c', -1, 0.33, 0.87, tailLow, tailHigh, 0.007)
    .glow(0.36, 0.86, (z) => tailLow(z) + 0.012, (z) => tailLow(z) + 0.028, 0.013)
    .glow(0.8, 0.86, (z) => tailLow(z) + 0.028, (z) => tailHigh(z) - 0.012, 0.013)
    .glow(0.4, 0.72, (z) => tailHigh(z) - 0.024, (z) => tailHigh(z) - 0.012, 0.013)
    .end(BLACK, -1, 0, 0.64, curve([0, 0.27], [0.64, 0.3]), curve([0, 0.43], [0.5, 0.45], [0.64, 0.4]))
    .end(BLACK, -1, 0.72, 0.8, flat(0.4), flat(0.58), 0.005)
    .end('#a01717', -1, 0.735, 0.785, flat(0.42), flat(0.5), 0.009)
    .end(GAP, -1, 0, 0.62, flat(0.612), flat(0.617), 0.002);
  const tail = body.faceX(-1, 0, 0.36);
  for (const z of [-0.18, -0.06, 0.06, 0.18]) trim.box(CARBON, 0.13, 0.11, 0.014, tail - 0.02, 0.33, z);
  for (const s of [-1, 1]) {
    for (const z of [0.315, 0.445]) trim.add(disc(0.055, 0.14), '#3f4448', tail - 0.005 + 0.12 * z * z, 0.352, s * z).add(disc(0.046, 0.01), '#050606', tail - 0.077 + 0.12 * z * z, 0.352, s * z);
  }
  plate(trim, body.faceX(-1, 0, 0.7) - 0.016, 0.7, -1);
  roundel(trim, body.faceX(-1, 0, 0.84) - 0.006, 0.838, 0, Math.PI / 2);
  // Полоски M и цифра.
  const badge = body.faceX(-1, 0.24, 0.84) - 0.007;
  ['#5bb3e6', '#1c3f94', '#d2232a'].forEach((color, i) => trim.box(color, 0.006, 0.03, 0.01, badge, 0.84, 0.185 + i * 0.012));
  write(trim, 'M4', badge, 0.84, 0.255, 0.032, 0.042, CHROME);
  b.lip(-2.13, 0.042, 0.03, 0.72, CARBON);

  // Борта: длинная дверь купе, жабры, пороги.
  b.seam(0.76, 0.42, 0.835).seam(-0.62, 0.33, 0.85);
  b.side(BLACK, 0.8, 0.885, line(0.8, 0.6, 0.885, 0.57), flat(0.735), 0.005).side('#5d6469', 0.79, 0.895, flat(0.742), flat(0.752), 0.008);
  b.side(CARBON, -AXLE + ARCH + 0.01, AXLE - ARCH - 0.01, flat(0.19), flat(0.27), 0.022);
  b.side('#8f8815', -0.55, -0.34, flat(0.79), flat(0.815), 0.012);
  b.sideMirrors(0.56, 0.985, 0.83, BLACK, true).wipers(0.88, 0.945);
  return b.build({ track: 0.805, spokes: 5, split: 0.21, width: 0.027, twist: 0, color: '#202326', edge: '#aab1b6', caliper: '#1f56b5' }, { from: -1.15, to: 0.7, side: 0.72 });
}

/** Круглый значок в четыре поля. lean: наклон лицом от вертикали вверх, рад; половина оборота вокруг: на корме. */
function roundel(m: Model, x: number, y: number, z: number, lean: number): void {
  const turn: [number, number, number] = [0, 0, lean];
  const flatDisc = (r: number, h: number, from = 0, length = Math.PI * 2) => new THREE.CylinderGeometry(r, r, h, 24, 1, false, from, length);
  m.add(flatDisc(0.042, 0.008), '#d8dcdf', x, y, z, turn).add(flatDisc(0.039, 0.01), '#101316', x, y, z, turn);
  for (let i = 0; i < 4; i++) m.add(flatDisc(0.025, 0.012, (i * Math.PI) / 2, Math.PI / 2), i % 2 ? '#2f7fd1' : '#f2f4f5', x, y, z, turn);
}

export function sportShape(id: 'tesla' | 'bmw'): SportShape {
  return id === 'tesla' ? tesla() : bmw();
}

/** Колесо с низкой резиной. side: куда смотрит диск. */
export function sportWheel(side: number, { spokes, split, width, twist, color, edge }: SportWheel): THREE.BufferGeometry {
  const parts = 48;
  const z = (out: number) => side * out;
  const lathe = (points: number[][]) => new THREE.LatheGeometry(points.map(([r, y]) => new THREE.Vector2(r, y)), parts).rotateX(Math.PI / 2);
  const round = (r: number, depth: number) => new THREE.CylinderGeometry(r, r, depth, parts).rotateX(Math.PI / 2);
  const m = new Model()
    .add(lathe([[0.268, -0.112], [0.31, -0.124], [0.332, -0.112], [WHEEL, -0.09], [WHEEL, -0.035], [WHEEL - 0.008, -0.03], [WHEEL - 0.008, -0.022], [WHEEL, -0.017], [WHEEL, 0.017], [WHEEL - 0.008, 0.022], [WHEEL - 0.008, 0.03], [WHEEL, 0.035], [WHEEL, 0.09], [0.332, 0.112], [0.31, 0.124], [0.268, 0.112]]), '#17191b')
    .add(new THREE.TorusGeometry(0.27, 0.0085, 6, parts), edge, 0, 0, z(0.115))
    .add(lathe([[0.268, z(0.112)], [0.255, z(0.04)], [0.25, z(-0.09)]].sort((a, b) => a[1] - b[1])), color)
    .add(round(0.255, 0.01), '#0d0f10', 0, 0, z(-0.01))
    .add(round(0.19, 0.014), '#8b9297', 0, 0, z(0.045))
    .add(round(0.1, 0.02), '#2b2f33', 0, 0, z(0.05))
    .add(round(0.052, 0.05), color, 0, 0, z(0.09))
    .add(round(0.026, 0.008), edge, 0, 0, z(0.118));
  for (let i = 0; i < spokes; i++) {
    const a = (i / spokes) * Math.PI * 2;
    for (const k of split ? [-1, 1] : [0]) {
      const b = a + k * split;
      // От ступицы к ободу спица расходится и чуть закручена.
      const from = new THREE.Vector2(0.04 * Math.cos(a), 0.04 * Math.sin(a));
      const to = new THREE.Vector2(0.264 * Math.cos(b + twist), 0.264 * Math.sin(b + twist));
      const angle = Math.atan2(to.y - from.y, to.x - from.x);
      m.box(color, from.distanceTo(to), width, 0.026, (from.x + to.x) / 2, (from.y + to.y) / 2, z(0.098), [0, z(0.05), angle]);
      m.box(edge, from.distanceTo(to) * 0.96, width * 0.22, 0.004, (from.x + to.x) / 2, (from.y + to.y) / 2, z(0.1125), [0, z(0.05), angle]);
    }
    m.add(new THREE.CylinderGeometry(0.007, 0.007, 0.01, 6).rotateX(Math.PI / 2), '#8b9297', Math.cos(a + 0.6) * 0.038, Math.sin(a + 0.6) * 0.038, z(0.117));
  }
  return m.build();
}

/** Тормозной суппорт: стоит на месте, пока колесо крутится. */
export function caliper(side: number, color: string): THREE.BufferGeometry {
  return new Model().add(new THREE.TorusGeometry(0.178, 0.034, 6, 14, 1.25).scale(1, 1, 0.75), color, 0, 0, side * 0.055, [0, 0, Math.PI - 0.95]).build();
}
