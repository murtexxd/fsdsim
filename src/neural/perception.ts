import { clamp } from '../core/math.ts';
import { VIEW } from '../sensors/viewGrid.ts';
import { joinCars, readObjects } from './objects.ts';
import { findSlots, type SeenSlot } from './slotFinder.ts';

/** Порядок слоёв в ответе сети; совпадает с битами LAYER. */
const CHANNEL = { car: 2, person: 3, slot: 4, red: 5 } as const;
const CELLS = VIEW.rows * VIEW.cols;
const LIGHTS = ['red', 'yellow', 'green'] as const;

/** Предмет, который сеть нашла на виде сверху: место относительно машины и размеры, м. */
export interface Blob {
  forward: number;
  right: number;
  /** Направление длинной стороны. */
  angle: number;
  length: number;
  width: number;
}

export interface SeenLight extends Blob {
  color: (typeof LIGHTS)[number];
}

export interface Scene {
  cars: Blob[];
  people: Blob[];
  /** Свободные парковочные места. */
  slots: SeenSlot[];
  lights: SeenLight[];
}

/** Превращает вероятности из ответа сети в список предметов. Ничего, кроме ответа сети, не использует. */
export function readScene(view: Float32Array, objects: Float32Array | null = null, far: Float32Array | null = null): Scene {
  const scene: Scene = {
    // Модель, обученная до появления выхода objects, показывает машины и людей только пятнами.
    cars: objects ? (far ? joinCars(readObjects(objects, 'cars'), readObjects(far, 'far')) : readObjects(objects, 'cars')) : findBlobs(view, CHANNEL.car, 0.5, 6),
    people: objects ? readObjects(objects, 'people') : findBlobs(view, CHANNEL.person, 0.5, 2),
    slots: [],
    lights: [],
  };
  if (view.length <= CELLS * CHANNEL.slot) return scene; // модель обучена до появления парковок

  scene.slots = findSlots(view, CHANNEL.slot);
  // Сначала ищем светофоры любого цвета, потом смотрим, какой цвет в этом месте вероятнее.
  const any = new Float32Array(CELLS);
  for (let c = 0; c < 3; c++) for (let i = 0; i < CELLS; i++) any[i] += view[(CHANNEL.red + c) * CELLS + i];
  for (const b of findBlobs(any, 0, 0.5, 2)) {
    const row = clamp(Math.floor((VIEW.ahead - b.forward) / VIEW.cell), 1, VIEW.rows - 2);
    const col = clamp(Math.floor((b.right + VIEW.side) / VIEW.cell), 1, VIEW.cols - 2);
    const score = LIGHTS.map((_, c) => {
      let sum = 0;
      for (let r = -1; r <= 1; r++) for (let k = -1; k <= 1; k++) sum += view[(CHANNEL.red + c) * CELLS + (row + r) * VIEW.cols + col + k];
      return sum;
    });
    scene.lights.push({ ...b, color: LIGHTS[score.indexOf(Math.max(...score))] });
  }
  return scene;
}

/** Собирает соседние клетки одного слоя в предметы и измеряет их. */
export function findBlobs(view: Float32Array, layer: number, threshold: number, minCells: number): Blob[] {
  const base = layer * CELLS;
  const seen = new Uint8Array(CELLS);
  const out: Blob[] = [];
  for (let start = 0; start < CELLS; start++) {
    if (seen[start] || view[base + start] < threshold) continue;
    const cells = [start];
    seen[start] = 1;
    let sf = 0;
    let sr = 0;
    for (let i = 0; i < cells.length; i++) {
      const row = Math.floor(cells[i] / VIEW.cols);
      const col = cells[i] % VIEW.cols;
      sf += VIEW.ahead - (row + 0.5) * VIEW.cell;
      sr += (col + 0.5) * VIEW.cell - VIEW.side;
      for (const [r, c] of [[row - 1, col], [row + 1, col], [row, col - 1], [row, col + 1]]) {
        const k = r * VIEW.cols + c;
        if (r < 0 || c < 0 || r >= VIEW.rows || c >= VIEW.cols || seen[k] || view[base + k] < threshold) continue;
        seen[k] = 1;
        cells.push(k);
      }
    }
    if (cells.length < minCells) continue;
    const n = cells.length;
    const forward = sf / n;
    const right = sr / n;
    // Главная ось разброса клеток это направление машины.
    let ff = 0;
    let rr = 0;
    let fr = 0;
    for (const k of cells) {
      const df = VIEW.ahead - (Math.floor(k / VIEW.cols) + 0.5) * VIEW.cell - forward;
      const dr = ((k % VIEW.cols) + 0.5) * VIEW.cell - VIEW.side - right;
      ff += df * df;
      rr += dr * dr;
      fr += df * dr;
    }
    const spread = Math.hypot(ff - rr, 2 * fr);
    const along = (ff + rr + spread) / 2 / n;
    const across = (ff + rr - spread) / 2 / n;
    out.push({
      forward,
      right,
      angle: 0.5 * Math.atan2(2 * fr, ff - rr),
      length: clamp(Math.sqrt(along * 12), 1.5, 9),
      width: clamp(Math.sqrt(across * 12), 1.2, 2.6),
    });
  }
  return out;
}

