import { Rng } from '../core/math.ts';
import { PARKED, Parking } from './parking.ts';
import { HIGHWAY, type Highway } from './highway.ts';
import { ROAD, RoadNetwork } from './roadNetwork.ts';
import { Signals } from './signals.ts';
import { SpatialGrid } from './spatialGrid.ts';

export type ObstacleKind = 'building' | 'tree' | 'wall' | 'pole' | 'parked' | 'barrier';

export interface Obstacle {
  kind: ObstacleKind;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  height: number;
  /** Случайное число [0, 1) для выбора цвета. */
  tint: number;
}

export interface Block {
  x: number;
  y: number;
  park: boolean;
  /** Угловой квартал, который срезает дуга шоссе: здесь только газон. */
  cut: boolean;
  /** Через квартал проходит дуга или диагональ: тротуаров по кругу нет, пешеходы сюда не ходят. */
  crossed: boolean;
}

export interface CityOptions {
  seed: number;
  /** Число кварталов по стороне. */
  size: number;
  pitch: number;
  /** Доля убранных дорог. */
  prune: number;
  parkChance: number;
  /** Кольцевое шоссе вместо крайних улиц. */
  highway: boolean;
  /** Кроме прямых улиц есть дуги, змейки и диагонали. */
  curves: boolean;
}

export const DEFAULT_CITY: CityOptions = { seed: 1, size: 7, pitch: 70, prune: 0.12, parkChance: 0.12, highway: false, curves: false };

/** Полоса газона за крайней дорогой, м. */
const RIM = 12;
/** Доля изогнутых улиц. */
const BENDS = 0.55;
const LOTS = 3;
const SETBACK = 4;
/** Дома занимают не больше 3/4 участка: в проходы между ними машина должна помещаться, иначе её там заклинит. */
const LOT_FILL = [0.55, 0.75] as const;

/** Неизменяемый город. Один экземпляр можно делить между любым числом симуляций. */
export interface City {
  options: CityOptions;
  roads: RoadNetwork;
  signals: Signals;
  obstacles: Obstacle[];
  grid: SpatialGrid;
  /** То же без стоящих машин: они ниже камер и почти не закрывают обзор. */
  sight: SpatialGrid;
  parking: Parking;
  /** Дорога или парковка. */
  isPaved(x: number, y: number): boolean;
  /** Центры кварталов; сторона квартала blockSize. */
  blocks: Block[];
  blockSize: number;
  /** Габариты внутри стен. */
  min: number;
  max: number;
}

export function generateCity(overrides: Partial<CityOptions> = {}): City {
  const options = { ...DEFAULT_CITY, ...overrides };
  const { size, pitch } = options;
  const rng = new Rng(options.seed);
  const roads = new RoadNetwork(size + 1, size + 1, pitch);
  if (options.highway) roads.addHighway();
  // Свой генератор: без изгибов город с тем же номером остаётся прежним.
  const curveRng = new Rng(options.seed ^ 0x2c1b3c6d);
  if (options.curves) roads.addCorners(curveRng);
  roads.prune(options.prune, rng);
  if (options.curves) roads.addBends(BENDS, curveRng);

  const blockSize = pitch - ROAD.halfWidth * 2;
  const obstacles: Obstacle[] = [];
  const blocks: Block[] = [];
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      const block = { x: (c + 0.5) * pitch, y: (r + 0.5) * pitch, park: rng.chance(options.parkChance), cut: options.highway && r % (size - 1) === 0 && c % (size - 1) === 0, crossed: roads.crosses(c, r) };
      blocks.push(block);
      if (block.cut) continue;
      if (block.park) addTrees(obstacles, block, blockSize, rng);
      else addBuildings(obstacles, block, blockSize, rng);
    }
  }

  if (options.curves) {
    const kept = clearRoads(obstacles, roads);
    obstacles.length = 0;
    for (const o of kept) obstacles.push(o);
    for (const block of blocks) if (block.crossed) addVerge(obstacles, block, blockSize, roads, curveRng);
  }

  const edge = options.highway ? HIGHWAY.shift + HIGHWAY.halfWidth : ROAD.halfWidth;
  const min = -edge - RIM;
  const max = size * pitch + edge + RIM;
  if (roads.highway) addRoadside(obstacles, roads.highway, rng);
  addWalls(obstacles, min, max);
  const signals = new Signals(roads);
  addPoles(obstacles, signals, roads.nodeCount);

  const gridOf = (items: Obstacle[]) => {
    const bounds = new Float32Array(items.length * 4);
    items.forEach((o, i) => bounds.set([o.minX, o.minY, o.maxX, o.maxY], i * 4));
    return new SpatialGrid(bounds, min - 1, min - 1, max + 1, max + 1);
  };
  const sight = gridOf(obstacles);
  const parking = new Parking(roads, size, options.seed);
  addParkedCars(obstacles, parking);
  if (roads.highway) addRails(obstacles, roads.highway);
  const grid = gridOf(obstacles);
  const isPaved = (x: number, y: number) => roads.isOnRoad(x, y) || parking.contains(x, y);
  return { options, roads, signals, obstacles, grid, sight, parking, isPaved, blocks, blockSize, min, max };
}

