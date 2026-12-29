import type { SpatialGrid } from '../world/spatialGrid.ts';
import { clamp } from './math.ts';
import type { Vehicle } from './vehicle.ts';

const axis = new Float64Array(8);

/**
 * Выталкивает машину из препятствий и гасит скорость.
 * Возвращает силу удара (м/с вдоль нормали) или 0, если касания не было.
 */
export function resolveCollisions(vehicle: Vehicle, grid: SpatialGrid): number {
  const hl = vehicle.params.length / 2;
  const hw = vehicle.params.width / 2;
  const radius = Math.hypot(hl, hw);
  const { bounds, levels, cellStart, cellItems } = grid;

  const c0 = grid.col(vehicle.x - radius);
  const c1 = grid.col(vehicle.x + radius);
  const r0 = grid.row(vehicle.y - radius);
  const r1 = grid.row(vehicle.y + radius);

  const cos = Math.cos(vehicle.heading);
  const sin = Math.sin(vehicle.heading);
  axis.set([1, 0, 0, 1, cos, sin, -sin, cos]);
  let impact = 0;

  for (let r = r0; r <= r1; r++) {
    for (let c = c0; c <= c1; c++) {
      const cell = r * grid.cols + c;
      for (let k = cellStart[cell]; k < cellStart[cell + 1]; k++) {
        const item = cellItems[k];
        // Ограждение моста не мешает тем, кто едет под ним, и наоборот.
        if (levels && (vehicle.z + 1.5 < levels[item * 2] || vehicle.z + 0.3 > levels[item * 2 + 1])) continue;
        const o = item * 4;
        const hx = (bounds[o + 2] - bounds[o]) / 2;
        const hy = (bounds[o + 3] - bounds[o + 1]) / 2;
        const dx = vehicle.x - (bounds[o] + hx);
        const dy = vehicle.y - (bounds[o + 1] + hy);

        // Теорема о разделяющей оси: 2 оси мира + 2 оси машины.
        let depth = Infinity;
        let nx = 0;
        let ny = 0;
        for (let a = 0; a < 8; a += 2) {
          const ax = axis[a];
          const ay = axis[a + 1];
          const dist = dx * ax + dy * ay;
          const carR = hl * Math.abs(cos * ax + sin * ay) + hw * Math.abs(-sin * ax + cos * ay);
          const boxR = hx * Math.abs(ax) + hy * Math.abs(ay);
          const overlap = carR + boxR - Math.abs(dist);
          if (overlap <= 0) {
            depth = 0;
            break;
          }
          if (overlap < depth) {
            depth = overlap;
            const s = dist < 0 ? -1 : 1;
            nx = ax * s;
            ny = ay * s;
          }
        }
        if (depth === 0) continue;

        vehicle.x += nx * depth;
        vehicle.y += ny * depth;
        impact = Math.max(impact, bounce(vehicle, null, nx, ny, clamp(vehicle.x, bounds[o], bounds[o + 2]), clamp(vehicle.y, bounds[o + 1], bounds[o + 3])));
      }
    }
  }
  return impact;
}

/** Доля скорости, с которой машина отскакивает, и трение кузова о препятствие. */
const RESTITUTION = 0.12;
const SCRAPE = 0.15;

/**
 * Удар машины о препятствие или о другую машину. Нормаль смотрит от препятствия к машине a.
 * Удар не по центру ещё и закручивает. Возвращает скорость сближения, м/с.
 */
export function bounce(a: Vehicle, b: Vehicle | null, nx: number, ny: number, x: number, y: number): number {
  // Точка касания не может быть дальше кузова.
  const reach = a.params.length / 2;
  const px = a.x + clamp(x - a.x, -reach, reach);
  const py = a.y + clamp(y - a.y, -reach, reach);
  const va = a.velocityAt(px, py);
  const vb = b ? b.velocityAt(px, py) : { x: 0, y: 0 };
  const into = -((va.x - vb.x) * nx + (va.y - vb.y) * ny);
  if (into <= 0) return 0;
  const heft = (v: Vehicle, ux: number, uy: number) => 1 / v.params.mass + ((px - v.x) * uy - (py - v.y) * ux) ** 2 / v.params.inertia;
  const j = ((1 + (into > 1 ? RESTITUTION : 0)) * into) / (heft(a, nx, ny) + (b ? heft(b, nx, ny) : 0));
  const along = -(va.x - vb.x) * ny + (va.y - vb.y) * nx;
  const rub = clamp(-along / (heft(a, -ny, nx) + (b ? heft(b, -ny, nx) : 0)), -SCRAPE * j, SCRAPE * j);
  const jx = nx * j - ny * rub;
  const jy = ny * j + nx * rub;
  a.push(jx, jy, px, py);
  b?.push(-jx, -jy, px, py);
  return into;
}
