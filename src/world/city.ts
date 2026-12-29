import { Rng } from '../core/math.ts';
import { PARKED, Parking } from './parking.ts';
import type { Country } from './country.ts';
import { HIGHWAY, type Highway } from './highway.ts';
import { ROAD, RoadNetwork } from './roadNetwork.ts';
import { Signals } from './signals.ts';
import { SpatialGrid } from './spatialGrid.ts';

export type ObstacleKind = 'building' | 'tree' | 'wall' | 'pole' | 'parked' | 'barrier';

export interface Obstacle {
  kind: ObstacleKind;
  /** На какой высоте стоит, м. */
  base?: number;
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
  /** Загород к востоку: автобан, две Landstraßen и развязки. */
  country: boolean;
}

export const DEFAULT_CITY: CityOptions = { seed: 1, size: 7, pitch: 70, prune: 0.12, parkChance: 0.12, highway: false, curves: false, country: false };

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
  /** Габариты самого города. */
  min: number;
  max: number;
  /** Габариты всего мира внутри стен, вместе с загородом. */
  world: World;
}

export interface World {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export function generateCity(overrides: Partial<CityOptions> = {}): City {
  const options = { ...DEFAULT_CITY, ...overrides };
  const { size, pitch } = options;
  const rng = new Rng(options.seed);
  const roads = new RoadNetwork(size + 1, size + 1, pitch);
  if (options.highway) roads.addHighway();
  if (options.country) roads.addCountry();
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
  const { country } = roads;
  const world: World = { minX: min, minY: min, maxX: max, maxY: max };
  if (country) {
    world.minY = Math.min(min, country.bounds.minY);
    world.maxX = country.bounds.maxX;
    world.maxY = Math.max(max, country.bounds.maxY);
    const clear = obstacles.filter((o) => country.clearance((o.minX + o.maxX) / 2, (o.minY + o.maxY) / 2) > (o.kind === 'tree' ? 1.5 : 4));
    obstacles.length = 0;
    for (const o of clear) obstacles.push(o);
    addCountryside(obstacles, country, max, new Rng(options.seed ^ 0x51ab7e));
  }
  addWalls(obstacles, world);
  const signals = new Signals(roads);
  addPoles(obstacles, signals, roads.nodeCount);

  const gridOf = (items: Obstacle[]) => {
    const bounds = new Float32Array(items.length * 4);
    const levels = country && new Float32Array(items.length * 2);
    items.forEach((o, i) => {
      bounds.set([o.minX, o.minY, o.maxX, o.maxY], i * 4);
      levels?.set([o.base ?? 0, (o.base ?? 0) + o.height], i * 2);
    });
    return new SpatialGrid(bounds, world.minX - 1, world.minY - 1, world.maxX + 1, world.maxY + 1, 20, levels);
  };
  const sight = gridOf(obstacles);
  const parking = new Parking(roads, size, options.seed);
  addParkedCars(obstacles, parking);
  if (roads.highway) addRails(obstacles, roads.highway);
  if (country) addCountryRails(obstacles, country);
  const grid = gridOf(obstacles);
  const isPaved = (x: number, y: number) => roads.isOnRoad(x, y) || parking.contains(x, y);
  return { options, roads, signals, obstacles, grid, sight, parking, isPaved, blocks, blockSize, min, max, world };
}

/** Рощи, деревья у дорог и хутора за городом. from: где кончается город. */
function addCountryside(out: Obstacle[], country: Country, from: number, rng: Rng): void {
  const { minY, maxX, maxY } = country.bounds;
  const tree = (x: number, y: number, room: number) => {
    if (x < from + 4 || x > maxX - 4 || y < minY + 4 || y > maxY - 4 || country.clearance(x, y) < room) return;
    out.push({ kind: 'tree', ...box(x, y, 0.8, 0.8), height: rng.range(5, 11), tint: rng.next() });
  };
  for (let i = 0; i < 34; i++) {
    const x = rng.range(from, maxX);
    const y = rng.range(minY, maxY);
    const size = rng.range(18, 60);
    for (let k = 0; k < size * 0.7; k++) {
      const a = rng.range(0, Math.PI * 2);
      const r = Math.sqrt(rng.next()) * size;
      tree(x + Math.cos(a) * r, y + Math.sin(a) * r, 7);
    }
  }
  // Аллея вдоль Landstraße.
  for (const line of country.land) {
    for (let s = 90; s < line.length - 90; s += rng.range(14, 30)) {
      const p = line.at(s);
      const side = (rng.chance(0.5) ? 1 : -1) * rng.range(10.5, 13);
      if (p.z < 0.1) tree(p.x - Math.sin(p.heading) * side, p.y + Math.cos(p.heading) * side, 4.5);
    }
  }
  // Хутора: несколько домов в стороне от дороги.
  const [main, second] = country.land;
  for (const [line, share, way] of [[main, 0.36, 1], [main, 0.47, -1], [main, 0.55, 1], [second, 0.35, 1], [second, 0.66, -1]] as const) {
    for (let i = 0; i < 5; i++) {
      const p = line.at(line.length * share + (i - 2) * 24);
      const side = way * rng.range(20, 34);
      const x = p.x - Math.sin(p.heading) * side;
      const y = p.y + Math.cos(p.heading) * side;
      const w = rng.range(9, 13);
      const d = rng.range(8, 12);
      if (country.clearance(x, y) < 11) continue;
      out.push({ kind: 'building', ...box(x, y, w, d), height: rng.range(4.5, 8), tint: rng.next() });
    }
  }
  const houses = out.filter((o) => o.kind === 'building' && o.minX > from);
  for (let i = out.length - 1; i >= 0; i--) {
    const { kind, minX, maxX: right, minY: top, maxY: bottom } = out[i];
    if (kind === 'tree' && houses.some((h) => minX < h.maxX + 2 && right > h.minX - 2 && top < h.maxY + 2 && bottom > h.minY - 2)) out.splice(i, 1);
  }
}

function addCountryRails(out: Obstacle[], country: Country): void {
  for (const { x, y, z, heading, length, kind } of country.rails) {
    const thick = kind === 'median' ? 0.5 : 0.3;
    const w = Math.abs(Math.cos(heading)) * length;
    const d = Math.abs(Math.sin(heading)) * length;
    const parts = Math.min(w, d) > 0.35 ? Math.ceil(Math.min(w, d) / 0.35) : 1;
    // Низкую насыпь не проехать насквозь, а под высоким мостом свободно.
    const base = z > 2.4 ? z - 0.3 : 0;
    for (let i = 0; i < parts; i++) {
      const a = ((i + 0.5) / parts - 0.5) * length;
      out.push({ kind: 'barrier', ...box(x + Math.cos(heading) * a, y + Math.sin(heading) * a, w / parts + thick, d / parts + thick), height: z - base + 0.8, base, tint: 0 });
    }
  }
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

function addWalls(out: Obstacle[], { minX, minY, maxX, maxY }: World): void {
  const midX = (minX + maxX) / 2;
  const midY = (minY + maxY) / 2;
  const wide = maxX - minX;
  const deep = maxY - minY;
  const rects: [number, number, number, number][] = [
    [midX, minY, wide, 1],
    [midX, maxY, wide, 1],
    [minX, midY, 1, deep],
    [maxX, midY, 1, deep],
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
