import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import type { Block, City, Obstacle, ObstacleKind } from '../world/city.ts';
import { PARKED, type Bay } from '../world/parking.ts';
import { HIGHWAY, type Rail } from '../world/highway.ts';
import { LAND } from '../world/country.ts';
import { DIR_X, DIR_Y, ROAD } from '../world/roadNetwork.ts';
import { centerDashes, crosswalkStripes, parkingLines, stopLines, type Mark } from '../world/markings.ts';
import { BUILDINGS, CARS, COLORS, pick, TREES } from '../render/palette.ts';
import { curvedLand, WALK } from '../world/outline.ts';
import { addCountryRoads } from './countryMesh.ts';
import type { Nearby } from './nearby.ts';
import { SENSOR_LAYER, surface } from './surface.ts';

const CURB = 0.15;
/** Сторона участка, который отсекается целиком, м. */
const CHUNK = 210;

/** Дальше этого не видит ни одна камера, даже если внешнюю отодвинуть от машины до упора, м. */
const FAR = 520;

/** Город одной группой: земля целиком, остальное кусками в near. Каждый вид объектов рисуется одним вызовом (instancing). */
export function buildCityMesh(city: City, near: Nearby): THREE.Group {
  const group = new THREE.Group();
  const byKind = (kind: ObstacleKind) => city.obstacles.filter((o) => o.kind === kind);
  addGround(group, city);
  addBlocks(group, city);
  addHighway(group, city);
  if (city.roads.country) addCountryRoads(group, city.roads.country);
  addMarkings(group, city);
  addBuildings(group, byKind('building'));
  addTrees(group, byKind('tree'));
  addWalls(group, byKind('wall'));
  addPoles(group, city, byKind('pole'));
  addParkedCars(group, city);
  for (const mesh of [...group.children]) {
    if (!(mesh instanceof THREE.InstancedMesh)) continue;
    group.remove(mesh);
    near.add(mesh, FAR);
  }
  return group;
}

/** Освобождает память видеокарты при смене города. */
export function disposeGroup(group: THREE.Object3D): void {
  group.traverse((o) => {
    if (!(o instanceof THREE.Mesh)) return;
    o.geometry.dispose();
    for (const m of [o.material].flat()) m.dispose();
  });
}

function lambert(color: string): THREE.MeshLambertMaterial {
  return new THREE.MeshLambertMaterial({ color });
}

function flat(w: number, d: number): THREE.PlaneGeometry {
  return new THREE.PlaneGeometry(w, d).rotateX(-Math.PI / 2) as THREE.PlaneGeometry;
}

/**
 * Рисует одинаковые объекты через instancing, отдельной пачкой на каждый участок города.
 * Участки вне кадра three.js отбрасывает целиком, поэтому цена кадра слабо зависит от размера города.
 */
export function instanced<T>(
  group: THREE.Group,
  geometry: THREE.BufferGeometry,
  material: THREE.Material,
  items: T[],
  place: (item: T, matrix: THREE.Matrix4, color: THREE.Color) => void,
  castShadow = false,
  chunkSize = CHUNK,
  layer = 0,
): void {
  const chunks = new Map<string, { matrix: THREE.Matrix4; color: THREE.Color }[]>();
  for (const item of items) {
    const matrix = new THREE.Matrix4();
    const color = new THREE.Color('#ffffff');
    place(item, matrix, color);
    const key = `${Math.floor(matrix.elements[12] / chunkSize)},${Math.floor(matrix.elements[14] / chunkSize)}`;
    const chunk = chunks.get(key);
    if (chunk) chunk.push({ matrix, color });
    else chunks.set(key, [{ matrix, color }]);
  }
  for (const chunk of chunks.values()) {
    const mesh = new THREE.InstancedMesh(geometry, material, chunk.length);
    chunk.forEach(({ matrix, color }, i) => {
      mesh.setMatrixAt(i, matrix);
      mesh.setColorAt(i, color);
    });
    mesh.receiveShadow = true;
    mesh.castShadow = castShadow;
    mesh.layers.set(layer);
    group.add(mesh);
  }
}

