import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { Rng } from '../core/math.ts';
import { BUILDINGS, CARS, COLORS, pick, TREES } from '../render/palette.ts';
import type { City, Obstacle } from '../world/city.ts';
import { HIGHWAY } from '../world/highway.ts';
import { ROAD } from '../world/roadNetwork.ts';
import { BODIES, bodyFor, carShape, glassMaterial, paintMaterial, underShade, wheelSet } from './carShape.ts';
import { instanced } from './cityMesh.ts';
import { addCountryDetails } from './countryMesh.ts';
import { Model } from './model.ts';
import type { Nearby } from './nearby.ts';
import { addRoadDetails } from './roadDetails.ts';
import { DETAIL_LAYER } from './surface.ts';

/** Мелочи делятся на куски меньше, чем город: их видно только вблизи. */
const CHUNK = 105;
const STEEL = '#6f777d';
/** Шаг окон и этажей, такой же, как в шейдере фасада. */
const WINDOW = 2.6;
const FLOOR = 3.2;

export interface Spot {
  x: number;
  y: number;
  /** Куда повёрнут предмет: 0 вдоль +x, по часовой стрелке. */
  heading: number;
}

/**
 * Украшения: фонари, подъезды, балконы, кусты, знаки. Они только для глаз:
 * физика, лидар и камеры машины о них не знают, поэтому обучение от них не зависит.
 */
export function addDetails(near: Nearby, city: City): void {
  const rng = new Rng(city.options.seed ^ 0x5eed);
  const { country } = city.roads;
  const raw = <T>(range: number, geometry: THREE.BufferGeometry, items: T[], place: (item: T, m: THREE.Matrix4, c: THREE.Color) => void, material?: THREE.Material, shadow = false) => {
    const group = new THREE.Group();
    instanced(group, geometry, material ?? new THREE.MeshLambertMaterial({ vertexColors: true }), items, place, shadow, CHUNK);
    for (const mesh of [...group.children] as THREE.InstancedMesh[]) {
      mesh.layers.set(DETAIL_LAYER);
      near.add(mesh, range);
    }
  };
  // Там, где теперь идёт дорога за город, городские мелочи не ставим.
  const put: Put = (range, geometry, items, ...rest) => {
    const free = (item: unknown) => {
      const { x, y } = item as { x?: number; y?: number };
      return !country || x === undefined || y === undefined || x < country.bounds.minX - 80 || country.clearance(x, y) > 0.4;
    };
    raw(range, geometry, items.filter(free), ...rest);
  };
  const stand = (s: Spot, m: THREE.Matrix4) => void m.makeRotationY(-s.heading).setPosition(s.x, 0, s.y);

  const buildings = city.obstacles.filter((o) => o.kind === 'building' && o.maxX < city.max);
  addRoadDetails(raw, city);
  addHouses(put, city, buildings);

  const { lamps, benches, bins } = streetSpots(city, rng);
  const lamp = new Model()
    .add(new THREE.CylinderGeometry(0.06, 0.1, 6.2, 6), STEEL, 0, 3.1, 0)
    .add(new THREE.CylinderGeometry(0.16, 0.18, 0.5, 8), '#4b5257', 0, 0.35, 0)
    .box(STEEL, 1.7, 0.07, 0.07, 0.8, 6.2, 0, [0, 0, 0.06])
    .box('#3f464b', 0.7, 0.1, 0.24, 1.75, 6.27, 0)
    .box('#fff3cf', 0.55, 0.03, 0.18, 1.75, 6.21, 0);
  put(230, lamp.build(), lamps, stand, undefined, true);
  const bench = new Model();
  for (const x of [-0.18, 0, 0.18]) bench.box('#9a6a3f', 0.14, 0.05, 1.7, x, 0.62, 0);
  for (const y of [0.84, 1.02]) bench.box('#9a6a3f', 0.05, 0.13, 1.7, -0.3, y, 0, [0, 0, 0.15]);
  for (const z of [-0.65, 0.65]) bench.box('#3a4045', 0.5, 0.45, 0.06, -0.03, 0.38, z);
  put(110, bench.build(), benches, stand, undefined, true);
  put(110, new Model().add(new THREE.CylinderGeometry(0.24, 0.2, 0.75, 8), '#4a6a55', 0, 0.53, 0).add(new THREE.CylinderGeometry(0.27, 0.27, 0.08, 8), '#33403a', 0, 0.92, 0).build(), bins, stand);

  addGreenery(put, city, rng);
  addParkedCars(put, city);
  addStreetThings(put, city, streetSpots(city, new Rng(city.options.seed ^ 0xb05)), stand);
  addHighwayDetails(put, city, stand);
  if (country) addCountryDetails(raw, city, country, stand);
}