function addBuildings(out: Obstacle[], block: Block, blockSize: number, rng: Rng): void {
  const usable = blockSize - SETBACK * 2;
  const lot = usable / LOTS;
  for (let i = 0; i < LOTS * LOTS; i++) {
    if (rng.chance(0.1)) continue;
    const w = rng.range(...LOT_FILL) * lot;
    const d = rng.range(...LOT_FILL) * lot;
    const x = block.x - usable / 2 + ((i % LOTS) + 0.5) * lot;
    const y = block.y - usable / 2 + (Math.floor(i / LOTS) + 0.5) * lot;
    out.push({
      kind: 'building',
      ...box(x, y, w, d),
      height: rng.chance(0.15) ? rng.range(26, 45) : rng.range(6, 20),
      tint: rng.next(),
    });
  }
}

/** От оси изогнутой дороги до стены дома: полотно и тротуар. */
const HOUSE_GAP = ROAD.halfWidth + 3.4;

/** Дома на пути изогнутых дорог уменьшает и отодвигает, а если не помещаются, убирает вместе с деревьями. */
function clearRoads(items: Obstacle[], roads: RoadNetwork): Obstacle[] {
  const fits = (o: Obstacle, gap: number) => {
    const nx = Math.max(Math.ceil((o.maxX - o.minX) / 2), 1);
    const ny = Math.max(Math.ceil((o.maxY - o.minY) / 2), 1);
    for (let i = 0; i <= nx; i++) {
      for (let j = 0; j <= ny; j++) {
        if (roads.curveDistance(o.minX + ((o.maxX - o.minX) * i) / nx, o.minY + ((o.maxY - o.minY) * j) / ny) < gap) return false;
      }
    }
    return true;
  };
  return items.flatMap((o) => {
    if (o.kind === 'tree') return fits(o, HOUSE_GAP) ? [o] : [];
    for (const scale of [1, 0.85, 0.7]) {
      const w = (o.maxX - o.minX) * scale;
      const d = (o.maxY - o.minY) * scale;
      const x = (o.minX + o.maxX) / 2;
      const y = (o.minY + o.maxY) / 2;
      // Сдвигать дальше нельзя: между домами должна проходить машина.
      for (const [dx, dy] of [[0, 0], [1.8, 0], [-1.8, 0], [0, 1.8], [0, -1.8]]) {
        const moved = { ...o, ...box(x + dx * (1.2 - scale), y + dy * (1.2 - scale), w, d) };
        if (fits(moved, HOUSE_GAP)) return [moved];
      }
    }
    return [];
  });
}

/** Деревья на месте домов, которые убрала диагональ. */
function addVerge(out: Obstacle[], block: Block, blockSize: number, roads: RoadNetwork, rng: Rng): void {
  const half = blockSize / 2 - 7; // ближе к краю бывают парковки
  const near = out.filter((o) => Math.abs((o.minX + o.maxX) / 2 - block.x) < blockSize && Math.abs((o.minY + o.maxY) / 2 - block.y) < blockSize);
  for (let i = 0; i < 26; i++) {
    const x = block.x + rng.range(-half, half);
    const y = block.y + rng.range(-half, half);
    const height = rng.range(4, 8);
    const tint = rng.next();
    if (roads.curveDistance(x, y) < HOUSE_GAP + 0.6 || near.some((o) => x > o.minX - 3.5 && x < o.maxX + 3.5 && y > o.minY - 3.5 && y < o.maxY + 3.5)) continue;
    const tree: Obstacle = { kind: 'tree', ...box(x, y, 0.8, 0.8), height, tint };
    near.push(tree);
    out.push(tree);
  }
}