function addGround(group: THREE.Group, city: City): void {
  const mid = (city.min + city.max) / 2;
  const { minX, minY, maxX, maxY } = city.world;
  const grass = new THREE.Mesh(flat(maxX - minX + 1200, maxY - minY + 1200), surface(COLORS.grass, 'grass'));
  grass.position.set((minX + maxX) / 2, -0.12, (minY + maxY) / 2);
  const roads = city.options.size * city.options.pitch + ROAD.halfWidth * 2;
  const asphalt = new THREE.Mesh(flat(roads, roads), surface(COLORS.asphalt, 'asphalt'));
  asphalt.position.set(mid, 0, mid);
  grass.receiveShadow = asphalt.receiveShadow = true;
  group.add(grass, asphalt);
}

function addBlocks(group: THREE.Group, city: City): void {
  const { size } = city.options;
  const { land, curved } = curvedLand(city);
  // Кварталы с одинаковым набором парковок рисуются одним вызовом.
  const layouts = new Map<string, { bays: (Bay | null)[]; blocks: Block[] }>();
  city.blocks.forEach((block, i) => {
    if (block.cut || curved.has(i)) return;
    const bays = [0, 1, 2, 3].map((dir) => city.parking.bay(i % size, Math.floor(i / size), dir));
    const key = bays.map((b) => b?.kind ?? '-').join();
    const layout = layouts.get(key);
    if (layout) layout.blocks.push(block);
    else layouts.set(key, { bays, blocks: [block] });
  });
  const pavement = surface(COLORS.sidewalk, 'pavement');
  const grass = surface('#ffffff', 'grass');
  for (const { bays, blocks } of layouts.values()) {
    const slab = new THREE.ExtrudeGeometry(blockShape(city.blockSize / 2, ROAD.cornerRadius, 0, bays, 0, 0), {
      depth: CURB,
      bevelEnabled: false,
    });
    slab.rotateX(-Math.PI / 2);
    instanced(group, slab, pavement, blocks, (b, m) => m.setPosition(b.x, 0, b.y));
    const yard = new THREE.ShapeGeometry(blockShape(city.blockSize / 2, 0, WALK.width, bays, WALK.bayDepth, WALK.baySide));
    yard.rotateX(-Math.PI / 2);
    instanced(group, yard, grass, blocks, (b, m, c) => {
      m.setPosition(b.x, CURB + 0.03, b.y);
      c.set(b.park ? COLORS.grass : COLORS.yard);
    });
  }

  // У кварталов с изогнутыми краями у каждого своя форма, поэтому склеиваем их по участкам города.
  const merged = new Map<string, { slabs: THREE.BufferGeometry[]; green: THREE.BufferGeometry[]; yards: THREE.BufferGeometry[] }>();
  const toShape = (points: { x: number; y: number }[]) => new THREE.Shape(points.map((p) => new THREE.Vector2(p.x, -p.y)));
  for (const { slab, yard, green } of land) {
    const key = `${Math.floor(slab[0].x / CHUNK)},${Math.floor(slab[0].y / CHUNK)}`;
    let part = merged.get(key);
    if (!part) merged.set(key, (part = { slabs: [], green: [], yards: [] }));
    part.slabs.push(new THREE.ExtrudeGeometry(toShape(slab), { depth: CURB, bevelEnabled: false }).rotateX(-Math.PI / 2));
    part[green ? 'green' : 'yards'].push(new THREE.ShapeGeometry(toShape(yard)).rotateX(-Math.PI / 2).translate(0, CURB + 0.03, 0));
  }
  for (const { slabs, green, yards } of merged.values()) {
    const one = (parts: THREE.BufferGeometry[], material: THREE.Material, color: string) => {
      if (parts.length > 0) instanced(group, mergeGeometries(parts), material, [color], (c, _, tone) => tone.set(c));
    };
    one(slabs, pavement, '#ffffff');
    one(green, grass, COLORS.grass);
    one(yards, grass, COLORS.yard);
  }

  // Газон на месте убранных дорог; шире дороги, чтобы закрыть скругления кварталов.
  const { roads } = city;
  const gaps = eachRoadSlot(city).filter(({ node, dir }) => !roads.hasArm(node, dir));
  const strip = new THREE.BoxGeometry(city.blockSize, 0.1, (ROAD.halfWidth + ROAD.cornerRadius) * 2);
  instanced(group, strip, surface(COLORS.grass, 'grass'), gaps, ({ x, y, dir }, m) => {
    if (dir === 1) m.makeRotationY(Math.PI / 2);
    m.setPosition(x, 0.05, y);
  });
  // На выезде за город трава остаётся только по бокам дороги.
  const exits = eachRoadSlot(city).filter(({ node, dir }) => !roads.hasRoad(node, dir) && roads.hasArm(node, dir));
  const wide = ROAD.halfWidth + ROAD.cornerRadius - LAND.half;
  const verges = exits.flatMap(({ x, y }) => [-1, 1].map((side) => ({ x, y: y + side * (LAND.half + wide / 2) })));
  instanced(group, new THREE.BoxGeometry(city.blockSize, 0.1, wide), surface(COLORS.grass, 'grass'), verges, ({ x, y }, m) => void m.setPosition(x, 0.05, y));
}