export type StandingPlace = (s: Spot, m: THREE.Matrix4) => void;
export type Put = <T>(range: number, geometry: THREE.BufferGeometry, items: T[], place: (item: T, m: THREE.Matrix4, c: THREE.Color) => void, material?: THREE.Material, shadow?: boolean) => void;

const plain = () => new THREE.MeshLambertMaterial();

function addHouses(put: Put, city: City, buildings: Obstacle[]): void {
  const unit = () => new THREE.BoxGeometry(1, 1, 1);
  const ring = (extra: number, height: number, top: (o: Obstacle) => number, shade: number) => (o: Obstacle, m: THREE.Matrix4, c: THREE.Color) => {
    m.makeScale(o.maxX - o.minX + extra, height, o.maxY - o.minY + extra).setPosition((o.minX + o.maxX) / 2, top(o) - height / 2, (o.minY + o.maxY) / 2);
    c.set(pick(BUILDINGS, o.tint)).multiplyScalar(shade);
  };
  put(420, unit(), buildings, ring(0.5, 0.5, (o) => o.height + 0.25, 0.8), plain());
  put(200, unit(), buildings, ring(0.2, 0.75, () => 0.8, 0.55), plain());
  // На крыше: вентиляция, у высоких домов ещё и надстройка лифта.
  const roof = new Model().box('#a7adb1', 1.8, 1, 1.4, -1.6, 0.5, 1.2).box('#7d858b', 1.4, 0.1, 1, -1.6, 1.03, 1.2).box('#8f969b', 2.6, 1.8, 2.4, 1.2, 0.9, -1);
  put(300, roof.build(), buildings.filter((o) => o.tint > 0.35), (o, m) => m.setPosition((o.minX + o.maxX) / 2, o.height, (o.minY + o.maxY) / 2));

  // Подъезд и балконы на стене, которая ближе к улице.
  const { pitch } = city.options;
  const doors: Spot[] = [];
  const balconies: (Spot & { h: number })[] = [];
  const fronts: Front[] = [];
  for (const o of buildings) {
    const x = (o.minX + o.maxX) / 2;
    const y = (o.minY + o.maxY) / 2;
    const dx = x - (Math.floor(x / pitch) + 0.5) * pitch;
    const dy = y - (Math.floor(y / pitch) + 0.5) * pitch;
    if (Math.abs(dx) < 5 && Math.abs(dy) < 5) continue; // дом в глубине двора с улицы не видно
    const dir = Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? 0 : 2) : dy > 0 ? 1 : 3;
    const heading = (dir * Math.PI) / 2;
    const wall = (column: number): Spot => {
      const snap = (v: number) => (Math.round(v / WINDOW - 0.5) + 0.5 + column) * WINDOW;
      if (dir % 2 === 0) return { x: dir === 0 ? o.maxX : o.minX, y: snap(y), heading };
      return { x: snap(x), y: dir === 1 ? o.maxY : o.minY, heading };
    };
    doors.push(wall(0));
    const width = dir % 2 === 0 ? o.maxY - o.minY : o.maxX - o.minX;
    fronts.push({ wall, half: width / 2, height: o.height, tint: o.tint, edge: (s) => (dir % 2 === 0 ? { x: dir === 0 ? o.maxX : o.minX, y: y + s * (width / 2 - 0.25), heading } : { x: x + s * (width / 2 - 0.25), y: dir === 1 ? o.maxY : o.minY, heading }) });
    if (o.tint < 0.45 || width < 8.5) continue;
    for (let floor = 1; 0.6 + (floor + 1) * FLOOR < o.height; floor++) {
      for (const column of [-1, 1]) balconies.push({ ...wall(column), h: 0.6 + floor * FLOOR + 0.5 });
    }
  }
  const door = new Model()
    .box('#e4e0d6', 0.14, 2.7, 2.1, 0.05, 1.5, 0)
    .box('#4a3a30', 0.1, 2.3, 1.5, 0.1, 1.3, 0)
    .box('#9db4c0', 0.04, 1.1, 0.5, 0.16, 1.7, 0.36)
    .box('#9db4c0', 0.04, 1.1, 0.5, 0.16, 1.7, -0.36)
    .box('#5b6166', 1.3, 0.12, 2.5, 0.65, 2.95, 0)
    .box('#b5b3ac', 1.2, 0.2, 2.3, 0.6, 0.25, 0);
  put(170, door.build(), doors, (s, m) => m.makeRotationY(-s.heading).setPosition(s.x, 0, s.y));
  const balcony = new Model().box('#b9b6ae', 0.95, 0.12, 2.1, 0.47, 0, 0).box('#7f8a91', 0.05, 0.85, 2.1, 0.92, 0.45, 0);
  for (const z of [-1.03, 1.03]) balcony.box('#7f8a91', 0.9, 0.85, 0.05, 0.47, 0.45, z);
  put(210, balcony.build(), balconies, (s, m) => m.makeRotationY(-s.heading).setPosition(s.x, s.h, s.y), undefined, true);
  addFacades(put, fronts, balconies);
}

