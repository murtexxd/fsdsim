import { wrapAngle } from '../core/math.ts';
import { reedsShepp, type Piece } from './reedsShepp.ts';
import type { Rear, Space } from './space.ts';

/** Точка пути: положение задней оси, кривизна (1/м) и передача, с которой в неё приезжают. */
export interface PathPoint extends Rear {
  curvature: number;
  gear: 1 | -1;
}

/** Радиус поворота с запасом: предельный у машины 3,8 м. */
const RADIUS = 4.4;
const STEP = 0.7;
const SAMPLE = 0.1;
const MARGIN = 0.15;
const CELL = 0.35;
const ANGLES = 48;
const MAX_NODES = 9000;
/** Смена передачи стоит как столько метров пути. */
const GEAR_COST = 4;
const REVERSE_COST = 1.15;

interface Node extends Rear {
  cost: number;
  rank: number;
  gear: number;
  parent: Node | null;
  piece: Piece | null;
}

/**
 * Ищет путь из тесного места в открытое (Hybrid A*). Машина ездит вперёд и назад по одним и тем же
 * дугам, поэтому заезд на парковку это тот же путь наоборот, а искать наружу намного быстрее.
 */
export function planPath(space: Space, tight: Rear, open: Rear): PathPoint[] | null {
  if (!space.fits(tight, 0) || !space.fits(open, 0)) return null;
  const heap = new Heap();
  const seen = new Set<number>();
  const guess = (n: Rear) => Math.hypot(n.x - open.x, n.y - open.y) + RADIUS * 0.5 * Math.abs(wrapAngle(open.heading - n.heading));
  heap.push({ ...tight, cost: 0, rank: guess(tight), gear: 0, parent: null, piece: null });
  let best: { node: Node; pieces: Piece[]; cost: number } | null = null;

  for (let count = 0; count < MAX_NODES; count++) {
    const node = heap.pop();
    if (!node || (best && node.rank >= best.cost)) break;
    const key = cellOf(node, tight);
    if (seen.has(key)) continue;
    seen.add(key);

    if (count % 4 === 0 || guess(node) < 8) {
      const shot = connect(space, node, open, best ? best.cost - node.cost : Infinity);
      if (shot) best = { node, pieces: shot.pieces, cost: node.cost + shot.cost };
    }
    for (const gear of [1, -1]) {
      for (const turn of [-1, 0, 1] as const) {
        const piece = { length: gear * STEP, turn };
        const next = advance(node, piece.length, turn / RADIUS);
        if (seen.has(cellOf(next, tight)) || !clear(space, node, piece)) continue;
        const cost = node.cost + pieceCost(piece, node.gear) + (node.piece && node.piece.turn !== turn ? 0.3 : 0);
        heap.push({ ...next, cost, rank: cost + guess(next), gear, parent: node, piece });
      }
    }
  }
  if (!best) return null;

  const pieces = [...best.pieces];
  for (let n: Node | null = best.node; n?.piece; n = n.parent) pieces.unshift(n.piece);
  return trace(tight, pieces);
}

/** Тот же путь в обратную сторону. */
export function reversePath(path: PathPoint[]): PathPoint[] {
  return path
    .map((p, i) => {
      // Точка хранит, как в неё приехали, а при обратном ходе это участок после неё.
      const from = path[Math.min(i + 1, path.length - 1)];
      return { ...p, curvature: from.curvature, gear: -from.gear as 1 | -1 };
    })
    .reverse();
}

function connect(space: Space, from: Node, to: Rear, limit: number): { pieces: Piece[]; cost: number } | null {
  const cos = Math.cos(from.heading);
  const sin = Math.sin(from.heading);
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const options = reedsShepp(dx * cos + dy * sin, dy * cos - dx * sin, wrapAngle(to.heading - from.heading), RADIUS)
    .map((pieces) => {
      let gear = from.gear;
      let cost = 0;
      for (const p of pieces) {
        if (Math.abs(p.length) < 1e-3) continue;
        cost += pieceCost(p, gear);
        gear = Math.sign(p.length);
      }
      return { pieces: pieces.filter((p) => Math.abs(p.length) >= 1e-3), cost };
    })
    .filter((o) => o.cost < limit)
    .sort((a, b) => a.cost - b.cost);
  return options.find(({ pieces }) => {
    let at: Rear = from;
    return pieces.every((p) => {
      const ok = clear(space, at, p);
      at = advance(at, p.length, p.turn / RADIUS);
      return ok;
    });
  }) ?? null;
}

function pieceCost(p: Piece, gearBefore: number): number {
  const gear = Math.sign(p.length);
  return Math.abs(p.length) * (gear < 0 ? REVERSE_COST : 1) + (gearBefore !== 0 && gear !== gearBefore ? GEAR_COST : 0);
}

function clear(space: Space, from: Rear, { length, turn }: Piece): boolean {
  const n = Math.max(Math.ceil(Math.abs(length) / 0.35), 1);
  for (let i = 1; i <= n; i++) if (!space.fits(advance(from, (length * i) / n, turn / RADIUS), MARGIN)) return false;
  return true;
}

function advance({ x, y, heading }: Rear, length: number, curvature: number): Rear {
  if (curvature === 0) return { x: x + Math.cos(heading) * length, y: y + Math.sin(heading) * length, heading };
  const next = heading + length * curvature;
  return {
    x: x + (Math.sin(next) - Math.sin(heading)) / curvature,
    y: y - (Math.cos(next) - Math.cos(heading)) / curvature,
    heading: next,
  };
}

function trace(from: Rear, pieces: Piece[]): PathPoint[] {
  const gearOf = (p: Piece) => (p.length < 0 ? -1 : 1);
  const out: PathPoint[] = [{ ...from, curvature: pieces.length ? pieces[0].turn / RADIUS : 0, gear: pieces.length ? gearOf(pieces[0]) : 1 }];
  let at = from;
  for (const p of pieces) {
    const n = Math.max(Math.round(Math.abs(p.length) / SAMPLE), 1);
    for (let i = 1; i <= n; i++) {
      out.push({ ...advance(at, (p.length * i) / n, p.turn / RADIUS), curvature: p.turn / RADIUS, gear: gearOf(p) });
    }
    at = advance(at, p.length, p.turn / RADIUS);
  }
  return out;
}

function cellOf(p: Rear, origin: Rear): number {
  const x = Math.round((p.x - origin.x) / CELL) + 500;
  const y = Math.round((p.y - origin.y) / CELL) + 500;
  const a = (Math.round((p.heading / (Math.PI * 2)) * ANGLES) % ANGLES) + ANGLES;
  return (x * 1000 + y) * 100 + (a % ANGLES);
}

/** Очередь, из которой первым выходит узел с наименьшим rank. */
class Heap {
  private readonly items: Node[] = [];

  push(node: Node): void {
    const { items } = this;
    let i = items.length;
    items.push(node);
    while (i > 0) {
      const up = (i - 1) >> 1;
      if (items[up].rank <= node.rank) break;
      items[i] = items[up];
      i = up;
    }
    items[i] = node;
  }

  pop(): Node | undefined {
    const { items } = this;
    const top = items[0];
    const last = items.pop();
    if (!last || items.length === 0) return top;
    let i = 0;
    for (;;) {
      let child = i * 2 + 1;
      if (child >= items.length) break;
      if (child + 1 < items.length && items[child + 1].rank < items[child].rank) child++;
      if (items[child].rank >= last.rank) break;
      items[i] = items[child];
      i = child;
    }
    items[i] = last;
    return top;
  }
}