/**
 * Контур квартала с вырезами под парковки, отступив inset от бордюра.
 * У Shape ось y смотрит вверх, а на карте вниз, поэтому y меняет знак.
 */
function blockShape(half: number, radius: number, inset: number, bays: (Bay | null)[], extraDepth: number, extraSide: number): THREE.Shape {
  const points: THREE.Vector2[] = [];
  for (let dir = 0; dir < 4; dir++) {
    const inward = (dir + 1) % 4;
    const add = (along: number, deep: number) =>
      points.push(
        new THREE.Vector2(
          DIR_X[dir] * along - DIR_X[inward] * (half - deep),
          -(DIR_Y[dir] * along - DIR_Y[inward] * (half - deep)),
        ),
      );
    const end = half - inset - radius;
    add(-end, inset);
    const bay = bays[dir];
    if (bay) {
      const side = bay.half + extraSide;
      add(-side, inset);
      add(-side, bay.depth + extraDepth);
      add(side, bay.depth + extraDepth);
      add(side, inset);
    }
    add(end, inset);
    // Скругление к следующей стороне.
    for (let k = 1; k < 6 && radius > 0; k++) {
      const a = (k / 6) * (Math.PI / 2);
      add(end + radius * Math.sin(a), inset + radius * (1 - Math.cos(a)));
    }
  }
  return new THREE.Shape(points);
}