/** Стена дома, которая смотрит на улицу. */
interface Front {
  /** Место на стене по номеру окна от середины. */
  wall(column: number): Spot;
  /** Угол дома: -1 или 1. */
  edge(side: number): Spot;
  half: number;
  height: number;
  tint: number;
}

const SHOPS = [
  ['Кофе', '#6b4a35'],
  ['Цветы', '#3f7a5a'],
  ['Продукты', '#2f6fae'],
  ['Аптека', '#2c8c68'],
  ['Книги', '#8a3f3a'],
] as const;

/** Витрины с вывесками, водосточные трубы и кондиционеры. */
function addFacades(put: Put, fronts: Front[], balconies: Spot[]): void {
  const at = (s: Spot & { h?: number }, m: THREE.Matrix4) => void m.makeRotationY(-s.heading).setPosition(s.x, s.h ?? 0, s.y);
  const shops = fronts.filter((f) => f.half > 4.4 && Math.floor(f.tint * 50) % 2 === 0).flatMap((f) => [-1, 1].map((c) => ({ ...f.wall(c), kind: Math.floor(f.tint * 1000 + c + 1) % SHOPS.length })));
  const front = new Model()
    .box('#d9d6cd', 0.1, 2.6, 2.4, 0.04, 1.55, 0)
    .box('#2c3a44', 0.04, 1.75, 2.1, 0.1, 1.6, 0)
    .box('#ffe3ad', 0.03, 0.5, 1.9, 0.115, 1.02, 0)
    .box('#8b6a48', 0.16, 0.06, 2.0, 0.14, 0.76, 0)
    .box('#d9d6cd', 0.05, 1.75, 0.06, 0.12, 1.6, 0);
  put(170, front.build(), shops, at);
  // Маркиза: наклонные полосы ткани.
  const awning = new Model();
  for (let i = 0; i < 8; i++) awning.box(i % 2 ? '#ffffff' : '#f4f1e8', 1.05, 0.04, 0.3, 0.58, 2.62, -1.05 + i * 0.3, [0, 0, -0.32]);
  for (let i = 0; i < 8; i += 2) awning.box('#c8c4b8', 1.06, 0.045, 0.3, 0.58, 2.622, -1.05 + i * 0.3, [0, 0, -0.32]);
  put(170, awning.build(), shops, (s, m, c) => {
    at(s, m);
    c.set(SHOPS[s.kind][1]).lerp(new THREE.Color('#ffffff'), 0.25);
  }, undefined, true);
  SHOPS.forEach(([name, color], kind) => {
    const material = new THREE.MeshLambertMaterial({
      map: picture(4.6, (c) => {
        c.fillStyle = color;
        c.fillRect(0, 0, 600, 128);
        c.fillStyle = '#fff';
        c.textAlign = 'center';
        c.font = '700 84px system-ui, sans-serif';
        c.fillText(name, 294, 94);
      }),
    });
    put(170, new THREE.PlaneGeometry(2.3, 0.5).rotateY(Math.PI / 2).translate(0.13, 3.12, 0), shops.filter((s) => s.kind === kind), at, material);
  });

  const pipe = new Model().add(new THREE.CylinderGeometry(0.06, 0.06, 1, 7), '#8a9196', 0.09, 0.5, 0);
  put(190, pipe.build(), fronts.flatMap((f) => [-1, 1].map((s) => ({ ...f.edge(s), height: f.height }))), (s, m) => {
    m.makeRotationY(-s.heading).scale(new THREE.Vector3(1, s.height, 1)).setPosition(s.x, 0, s.y);
  });
  const taken = new Set(balconies.map((b) => `${b.x.toFixed(1)},${b.y.toFixed(1)}`));
  const units = fronts.flatMap((f) => {
    const out: (Spot & { h: number })[] = [];
    for (let floor = 1; 0.6 + (floor + 1) * FLOOR < f.height; floor++) {
      const column = ((Math.floor(f.tint * 100) + floor * 2) % 4) - 1.5;
      const s = f.wall(column);
      if (Math.abs(column) * WINDOW < f.half - 1.2 && (floor + Math.floor(f.tint * 40)) % 2 && !taken.has(`${s.x.toFixed(1)},${s.y.toFixed(1)}`)) out.push({ ...s, h: 0.6 + floor * FLOOR + 1.3 });
    }
    return out;
  });
  const unit = new Model().box('#d5d8d8', 0.36, 0.55, 0.78, 0.24, 0, 0).add(new THREE.CylinderGeometry(0.2, 0.2, 0.02, 12).rotateZ(Math.PI / 2), '#5c6468', 0.43, 0, -0.12).box('#5c6468', 0.3, 0.04, 0.6, 0.2, -0.3, 0);
  put(150, unit.build(), units, at);
}

