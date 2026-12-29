import type { City } from './city.ts';
import type { Bay } from './parking.ts';
import { DIR_X, DIR_Y, ROAD } from './roadNetwork.ts';

type Point = { x: number; y: number };

/** Кварталы, которых касаются изогнутые дороги, и треугольники, отрезанные плавными углами. Координаты города. */
export interface CurvedLand {
  /** Плита тротуара до самого бордюра. */
  slab: Point[];
  /** Двор или газон внутри неё. */
  yard: Point[];
  green: boolean;
}

/** Ширина тротуара и отступы двора от парковки, м. */
export const WALK = { width: 3, bayDepth: 1.5, baySide: 1.2 } as const;

const cache = new WeakMap<City, { land: CurvedLand[]; curved: Set<number> }>();

/** curved: номера кварталов, которые нельзя нарисовать обычным прямоугольником. */
export function curvedLand(city: City): { land: CurvedLand[]; curved: Set<number> } {
  const known = cache.get(city);
  if (known) return known;
  const { roads, blocks } = city;
  const { size } = city.options;
  const land: CurvedLand[] = [];
  const curved = new Set<number>();
  blocks.forEach((block, i) => {
    const col = i % size;
    const row = Math.floor(i / size);
    const bent = [0, 1, 2, 3].some((dir) => {
      const lane = sideLane(city, col, row, dir);
      return roads.hasRoad(lane >> 2, dir) && roads.isBent(lane);
    });
    if (block.cut || (!bent && !block.crossed)) return;
    curved.add(i);
    land.push({
      slab: outline(city, col, row, 0, ROAD.cornerRadius),
      yard: outline(city, col, row, WALK.width, 0),
      green: block.park || block.crossed,
    });
  });
  for (let n = 0; n < roads.nodeCount; n++) {
    if (!roads.isCorner(n)) continue;
    const tip = roads.cornerTip(n, -ROAD.halfWidth);
    const lane = roads.cornerEntry(n);
    const inside = roads.cornerPath(lane, ROAD.halfWidth + WALK.width).filter((p) => roads.cornerDepth(n, p.x, p.y) > -ROAD.halfWidth);
    land.push({ slab: [...roads.cornerPath(lane, ROAD.halfWidth), tip], yard: [...inside, tip], green: true });
  }
  // Крайние улицы гнутся внутрь города: снаружи под ними остаётся прямой асфальт, его тоже надо закрыть.
  for (let n = 0; n < roads.nodeCount; n++) {
    for (const dir of [0, 1]) {
      const lane = n * 4 + dir;
      if (!roads.hasRoad(n, dir) || !roads.isBent(lane)) continue;
      const line = dir === 0 ? Math.floor(n / roads.cols) : n % roads.cols;
      if (line !== 0 && line !== roads.cols - 1) continue;
      const out = (line === 0) === (dir === 0) ? -1 : 1;
      const edge = (away: number) => {
        const points: Point[] = [];
        for (let a = ROAD.turnInset + 2; a <= roads.pitch - ROAD.turnInset - 2; a += 1) {
          const p = roads.axisAt(lane, a);
          if (Math.abs(roads.shiftAt(lane, a).side) < away - ROAD.halfWidth) continue;
          points.push({ x: p.x - Math.sin(p.heading) * away * out, y: p.y + Math.cos(p.heading) * away * out });
        }
        return points;
      };
      land.push({ slab: edge(ROAD.halfWidth), yard: edge(ROAD.halfWidth + WALK.width), green: true });
    }
  }
  const made = { land, curved };
  cache.set(city, made);
  return made;
}

/** Полоса, справа от которой лежит сторона квартала. */
function sideLane({ roads }: City, col: number, row: number, dir: number): number {
  return roads.node(col + (dir === 1 || dir === 2 ? 1 : 0), row + (dir > 1 ? 1 : 0)) * 4 + dir;
}

/** Контур квартала по часовой стрелке, отступив inset от бордюра. */
function outline(city: City, col: number, row: number, inset: number, radius: number): Point[] {
  const { roads, parking } = city;
  const { pitch } = city.options;
  const half = city.blockSize / 2;
  const cx = (col + 0.5) * pitch;
  const cy = (row + 0.5) * pitch;
  const out: Point[] = [];
  const away = ROAD.halfWidth + inset;
  const lanes = [0, 1, 2, 3].map((dir) => sideLane(city, col, row, dir));
  /** Срезан ли угол в конце стороны dir. */
  const cutAfter = (dir: number) => {
    const next = lanes[(dir + 1) % 4];
    return roads.isCorner(next >> 2) && roads.hasRoad(lanes[dir] >> 2, dir) && roads.hasRoad(next >> 2, next & 3);
  };
  for (let dir = 0; dir < 4; dir++) {
    const inward = (dir + 1) % 4;
    const add = (along: number, deep: number) =>
      out.push({ x: cx + DIR_X[dir] * along - DIR_X[inward] * (half - deep), y: cy + DIR_Y[dir] * along - DIR_Y[inward] * (half - deep) });
    const end = half - inset - radius;
    if (!cutAfter((dir + 3) % 4)) add(-end, inset);
    if (roads.hasRoad(lanes[dir] >> 2, dir) && roads.isBent(lanes[dir])) {
      for (let a = ROAD.turnInset + 2; a <= pitch - ROAD.turnInset - 2; a += 1.5) {
        const p = roads.axisAt(lanes[dir], a);
        out.push({ x: p.x - Math.sin(p.heading) * away, y: p.y + Math.cos(p.heading) * away });
      }
    }
    const bay: Bay | null = parking.bay(col, row, dir);
    if (bay) {
      const side = bay.half + (inset > 0 ? WALK.baySide : 0);
      const deep = bay.depth + (inset > 0 ? WALK.bayDepth : 0);
      add(-side, inset);
      add(-side, deep);
      add(side, deep);
      add(side, inset);
    }
    if (cutAfter(dir)) {
      out.push(...roads.cornerPath(lanes[dir], away));
      continue;
    }
    add(end, inset);
    for (let k = 1; k < 6 && radius > 0; k++) {
      const a = (k / 6) * (Math.PI / 2);
      add(end + radius * Math.sin(a), inset + radius * (1 - Math.cos(a)));
    }
  }
  return out;
}