/** Полотно шоссе, газон на срезанных углах города и ограждения. */
function addHighway(group: THREE.Group, city: City): void {
  const { highway } = city.roads;
  if (!highway) return;
  /** Замкнутая линия вдоль шоссе; у Shape ось y смотрит вверх. */
  const ring = (d: number) => {
    const out: THREE.Vector2[] = [];
    for (let s = 0; s < highway.length; s += 2) {
      const p = highway.pointAt(s, d);
      out.push(new THREE.Vector2(p.x, -p.y));
    }
    return out;
  };
  const paint = (shape: THREE.Shape, kind: 'asphalt' | 'grass', y: number) => {
    const mesh = new THREE.Mesh(new THREE.ShapeGeometry(shape).rotateX(-Math.PI / 2), surface(COLORS[kind], kind));
    mesh.position.y = y;
    mesh.receiveShadow = true;
    group.add(mesh);
  };
  const road = new THREE.Shape(ring(HIGHWAY.halfWidth));
  road.holes.push(new THREE.Path(ring(-HIGHWAY.halfWidth)));
  paint(road, 'asphalt', 0.012);

  // Под срезанными углами лежит общий асфальт города, закрываем его травой по обе стороны дуги.
  const { pitch, size } = city.options;
  const side = size * pitch;
  const curb = ROAD.halfWidth;
  for (let q = 0; q < 4; q++) {
    const end = ((q + 1) * highway.length) / 4;
    const arc = (d: number) => {
      const out: THREE.Vector2[] = [];
      const from = end - (Math.PI / 2) * HIGHWAY.radius;
      for (let i = 0; i <= 30; i++) {
        const p = highway.pointAt(from + ((end - from) * i) / 30 - (i === 30 ? 1e-6 : 0), d);
        out.push(new THREE.Vector2(p.x, -p.y));
      }
      return out;
    };
    // Угол q по часовой стрелке от правого верхнего.
    const right = q < 2;
    const bottom = q === 1 || q === 2;
    const corner = (inset: number) => ({ x: right ? side - inset : inset, y: bottom ? side - inset : inset });
    const inner = corner(pitch - curb);
    const near = corner(curb);
    const inside = arc(-HIGHWAY.halfWidth);
    const horizontalFirst = q % 2 === 0;
    const a = horizontalFirst ? { x: inner.x, y: near.y } : { x: near.x, y: inner.y };
    const b = horizontalFirst ? { x: near.x, y: inner.y } : { x: inner.x, y: near.y };
    paint(new THREE.Shape([...inside, new THREE.Vector2(b.x, -b.y), new THREE.Vector2(inner.x, -inner.y), new THREE.Vector2(a.x, -a.y)]), 'grass', 0.05);
    const outside = arc(HIGHWAY.halfWidth);
    const far = corner(-HIGHWAY.shift - HIGHWAY.halfWidth);
    paint(new THREE.Shape([...outside, new THREE.Vector2(far.x, -far.y)]), 'grass', 0.05);
  }

  const rails = (median: boolean) => highway.rails.filter((r) => r.median === median);
  const beam = (list: Rail[], height: number, width: number, y: number, color: string) =>
    instanced(group, new THREE.BoxGeometry(1, 1, 1), lambert(color), list, (r, m) => {
      m.makeRotationY(-r.heading).scale(new THREE.Vector3(r.length, height, width)).setPosition(r.x, y, r.y);
    });
  beam(rails(true), 0.8, 0.45, 0.4, COLORS.barrier);
  beam(rails(false), 0.32, 0.1, 0.62, COLORS.barrier);
  instanced(group, new THREE.BoxGeometry(0.12, 0.7, 0.12), lambert(COLORS.pole), rails(false).filter((_, i) => i % 2 === 0), (r, m) => {
    m.setPosition(r.x, 0.35, r.y);
  });
}

function addMarkings(group: THREE.Group, { roads, signals, parking }: City): void {
  addMarks(group, [...(roads.highway?.marks ?? []), ...centerDashes(roads), ...crosswalkStripes(roads), ...stopLines(roads, signals), ...parkingLines(parking)]);
}

/** Прямоугольники разметки: зебры и стоп-линии. */
function addMarks(group: THREE.Group, marks: Mark[]): void {
  instanced(group, flat(1, 1), surface(COLORS.marking, 'marking'), marks, (k, m) => {
    m.makeRotationY(-(k.turn ?? 0)).scale(new THREE.Vector3(k.w, 1, k.d)).setPosition(k.x, 0.03, k.y);
  });
}

/** Все места сетки, где есть или могла быть дорога, с координатами середины. */
function eachRoadSlot(city: City): { node: number; dir: number; x: number; y: number }[] {
  const { roads } = city;
  const out = [];
  for (let node = 0; node < roads.nodeCount; node++) {
    for (const dir of [0, 1]) {
      const x = roads.nodeX(node) + (DIR_X[dir] * roads.pitch) / 2;
      const y = roads.nodeY(node) + (DIR_Y[dir] * roads.pitch) / 2;
      const limit = city.options.size * roads.pitch;
      if (x <= limit && y <= limit) out.push({ node, dir, x, y });
    }
  }
  return out;
}

function boxMatrix(o: Obstacle, m: THREE.Matrix4): void {
  // Чуть уходит в землю: за городом трава лежит ниже дороги.
  m.makeScale(o.maxX - o.minX, o.height + 0.15, o.maxY - o.minY);
  m.setPosition((o.minX + o.maxX) / 2, (o.height - 0.15) / 2, (o.minY + o.maxY) / 2);
}