/** Остановки, гидранты и люки. */
function addStreetThings(put: Put, city: City, { lamps, benches }: { lamps: Spot[]; benches: Spot[] }, stand: (s: Spot, m: THREE.Matrix4) => void): void {
  const stop = new Model().box('#4b555c', 1.5, 0.08, 3.6, 0, 2.45, 0).box('#a9c0ca', 0.04, 1.7, 3.3, -0.62, 1.35, 0).box('#a9c0ca', 1.1, 1.7, 0.04, -0.05, 1.35, -1.7).box('#9a6a3f', 0.4, 0.06, 2.2, -0.35, 0.6, -0.3).box('#2f6fae', 0.1, 1.6, 0.9, 0, 1.3, 1.72, [0, Math.PI / 2, 0]);
  for (const z of [-1.7, 1.7]) for (const x of [-0.62, 0.6]) stop.box('#3a4045', 0.08, 2.4, 0.08, x, 1.25, z);
  const busy = streetSpots(city, new Rng(city.options.seed ^ 0x5eed)).benches; // скамейки уже стоят, остановка не должна их накрыть
  const stops = benches.filter((s, i) => i % 5 === 0 && busy.every((b) => Math.hypot(b.x - s.x, b.y - s.y) > 4));
  put(180, stop.build(), stops, stand, undefined, true);

  const beside = (s: Spot, along: number, away: number): Spot => ({ x: s.x - Math.sin(s.heading) * along + Math.cos(s.heading) * away, y: s.y + Math.cos(s.heading) * along + Math.sin(s.heading) * away, heading: s.heading });
  const hydrant = new Model()
    .add(new THREE.CylinderGeometry(0.12, 0.14, 0.6, 10), '#c23b2e', 0, 0.45, 0)
    .add(new THREE.SphereGeometry(0.13, 10, 6), '#c23b2e', 0, 0.77, 0)
    .add(new THREE.CylinderGeometry(0.06, 0.06, 0.42, 8).rotateX(Math.PI / 2), '#a7aeb2', 0, 0.55, 0);
  put(100, hydrant.build(), lamps.filter((_, i) => i % 3 === 0).map((s) => beside(s, 1.4, 0)), stand);

  // Люк лежит на полосе напротив фонаря.
  const cover = new Model().add(new THREE.CylinderGeometry(0.36, 0.36, 0.012, 20), '#3a3f43').add(new THREE.CylinderGeometry(0.3, 0.3, 0.014, 20), '#4a5055');
  for (const k of [-0.16, 0, 0.16]) cover.box('#33383c', 0.46, 0.018, 0.05, 0, 0, k);
  put(90, cover.build(), lamps.filter((_, i) => i % 2 === 0).map((s) => beside(s, 3.2, 2.6)), (s, m) => m.setPosition(s.x, 0.012, s.y));
}