function addTrees(out: Obstacle[], block: Block, blockSize: number, rng: Rng): void {
  const cells = 5;
  const cell = (blockSize - SETBACK * 2) / cells;
  for (let i = 0; i < cells * cells; i++) {
    if (rng.chance(0.35)) continue;
    const x = block.x + ((i % cells) - (cells - 1) / 2 + rng.range(-0.3, 0.3)) * cell;
    const y = block.y + (Math.floor(i / cells) - (cells - 1) / 2 + rng.range(-0.3, 0.3)) * cell;
    out.push({ kind: 'tree', ...box(x, y, 0.8, 0.8), height: rng.range(4, 8), tint: rng.next() });
  }
}

/** Деревья за шоссе и на срезанных углах города. */
function addRoadside(out: Obstacle[], highway: Highway, rng: Rng): void {
  const tree = (s: number, d: number) => {
    const { x, y } = highway.pointAt(s, d);
    out.push({ kind: 'tree', ...box(x, y, 0.8, 0.8), height: rng.range(5, 10), tint: rng.next() });
  };
  for (let s = 0; s < highway.length; s += rng.range(5, 13)) tree(s, rng.range(13, 18));
  for (let q = 0; q < 4; q++) {
    for (let i = 0; i < 14; i++) tree(((q + 1) * highway.length) / 4 - rng.range(8, 85), -rng.range(14, 30));
  }
}

function addRails(out: Obstacle[], highway: Highway): void {
  for (const { x, y, heading, length } of highway.rails) {
    const w = Math.abs(Math.cos(heading)) * length + 0.25;
    const d = Math.abs(Math.sin(heading)) * length + 0.25;
    // На дуге прямоугольник по осям шире самого ограждения, поэтому берём несколько маленьких.
    const parts = Math.min(w, d) > 0.4 ? 5 : 1;
    for (let i = 0; i < parts; i++) {
      const a = parts === 1 ? 0 : ((i + 0.5) / parts - 0.5) * length;
      const size = parts === 1 ? ([w, d] as const) : ([0.4, 0.4] as const);
      out.push({ kind: 'barrier', ...box(x + Math.cos(heading) * a, y + Math.sin(heading) * a, ...size), height: 0.8, tint: 0 });
    }
  }
}

function addWalls(out: Obstacle[], min: number, max: number): void {
  const mid = (min + max) / 2;
  const len = max - min;
  const rects: [number, number, number, number][] = [
    [mid, min, len, 1],
    [mid, max, len, 1],
    [min, mid, 1, len],
    [max, mid, 1, len],
  ];
  for (const [x, y, w, d] of rects) out.push({ kind: 'wall', ...box(x, y, w, d), height: 1.4, tint: 0 });
}

function addPoles(out: Obstacle[], signals: Signals, nodes: number): void {
  for (let n = 0; n < nodes; n++) {
    const placed = new Set<string>();
    for (const { x, y } of signals.heads(n)) {
      const key = `${x},${y}`;
      if (placed.has(key)) continue;
      placed.add(key);
      out.push({ kind: 'pole', ...box(x, y, 0.25, 0.25), height: 4.4, tint: 0 });
    }
  }
}

function addParkedCars(out: Obstacle[], parking: Parking): void {
  for (const bay of parking.bays) {
    for (const { car } of bay?.slots ?? []) {
      if (!car) continue;
      const { length, width } = PARKED;
      const size = car.dir % 2 === 0 ? ([length, width] as const) : ([width, length] as const);
      out.push({ kind: 'parked', ...box(car.x, car.y, ...size), height: 1.35, tint: car.tint });
    }
  }
}

function box(x: number, y: number, w: number, d: number) {
  return { minX: x - w / 2, minY: y - d / 2, maxX: x + w / 2, maxY: y + d / 2 };
}
