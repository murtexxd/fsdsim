import { VIEW } from '../sensors/viewGrid.ts';

/** Линия вдоль дороги: сколько до неё вправо от машины через forward метров, right = offset + slope * f + bend * f². */
export interface LaneLine {
  offset: number;
  slope: number;
  bend: number;
}

const CELLS = VIEW.rows * VIEW.cols;
/** По какому куску дороги ищем линии, м, и через сколько строк сетки. */
const LOOK = { from: -5, to: 24, step: 2 };
/** Докуда в стороны ищем, м, и с каким шагом. */
const WIDE = 5;
const STEP = 0.25;
const SLOPES = [0, -0.03, 0.03, -0.06, 0.06, -0.1, 0.1, -0.14, 0.14];
const BENDS = [0, -0.001, 0.001, -0.0025, 0.0025, -0.005, 0.005];
/** Насколько линия должна быть заметна в среднем: прерывистая занимает около половины длины. */
const LEAST = 0.2;
/** Край дороги без линии: бордюр. Ему верим чуть меньше, чем разметке. */
const KERB = 0.6;
/** Переход и стоп-линия занимают всю ширину: строку, где разметки в среднем больше, пропускаем. Без стольких строк линий не ищем. */
const ACROSS = { half: 5, share: 0.3, rows: 0.55 };
/** Уже этого полос не бывает: значит, это не линии, м. */
const NARROW = 2.5;
/** На столько метров вбок от найденного места клетки ещё относятся к этой линии. */
const NEAR = 0.8;

export const lineAt = ({ offset, slope, bend }: LaneLine, forward: number): number => offset + slope * forward + bend * forward ** 2;

/**
 * Находит линии вдоль дороги рядом с машиной в ответе сети: разметку и край асфальта. ground: слои дороги и разметки.
 * Соседние линии параллельны, поэтому наклон и изгиб ищутся сразу для всех, а место каждой уточняется по её клеткам.
 */
export function findLaneLines(ground: Float32Array): LaneLine[] {
  const rows: { forward: number; values: Float32Array }[] = [];
  let all = 0;
  for (let r = Math.floor((VIEW.ahead - LOOK.to) / VIEW.cell); r <= (VIEW.ahead - LOOK.from) / VIEW.cell; r += LOOK.step) {
    all++;
    if (crossed(ground, r)) continue;
    rows.push({ forward: VIEW.ahead - (r + 0.5) * VIEW.cell, values: brightness(ground, r) });
  }
  if (rows.length < all * ACROSS.rows) return [];
  const spots = Math.round((WIDE * 2) / STEP) + 1;
  let best = { score: 0, slope: 0, bend: 0, line: new Float32Array(spots) };
  for (const slope of SLOPES) {
    for (const bend of BENDS) {
      const line = new Float32Array(spots);
      for (const { forward, values } of rows) {
        const shift = slope * forward + bend * forward ** 2 + VIEW.side - WIDE;
        for (let i = 0; i < spots; i++) {
          const c = Math.floor((shift + i * STEP) / VIEW.cell);
          if (c >= 0 && c < VIEW.cols) line[i] += values[c];
        }
      }
      // Чем острее пики, тем точнее угадан наклон. Без причины линии не наклоняем.
      let score = 0;
      for (const v of line) score += v * v;
      score *= 1 - Math.abs(slope) * 0.6 - Math.abs(bend) * 8;
      if (score > best.score) best = { score, slope, bend, line };
    }
  }

  const { slope, bend, line } = best;
  const found: LaneLine[] = [];
  const order = [...line.keys()].filter((i) => line[i] / rows.length > LEAST).sort((a, b) => line[b] - line[a]);
  for (const i of order) {
    const rough = { offset: i * STEP - WIDE, slope, bend };
    if (found.some((f) => Math.abs(f.offset - rough.offset) < 1.4)) continue;
    found.push(refine(rough, rows));
  }
  found.sort((a, b) => a.offset - b.offset);
  const right = found.findIndex((l) => l.offset > 0);
  return right > 0 && found[right].offset - found[right - 1].offset < NARROW ? [] : found;
}

/** Идёт ли разметка поперёк дороги: зебра или стоп-линия. */
function crossed(ground: Float32Array, row: number): boolean {
  const from = Math.round((VIEW.side - ACROSS.half) / VIEW.cell);
  const count = (ACROSS.half * 2) / VIEW.cell;
  let sum = 0;
  for (let c = from; c < from + count; c++) sum += ground[CELLS + row * VIEW.cols + c];
  return sum / count > ACROSS.share;
}

/** Насколько каждая клетка строки похожа на линию: разметка или место, где кончается асфальт. */
function brightness(ground: Float32Array, row: number): Float32Array {
  const { cols } = VIEW;
  const out = new Float32Array(cols);
  const at = row * cols;
  for (let c = 0; c < cols; c++) {
    const road = ground[at + c];
    const ends = road > 0.5 && ((c > 0 && ground[at + c - 1] < 0.5) || (c < cols - 1 && ground[at + c + 1] < 0.5));
    out[c] = Math.max(ground[CELLS + at + c], ends ? KERB : 0);
  }
  return out;
}

/** Уточняет место и наклон по центру яркости: так видно и доли клетки. Изгиб остаётся общим. */
function refine(rough: LaneLine, rows: readonly { forward: number; values: Float32Array }[]): LaneLine {
  let [n, sf, sr, sff, sfr] = [0, 0, 0, 0, 0];
  for (const { forward, values } of rows) {
    const middle = lineAt(rough, forward);
    for (let c = Math.max(Math.floor((middle - NEAR + VIEW.side) / VIEW.cell), 0); c <= Math.min((middle + NEAR + VIEW.side) / VIEW.cell, VIEW.cols - 1); c++) {
      const off = (c + 0.5) * VIEW.cell - VIEW.side - middle;
      const w = Math.abs(off) > NEAR || values[c] < 0.15 ? 0 : values[c];
      n += w;
      sf += w * forward;
      sr += w * off;
      sff += w * forward * forward;
      sfr += w * forward * off;
    }
  }
  if (n === 0) return rough;
  // Небольшая добавка к знаменателю: по короткому куску линии наклон почти не трогаем.
  const slope = (sfr - (sf * sr) / n) / (sff - (sf * sf) / n + 40);
  return { offset: rough.offset + (sr - slope * sf) / n, slope: rough.slope + slope, bend: rough.bend };
}