/** Места вдоль улиц, где ничего не стоит: ни парковки, ни перекрёстка, ни перехода. */
function streetSpots(city: City, rng: Rng): { lamps: Spot[]; benches: Spot[]; bins: Spot[] } {
  const { roads } = city;
  const out = { lamps: [] as Spot[], benches: [] as Spot[], bins: [] as Spot[] };
  for (let node = 0; node < roads.nodeCount; node++) {
    for (const dir of [0, 1]) {
      if (!roads.hasRoad(node, dir) || roads.isHighway(node * 4 + dir)) continue;
      for (const side of [-1, 1]) {
        /** along: от перекрёстка, away: от бордюра вглубь квартала. */
        const spot = (along: number, away: number): Spot | null => {
          const right = side * (ROAD.halfWidth + away);
          const lane = node * 4 + dir;
          if (roads.locate(lane, roads.axisAt(lane, along).x, roads.axisAt(lane, along).y).along < along - 3) return null; // за серединой плавного угла
          const at = (a: number, r: number) => {
            const p = roads.axisAt(lane, a);
            return { x: p.x - Math.sin(p.heading) * r, y: p.y + Math.cos(p.heading) * r };
          };
          const p = at(along, right);
          for (const da of [-1.5, 0, 1.5]) for (const dr of [-0.3, 0.6]) {
            const q = at(along + da, right + dr * side);
            if (city.isPaved(q.x, q.y)) return null;
          }
          return { ...p, heading: roads.axisAt(lane, along).heading + ((side > 0 ? 3 : 1) * Math.PI) / 2 };
        };
        for (const along of side > 0 ? [17, 45] : [25, 53]) {
          const s = spot(along, 0.5);
          if (s) out.lamps.push(s);
        }
        const along = rng.range(20, 50);
        const bench = rng.chance(0.55) ? spot(along, 3.7) : null;
        const bin = bench && spot(along + 1.6, 3.7);
        if (bench) out.benches.push(bench);
        if (bin) out.bins.push(bin);
      }
    }
  }
  return out;
}

/** Клубки листвы: середина и радиус каждого. Поверхность смята, а свет ложится мягко, будто на одну крону. */
function foliage(balls: readonly (readonly [number, number, number, number])[]): THREE.BufferGeometry {
  const g = mergeGeometries(balls.map(([x, y, z, r]) => new THREE.IcosahedronGeometry(r, 1).deleteAttribute('uv').translate(x, y, z)));
  const at = g.getAttribute('position');
  const normal = g.getAttribute('normal');
  const colors = new Float32Array(at.count * 3);
  const v = new THREE.Vector3();
  const n = new THREE.Vector3();
  let low = Infinity;
  let high = -Infinity;
  for (const [, y, , r] of balls) {
    low = Math.min(low, y - r);
    high = Math.max(high, y + r);
  }
  for (let i = 0; i < at.count; i++) {
    v.fromBufferAttribute(at, i);
    n.fromBufferAttribute(normal, i);
    // Смещение зависит только от места, поэтому соседние грани не расходятся.
    const bump = Math.sin(v.x * 11 + v.z * 7) * Math.sin(v.y * 13 + v.x * 5) * Math.sin(v.z * 12 - v.y * 4);
    v.addScaledVector(n, bump * 0.12);
    at.setXYZ(i, v.x, v.y, v.z);
    const shade = 0.62 + (0.5 * (v.y - low)) / (high - low) + bump * 0.22;
    colors.set([shade, shade, shade * 0.92], i * 3);
  }
  g.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  return g;
}