function addBuildings(group: THREE.Group, items: Obstacle[]): void {
  const place = (o: Obstacle, m: THREE.Matrix4, c: THREE.Color) => {
    boxMatrix(o, m);
    c.set(pick(BUILDINGS, o.tint));
  };
  instanced(group, new THREE.BoxGeometry(1, 1, 1), surface('#ffffff', 'facade'), items, place, true);
}

function addTrees(group: THREE.Group, items: Obstacle[]): void {
  const trunk = new THREE.CylinderGeometry(0.25, 0.35, 1, 6).translate(0, 0.5, 0);
  const crown = new THREE.IcosahedronGeometry(1, 1);
  const center = (o: Obstacle) => [(o.minX + o.maxX) / 2, (o.minY + o.maxY) / 2] as const;
  const placeTrunk = (o: Obstacle, m: THREE.Matrix4) => {
    const [x, y] = center(o);
    m.makeScale(1, o.height * 0.6, 1).setPosition(x, -0.15, y);
  };
  const placeCrown = (o: Obstacle, m: THREE.Matrix4, c: THREE.Color) => {
    const [x, y] = center(o);
    m.makeScale(o.height * 0.3, o.height * 0.35, o.height * 0.3).setPosition(x, o.height * 0.68, y);
    c.set(pick(TREES, o.tint));
  };
  instanced(group, trunk, lambert(COLORS.trunk), items, placeTrunk, true);
  instanced(group, crown, lambert('#ffffff'), items, placeCrown, true, CHUNK, SENSOR_LAYER);
}

function addWalls(group: THREE.Group, items: Obstacle[]): void {
  instanced(group, new THREE.BoxGeometry(1, 1, 1), lambert(COLORS.wall), items, boxMatrix, true);
}

/** Столбы и корпуса светофоров; сами огни рисует TrafficMesh. */
function addPoles(group: THREE.Group, city: City, poles: Obstacle[]): void {
  instanced(group, new THREE.BoxGeometry(1, 1, 1), lambert(COLORS.pole), poles, boxMatrix, true);
  const heads = Array.from({ length: city.roads.nodeCount }, (_, n) => city.signals.heads(n)).flat();
  instanced(group, new THREE.BoxGeometry(0.4, 2.3, 0.85), lambert(COLORS.pole), heads, (h, m) => {
    m.makeRotationY((-h.dir * Math.PI) / 2);
    m.setPosition(h.x - DIR_X[h.dir] * 0.3, 3.4, h.y - DIR_Y[h.dir] * 0.3);
  });
}

/** Стоящие машины для камер сети. Подробные, для человека, ставит cityDetails. */
function addParkedCars(group: THREE.Group, city: City): void {
  const cars = city.parking.bays.flatMap((b) => b?.slots ?? []).flatMap((s) => s.car ?? []);
  const { length: L, width: W } = PARKED;
  const part = (w: number, h: number, d: number, color: string, x: number, y: number, painted = false) =>
    instanced(
      group,
      new THREE.BoxGeometry(w, h, d).translate(x, y, 0),
      lambert(color),
      cars,
      (car, m, c) => {
        m.makeRotationY((-car.dir * Math.PI) / 2).setPosition(car.x, 0, car.y);
        if (painted) c.set(pick(CARS, car.tint));
      },
      true,
      CHUNK,
      SENSOR_LAYER,
    );
  part(L, 0.55, W, '#ffffff', 0, 0.6, true);
  part(L * 0.48, 0.45, W * 0.84, COLORS.carDark, -0.25, 1.1);
  part(0.06, 0.16, W * 0.85, '#d8d2bb', L / 2, 0.68);
  part(0.06, 0.18, W * 0.9, '#6b1512', -L / 2, 0.7);
  for (const x of [1.3, -1.3]) part(0.68, 0.6, W + 0.04, '#17191b', x, 0.32);
}
