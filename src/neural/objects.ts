import { DEFAULT_VEHICLE } from '../core/vehicle.ts';
import { VIEW } from '../sensors/viewGrid.ts';
import type { Blob } from './perception.ts';

/** Сетка вдвое крупнее вида сверху. Порядок слоёв тот же, что у OBJECTS в training/model.py. */
const ROWS = VIEW.rows / 2;
const COLS = VIEW.cols / 2;
const CELL = VIEW.cell * 2;
const CELLS = ROWS * COLS;
/** Первый слой сдвигов и скорости, шкала скорости, м/с. Соседние клетки ближе reach м описывают тот же предмет. */
const LAYOUT = {
  cars: { heat: 0, shift: 2, turn: 4, speed: 6, scale: 10, threshold: 0.42, reach: 1.3, apart: 1.7 },
  people: { heat: 1, shift: 8, turn: -1, speed: 10, scale: 2, threshold: 0.38, reach: 0.9, apart: 0.7 },
} as const;
const PERSON = 0.6;

/** Машина или человек, которых нашла сеть. */
export interface SeenObject extends Blob {
  /** Уверенность сети от 0 до 1. */
  score: number;
  /** Скорость по земле вперёд и вправо от нас, м/с. */
  speedForward: number;
  speedRight: number;
}

/**
 * Достаёт из ответа сети список машин или людей. Сеть отмечает клетку с центром предмета, а соседние клетки
 * называют тот же центр ещё раз: их ответы усредняются, и место почти не дрожит.
 */
export function readObjects(out: Float32Array, kind: keyof typeof LAYOUT): SeenObject[] {
  const { heat, shift, turn, speed, scale, threshold, reach, apart } = LAYOUT[kind];
  const at = (layer: number, i: number) => out[layer * CELLS + i];
  const peaks: number[] = [];
  for (let r = 0, i = 0; r < ROWS; r++) {
    for (let c = 0; c < COLS; c++, i++) {
      const score = at(heat, i);
      if (score < threshold) continue;
      let top = true;
      for (let y = Math.max(r - 1, 0); y <= Math.min(r + 1, ROWS - 1) && top; y++) {
        for (let x = Math.max(c - 1, 0); x <= Math.min(c + 1, COLS - 1); x++) {
          const other = at(heat, y * COLS + x);
          // Из двух равных соседей остаётся первый.
          if (other > score || (other === score && y * COLS + x < i)) top = false;
        }
      }
      if (top) peaks.push(i);
    }
  }
  peaks.sort((a, b) => at(heat, b) - at(heat, a));

  const place = (i: number) => ({
    forward: VIEW.ahead - (Math.floor(i / COLS) + 0.5) * CELL + at(shift, i),
    right: ((i % COLS) + 0.5) * CELL - VIEW.side + at(shift + 1, i),
  });
  const found: SeenObject[] = [];
  for (const i of peaks) {
    const center = place(i);
    const row = Math.floor(i / COLS);
    const col = i % COLS;
    let sum = 0;
    let forward = 0;
    let right = 0;
    let cos = 0;
    let sin = 0;
    let speedForward = 0;
    let speedRight = 0;
    for (let r = Math.max(row - 1, 0); r <= Math.min(row + 1, ROWS - 1); r++) {
      for (let c = Math.max(col - 1, 0); c <= Math.min(col + 1, COLS - 1); c++) {
        const k = r * COLS + c;
        const p = place(k);
        if (k !== i && Math.hypot(p.forward - center.forward, p.right - center.right) > reach) continue;
        const w = k === i ? at(heat, k) : at(heat, k) * 0.8;
        sum += w;
        forward += p.forward * w;
        right += p.right * w;
        if (turn >= 0) {
          cos += at(turn, k) * w;
          sin += at(turn + 1, k) * w;
        }
        speedForward += at(speed, k) * scale * w;
        speedRight += at(speed + 1, k) * scale * w;
      }
    }
    forward /= sum;
    right /= sum;
    // Два центра почти в одном месте это один предмет.
    if (found.some((o) => Math.hypot(o.forward - forward, o.right - right) < apart)) continue;
    const car = kind === 'cars';
    found.push({
      forward,
      right,
      angle: car ? Math.atan2(sin, cos) : 0,
      length: car ? DEFAULT_VEHICLE.length : PERSON,
      width: car ? DEFAULT_VEHICLE.width : PERSON,
      score: at(heat, i),
      speedForward: speedForward / sum,
      speedRight: speedRight / sum,
    });
  }
  return found;
}