function addGreenery(put: Put, city: City, rng: Rng): void {
  // Крона из неровных клубков листвы: сверху светлее, снизу в тени.
  const trees = city.obstacles.filter((o) => o.kind === 'tree');
  const crown = foliage([[0, 0.05, 0, 0.8], [0.52, 0.1, 0.3, 0.58], [-0.45, -0.12, 0.45, 0.55], [-0.2, 0.5, -0.4, 0.55], [0.3, -0.22, -0.55, 0.5], [0.12, 0.62, 0.25, 0.46], [-0.62, 0.12, -0.2, 0.46]]);
  put(420, crown, trees, (o, m, c) => {
    m.makeRotationY(o.tint * 40).scale(new THREE.Vector3(o.height * 0.3, o.height * 0.33, o.height * 0.3)).setPosition((o.minX + o.maxX) / 2, o.height * 0.68, (o.minY + o.maxY) / 2);
    c.set(pick(TREES, o.tint));
  }, undefined, true);

  const bushes: { x: number; y: number; size: number; tint: number }[] = [];
  const flowers: typeof bushes = [];
  const free = (x: number, y: number) =>
    city.roads.curveDistance(x, y) > ROAD.halfWidth + 3.8 && !city.isPaved(x, y) && !city.isPaved(x + 2, y) && !city.isPaved(x - 2, y) && !city.isPaved(x, y + 2) && !city.isPaved(x, y - 2);
  for (const b of city.blocks) {
    if (b.cut) continue;
    const half = city.blockSize / 2 - 5.2;
    for (let i = 0; i < 18; i++) {
      // Вдоль края газона, а в парке где угодно.
      const along = rng.range(-half, half);
      const deep = b.park ? rng.range(-half, half) : (rng.chance(0.5) ? 1 : -1) * half;
      const [x, y] = rng.chance(0.5) ? [b.x + along, b.y + deep] : [b.x + deep, b.y + along];
      if (!free(x, y)) continue;
      const tint = rng.next();
      (b.park && i % 3 === 0 ? flowers : bushes).push({ x, y, size: rng.range(0.45, 0.85), tint });
    }
  }
  const bush = foliage([[0, 0.45, 0, 0.95], [0.8, 0.3, 0.3, 0.7], [-0.5, 0.25, 0.5, 0.6]]);
  put(150, bush, bushes, (b, m, c) => {
    m.makeRotationY(b.tint * 30).scale(new THREE.Vector3(b.size, b.size, b.size)).setPosition(b.x, 0.1, b.y);
    c.set(pick(TREES, b.tint));
  }, undefined, true);
  const bed = new Model().add(new THREE.CylinderGeometry(1.1, 1.2, 0.2, 10), '#6d5442', 0, 0.22, 0);
  const petals = ['#e4586a', '#f2c14b', '#f3f0f7', '#b06fd0'];
  for (let i = 0; i < 14; i++) bed.add(new THREE.OctahedronGeometry(0.16), petals[i % 4], Math.cos(i * 2.4) * Math.sqrt(i / 14), 0.45, Math.sin(i * 2.4) * Math.sqrt(i / 14));
  put(110, bed.build(), flowers, (b, m) => m.setPosition(b.x, 0, b.y));
}

/** Стоящие машины такие же, как в потоке. */
function addParkedCars(put: Put, city: City): void {
  const cars = city.parking.bays.flatMap((b) => b?.slots ?? []).flatMap((s) => s.car ?? []);
  const wheels = wheelSet();
  const shade = underShade();
  const place = (car: (typeof cars)[number], m: THREE.Matrix4) => void m.makeRotationY((-car.dir * Math.PI) / 2).setPosition(car.x, 0, car.y);
  BODIES.forEach((kind, k) => {
    const own = cars.filter((car) => bodyFor(car.tint) === k);
    const { body, roof, glass, trim, mirrors, brake } = carShape(kind);
    const painted = (car: (typeof cars)[number], m: THREE.Matrix4, c: THREE.Color) => {
      place(car, m);
      c.set(pick(CARS, car.tint));
    };
    put(260, mergeGeometries([body, roof]), own, painted, paintMaterial(), true);
    put(260, glass, own, place, glassMaterial());
    put(200, shade.geometry, own, place, shade.material);
    put(200, mergeGeometries([trim, mirrors, wheels]), own, place, undefined, true);
    put(200, brake, own, place, new THREE.MeshLambertMaterial({ color: '#6b1512' }));
  });
}

