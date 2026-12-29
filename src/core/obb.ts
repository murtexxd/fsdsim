import type { Vehicle } from './vehicle.ts';

/** Проекции кузова на его собственные оси: along вперёд, side вправо. */
export function toLocal(v: Vehicle, x: number, y: number, out: { along: number; side: number }): void {
  const cos = Math.cos(v.heading);
  const sin = Math.sin(v.heading);
  const dx = x - v.x;
  const dy = y - v.y;
  out.along = dx * cos + dy * sin;
  out.side = dy * cos - dx * sin;
}

/** Кратчайший вектор, выталкивающий a из b, или null, если машины не касаются. */
export function vehicleOverlap(a: Vehicle, b: Vehicle): { nx: number; ny: number; depth: number } | null {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  if (dx * dx + dy * dy > 36) return null;
  let best = { nx: 0, ny: 0, depth: Infinity };
  for (const angle of [a.heading, a.heading + Math.PI / 2, b.heading, b.heading + Math.PI / 2]) {
    const ax = Math.cos(angle);
    const ay = Math.sin(angle);
    const dist = dx * ax + dy * ay;
    const depth = radius(a, ax, ay) + radius(b, ax, ay) - Math.abs(dist);
    if (depth <= 0) return null;
    if (depth < best.depth) {
      const s = dist < 0 ? -1 : 1;
      best = { nx: ax * s, ny: ay * s, depth };
    }
  }
  return best;
}

function radius(v: Vehicle, ax: number, ay: number): number {
  const cos = Math.cos(v.heading);
  const sin = Math.sin(v.heading);
  return (v.params.length * Math.abs(cos * ax + sin * ay) + v.params.width * Math.abs(cos * ay - sin * ax)) / 2;
}
