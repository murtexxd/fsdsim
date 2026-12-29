import { DIR_X, DIR_Y, ROAD, type RoadNetwork } from './roadNetwork.ts';
import type { Parking } from './parking.ts';
import { JUNCTION, type Signals } from './signals.ts';

/** Прямоугольник краски на дороге: центр и размеры по x и y. */
export interface Mark {
  x: number;
  y: number;
  w: number;
  d: number;
  /** Поворот, рад. */
  turn?: number;
}

export function crosswalkStripes(roads: RoadNetwork, node?: number): Mark[] {
  const out: Mark[] = [];
  forEachArm(roads, node, (n, dir) => {
    if (roads.onHighway(n) || roads.isCorner(n)) return;
    for (let side = -4.2; side <= 4.21; side += 1.2) out.push(mark(roads, n, dir, JUNCTION.crosswalk, side, 2.4, 0.6));
  });
  return out;
}

/** Стоп-линии на въездах со светофором. */
export function stopLines(roads: RoadNetwork, signals: Signals, node?: number): Mark[] {
  const out: Mark[] = [];
  forEachArm(roads, node, (n, dir) => {
    // Въезжающие едут навстречу направлению dir, их полоса слева от него.
    if (signals.has(n)) out.push(mark(roads, n, dir, JUNCTION.stopLine, -ROAD.halfWidth / 2, 0.4, ROAD.laneWidth - 0.3));
  });
  return out;
}

/** Штрихи осевой линии на дорогах, выходящих из узла вправо и вниз. */
export function centerDashes(roads: RoadNetwork, node?: number): Mark[] {
  const out: Mark[] = [];
  forEachArm(roads, node, (n, dir) => {
    if (dir > 1 || !roads.hasRoad(n, dir) || roads.isHighway(n * 4 + dir)) return; // каждый участок учитываем один раз
    const lane = n * 4 + dir;
    const end = roads.pitch - roads.inset(roads.laneEnd(lane)) - 1;
    for (let d = roads.inset(n) + 2.25; d <= end; d += 6) {
      if (roads.isCurved(lane)) out.push(dash(roads.axisAt(lane, d)));
      else out.push(mark(roads, n, dir, d, 0, 2.5, 0.16));
    }
  });
  for (let n = node ?? 0; n < (node === undefined ? roads.nodeCount : node + 1); n++) {
    if (!roads.isCorner(n)) continue;
    const line = roads.axisLines(n).at(-1)!;
    let left = 1;
    for (let i = 1; i < line.length; i++) {
      const a = line[i - 1];
      const b = line[i];
      const length = Math.hypot(b.x - a.x, b.y - a.y);
      while (left <= length) {
        const t = left / length;
        out.push(dash({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, heading: a.heading + (b.heading - a.heading) * t }));
        left += 6;
      }
      left -= length;
    }
  }
  return out;
}

/** Линии между парковочными местами. */
export function parkingLines(parking: Parking): Mark[] {
  return parking.bays.flatMap((b) => b?.marks ?? []);
}

function forEachArm(roads: RoadNetwork, node: number | undefined, fn: (node: number, dir: number) => void): void {
  for (let n = node ?? 0; n < (node === undefined ? roads.nodeCount : node + 1); n++) {
    for (let dir = 0; dir < 4; dir++) if (roads.hasArm(n, dir)) fn(n, dir);
  }
}

function dash({ x, y, heading }: { x: number; y: number; heading: number }): Mark {
  return { x, y, w: 2.5, d: 0.16, turn: heading };
}

function mark(roads: RoadNetwork, n: number, dir: number, along: number, side: number, len: number, width: number): Mark {
  const vertical = dir % 2 === 1;
  return {
    x: roads.nodeX(n) + DIR_X[dir] * along - DIR_Y[dir] * side,
    y: roads.nodeY(n) + DIR_Y[dir] * along + DIR_X[dir] * side,
    w: vertical ? width : len,
    d: vertical ? len : width,
  };
}