function addHighwayDetails(put: Put, city: City, stand: (s: Spot, m: THREE.Matrix4) => void): void {
  const { highway } = city.roads;
  if (!highway) return;
  const lamps: Spot[] = [];
  const step = highway.length / Math.round(highway.length / 38);
  for (let s = step / 2; s < highway.length; s += step) lamps.push(highway.pointAt(s, 0));
  const lamp = new Model().add(new THREE.CylinderGeometry(0.08, 0.14, 9, 6), STEEL, 0, 4.5, 0);
  for (const z of [-1, 1]) lamp.box(STEEL, 0.08, 0.08, 2.6, 0, 9.05, z * 1.3, [z * -0.06, 0, 0]).box('#3f464b', 0.3, 0.12, 0.9, 0, 9.14, z * 2.8).box('#fff3cf', 0.22, 0.03, 0.7, 0, 9.07, z * 2.8);
  put(330, lamp.build(), lamps, stand);

  /** Знак стоит за ограждением лицом к своему потоку: внутренняя сторона едет по часовой стрелке, внешняя против. */
  const facing = (s: number, inner: boolean): Spot => {
    const p = highway.pointAt(s, (HIGHWAY.halfWidth + 1.5) * (inner ? -1 : 1));
    return { x: p.x, y: p.y, heading: p.heading + (inner ? Math.PI : 0) };
  };
  const post = (h: number, w: number, y: number) => new Model().box(STEEL, 0.07, y, 0.07, -0.06, y / 2, -w * 0.3).box(STEEL, 0.07, y, 0.07, -0.06, y / 2, w * 0.3).box('#8b9298', 0.04, h, w, -0.03, y, 0).build();
  const sign = (spots: Spot[], w: number, h: number, y: number, draw: (ctx: CanvasRenderingContext2D) => void) => {
    put(260, post(h, w, y), spots, stand);
    put(260, new THREE.PlaneGeometry(w, h).rotateY(Math.PI / 2).translate(0.01, y, 0), spots, stand, new THREE.MeshLambertMaterial({ map: picture(w / h, draw), alphaTest: 0.5 }));
  };

  sign(highway.gates.map((g) => facing(g - 75, true)), 3.4, 1.7, 3, (c) => {
    board(c, '#1f6fb8');
    c.font = '700 46px system-ui, sans-serif';
    c.fillText('Город', 108, 62);
    c.font = '600 24px system-ui, sans-serif';
    c.fillText('съезд 75 м', 109, 98);
    arrow(c);
  });
  const limits: Spot[] = [];
  const count = Math.max(4, Math.round(highway.length / 350));
  for (let i = 0; i < count; i++) for (const inner of [true, false]) limits.push(facing(((i + 0.35) * highway.length) / count, inner));
  sign(limits, 1.2, 1.2, 2.6, (c) => {
    c.fillStyle = '#d3302a';
    c.beginPath();
    c.arc(64, 64, 63, 0, 7);
    c.fill();
    c.fillStyle = '#fff';
    c.beginPath();
    c.arc(64, 64, 48, 0, 7);
    c.fill();
    c.fillStyle = '#15181b';
    c.textAlign = 'center';
    c.font = '700 60px system-ui, sans-serif';
    c.fillText('90', 64, 85);
  });

  // Стрелки на дугах: внешняя сторона поворачивает налево, внутренняя видит их через дорогу и поворачивает направо.
  const arcs: { s: number }[] = [];
  const arc = (Math.PI / 2) * HIGHWAY.radius;
  for (let q = 1; q <= 4; q++) for (let k = 0; k < 7; k++) arcs.push({ s: (q * highway.length) / 4 - arc * (0.08 + k * 0.14) });
  const chevron = (right: boolean) => (c: CanvasRenderingContext2D) => {
    c.fillStyle = '#d3302a';
    c.fillRect(0, 0, 128, 128);
    c.strokeStyle = '#fff';
    c.lineWidth = 26;
    c.beginPath();
    const tip = right ? 92 : 36;
    const tail = right ? 40 : 88;
    c.moveTo(tail, 8);
    c.lineTo(tip, 64);
    c.lineTo(tail, 120);
    c.stroke();
  };
  sign(arcs.map(({ s }) => facing(s, false)), 1.1, 1.1, 1.5, chevron(false));
  // Для внутренней стороны щиты стоят рядом, а не спина к спине, иначе один закрывает другой.
  const back = arcs.map(({ s }) => {
    const p = facing(s + 1.5, false);
    return { ...p, heading: p.heading + Math.PI };
  });
  sign(back, 1.1, 1.1, 1.5, chevron(true));
}

