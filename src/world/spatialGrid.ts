import { clamp } from '../core/math.ts';

/**
 * Равномерная сетка над прямоугольниками. Столкновения и лучи смотрят только
 * в соседние ячейки, поэтому их цена не зависит от размера города.
 */
export class SpatialGrid {
  /** По 4 числа на объект: minX, minY, maxX, maxY. */
  readonly bounds: Float32Array;
  /** По 2 числа на объект: низ и верх. null, если всё стоит на земле. */
  readonly levels: Float32Array | null;
  readonly cols: number;
  readonly rows: number;
  /** Объекты ячейки i лежат в cellItems[cellStart[i] .. cellStart[i + 1]). */
  readonly cellStart: Int32Array;
  readonly cellItems: Int32Array;
  private readonly originX: number;
  private readonly originY: number;
  private readonly cell: number;

  constructor(bounds: Float32Array, minX: number, minY: number, maxX: number, maxY: number, cell = 20, levels: Float32Array | null = null) {
    this.levels = levels;
    this.bounds = bounds;
    this.originX = minX;
    this.originY = minY;
    this.cell = cell;
    this.cols = Math.ceil((maxX - minX) / cell);
    this.rows = Math.ceil((maxY - minY) / cell);

    const start = new Int32Array(this.cols * this.rows + 1);
    this.forEachPlacement((c) => start[c + 1]++);
    for (let i = 1; i < start.length; i++) start[i] += start[i - 1];
    const cursor = start.slice();
    const items = new Int32Array(start[start.length - 1]);
    this.forEachPlacement((c, i) => (items[cursor[c]++] = i));
    this.cellStart = start;
    this.cellItems = items;
  }

  col(x: number): number {
    return clamp(Math.floor((x - this.originX) / this.cell), 0, this.cols - 1);
  }

  row(y: number): number {
    return clamp(Math.floor((y - this.originY) / this.cell), 0, this.rows - 1);
  }

  /** Расстояние до ближайшего объекта вдоль единичного вектора (dx, dy), не больше maxDist. */
  raycast(x: number, y: number, dx: number, dy: number, maxDist: number): number {
    const { cell, cols, rows, bounds, cellStart, cellItems } = this;
    let c = this.col(x);
    let r = this.row(y);
    const stepC = dx > 0 ? 1 : -1;
    const stepR = dy > 0 ? 1 : -1;
    const invX = 1 / dx;
    const invY = 1 / dy;
    const deltaX = Math.abs(cell * invX);
    const deltaY = Math.abs(cell * invY);
    let nextX = dx === 0 ? Infinity : (this.originX + (c + (dx > 0 ? 1 : 0)) * cell - x) * invX;
    let nextY = dy === 0 ? Infinity : (this.originY + (r + (dy > 0 ? 1 : 0)) * cell - y) * invY;
    let best = maxDist;

    for (;;) {
      const id = r * cols + c;
      for (let k = cellStart[id]; k < cellStart[id + 1]; k++) {
        const o = cellItems[k] * 4;
        let near = -Infinity;
        let far = Infinity;
        if (dx !== 0) {
          const a = (bounds[o] - x) * invX;
          const b = (bounds[o + 2] - x) * invX;
          near = Math.min(a, b);
          far = Math.max(a, b);
        } else if (x < bounds[o] || x > bounds[o + 2]) continue;
        if (dy !== 0) {
          const a = (bounds[o + 1] - y) * invY;
          const b = (bounds[o + 3] - y) * invY;
          near = Math.max(near, Math.min(a, b));
          far = Math.min(far, Math.max(a, b));
        } else if (y < bounds[o + 1] || y > bounds[o + 3]) continue;
        if (far >= Math.max(near, 0) && near < best) best = Math.max(near, 0);
      }
      const exit = Math.min(nextX, nextY);
      if (exit >= best) return best;
      if (nextX < nextY) {
        c += stepC;
        nextX += deltaX;
        if (c < 0 || c >= cols) return best;
      } else {
        r += stepR;
        nextY += deltaY;
        if (r < 0 || r >= rows) return best;
      }
    }
  }

  private forEachPlacement(fn: (cell: number, item: number) => void): void {
    const b = this.bounds;
    for (let i = 0; i < b.length / 4; i++) {
      const c1 = this.col(b[i * 4 + 2]);
      const r1 = this.row(b[i * 4 + 3]);
      for (let r = this.row(b[i * 4 + 1]); r <= r1; r++) {
        for (let c = this.col(b[i * 4]); c <= c1; c++) fn(r * this.cols + c, i);
      }
    }
  }
}