export function board(c: CanvasRenderingContext2D, color: string): void {
  c.fillStyle = '#fff';
  c.fillRect(0, 0, 256, 128);
  c.fillStyle = color;
  c.fillRect(5, 5, 246, 118);
  c.fillStyle = '#fff';
}

/** Стрелка вправо вниз: съезд. */
function arrow(c: CanvasRenderingContext2D): void {
  c.strokeStyle = '#fff';
  c.lineWidth = 13;
  c.beginPath();
  c.moveTo(28, 26);
  c.lineTo(84, 92);
  c.moveTo(86, 52);
  c.lineTo(86, 95);
  c.lineTo(42, 95);
  c.stroke();
}

export function picture(aspect: number, draw: (ctx: CanvasRenderingContext2D) => void): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 128 * aspect * 2;
  canvas.height = 256;
  const ctx = canvas.getContext('2d')!;
  ctx.scale(2, 2);
  draw(ctx);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 4;
  return texture;
}

/** Небо с облаками. Едет вместе с машиной и рисуется первым, за всем остальным. */
export function buildSky(): THREE.Mesh {
  const dome = new THREE.SphereGeometry(300, 32, 20).toNonIndexed();
  dome.deleteAttribute('uv');
  dome.deleteAttribute('normal');
  const at = dome.getAttribute('position');
  const colors = new Float32Array(at.count * 3);
  const low = new THREE.Color(COLORS.sky);
  const high = new THREE.Color('#5f9fd0');
  const c = new THREE.Color();
  for (let i = 0; i < at.count; i++) {
    // У горизонта цвет дымки, чтобы дальние дома в нём растворялись.
    const up = THREE.MathUtils.clamp((at.getY(i) / 300 - 0.03) / 0.6, 0, 1);
    colors.set(c.lerpColors(low, high, up ** 0.7).toArray(), i * 3);
  }
  dome.setAttribute('color', new THREE.BufferAttribute(colors, 3));

  const rng = new Rng(11);
  const clouds = new Model();
  for (let i = 0; i < 13; i++) {
    const a = (i / 13) * Math.PI * 2 + rng.range(-0.15, 0.15);
    const up = rng.range(0.24, 0.6);
    const size = rng.range(9, 17);
    for (let k = -2; k <= 2; k++) {
      const r = size * (1 - Math.abs(k) * 0.24) * rng.range(0.8, 1.1);
      const turn = a + (k * size * 0.95) / 255;
      const puff = new THREE.IcosahedronGeometry(r, 2).scale(1.25, 0.5, 1.25);
      clouds.add(puff, '#ffffff', Math.cos(turn) * 255 * Math.cos(up), 255 * Math.sin(up) + r * 0.2, Math.sin(turn) * 255 * Math.cos(up));
    }
  }
  const puffs = clouds.build();
  const normal = puffs.getAttribute('normal');
  const tone = puffs.getAttribute('color');
  const shade = new THREE.Color('#c3d3df');
  const white = new THREE.Color('#fbfdff');
  for (let i = 0; i < normal.count; i++) {
    c.lerpColors(shade, white, THREE.MathUtils.clamp(normal.getY(i) * 0.6 + 0.6, 0, 1));
    tone.setXYZ(i, c.r, c.g, c.b);
  }
  puffs.deleteAttribute('normal');

  const parts = [dome, puffs];
  const count = parts.reduce((n, g) => n + g.getAttribute('position').count, 0);
  const merged = new THREE.BufferGeometry();
  for (const name of ['position', 'color']) {
    const all = new Float32Array(count * 3);
    let to = 0;
    for (const g of parts) {
      all.set(g.getAttribute(name).array, to);
      to += g.getAttribute(name).array.length;
    }
    merged.setAttribute(name, new THREE.BufferAttribute(all, 3));
  }
  const sky = new THREE.Mesh(merged, new THREE.MeshBasicMaterial({ vertexColors: true, fog: false, side: THREE.DoubleSide }));
  sky.layers.set(DETAIL_LAYER);
  sky.frustumCulled = false;
  sky.renderOrder = -1;
  // Небо ближе дальних домов, поэтому его глубину забываем: всё нарисуется поверх.
  sky.onAfterRender = (renderer) => renderer.clearDepth();
  return sky;
}
