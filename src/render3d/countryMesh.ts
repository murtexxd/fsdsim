import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { Rng } from '../core/math.ts';
import { COLORS } from '../render/palette.ts';
import type { City } from '../world/city.ts';
import { AUTOBAHN, LAND, type Bridge, type Country, type CountryRail, type Ribbon } from '../world/country.ts';
import { shift, type Line, type LinePoint } from '../world/line.ts';
import type { Put, Spot, StandingPlace } from './cityDetails.ts';
import { board, picture } from './cityDetails.ts';
import { instanced } from './cityMesh.ts';
import { Model } from './model.ts';
import { surface } from './surface.ts';

/** Длина куска дороги, который отсекается целиком, м. */
const PIECE = 200;
/** Где лежит трава, м. */
const GROUND = -0.12;
const DECK = 0.6;
const CONCRETE = '#a9acab';
const STEEL = '#6f777d';
/** У перекрытий свои высоты, чтобы полотна не мерцали друг сквозь друга. */
const LIFT: Record<Ribbon['kind'], number> = { turn: 0.006, ramp: 0.01, autobahn: 0.014, land: 0.018 };

type V3 = readonly [number, number, number];

/** Полоса между двумя линиями. Лицом туда, где a слева по ходу, а b справа. */
function strip(a: V3[], b: V3[]): THREE.BufferGeometry {
  const position = new Float32Array(a.length * 6);
  const index: number[] = [];
  a.forEach((p, i) => {
    position.set(p, i * 6);
    position.set(b[i], i * 6 + 3);
    if (i < a.length - 1) index.push(i * 2, i * 2 + 1, i * 2 + 2, i * 2 + 2, i * 2 + 1, i * 2 + 3);
  });
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(position, 3));
  out.setIndex(index);
  out.computeVertexNormals();
  return out;
}

const edge = (line: Line, right: number, up: number): V3[] => line.points.map((p) => at(shift(p, right), p.z + up));
const at = (p: LinePoint, height: number): V3 => [p.x, height, p.y];

/** Полотно, краска, мосты с насыпями и ограждения. Это видят и люди, и камеры сети. */
export function addCountryRoads(group: THREE.Group, country: Country): void {
  const one = (parts: THREE.BufferGeometry[], material: THREE.Material, shadow = false) => {
    if (parts.length) instanced(group, mergeGeometries(parts), material, [0], () => {}, shadow);
  };
  const asphalt = surface(COLORS.asphalt, 'asphalt');
  for (const { line, left, right, kind } of country.ribbons) {
    for (let s = 0; s < line.length; s += PIECE) {
      const piece = line.slice(s, Math.min(s + PIECE, line.length));
      one([strip(edge(piece, -left, LIFT[kind]), edge(piece, right, LIFT[kind]))], asphalt);
    }
  }

  // Краска склеена по участкам местности: штрихов тысячи, а вызовов отрисовки десятки.
  const paint = new Map<string, THREE.BufferGeometry[]>();
  const put = (line: Line, width: number) => {
    const [p] = line.points;
    const key = `${Math.floor(p.x / PIECE)},${Math.floor(p.y / PIECE)}`;
    const cell = paint.get(key) ?? [];
    cell.push(strip(edge(line, -width / 2, 0.045), edge(line, width / 2, 0.045)));
    paint.set(key, cell);
  };
  for (const { line, width, dash, gap } of country.stripes) {
    const step = dash || PIECE / 2;
    for (let s = 0; s + (dash ? dash / 2 : 0.5) < line.length; s += step + gap) put(line.slice(s, Math.min(s + step, line.length)), width);
  }
  const marking = surface(COLORS.marking, 'marking');
  for (const parts of paint.values()) one(parts, marking);
  instanced(group, new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2), marking, country.stops, (k, m) => {
    m.makeRotationY(-(k.turn ?? 0)).scale(new THREE.Vector3(k.w, 1, k.d)).setPosition(k.x, 0.045, k.y);
  });

  const concrete = new THREE.MeshLambertMaterial({ color: CONCRETE, side: THREE.DoubleSide });
  const grass = surface(COLORS.grass, 'grass');
  for (const bridge of country.bridges) {
    const { stone, earth } = buildBridge(bridge);
    one(stone, concrete, true);
    one(earth, grass);
  }

  const rails = (kind: CountryRail['kind']) => country.rails.filter((r) => r.kind === kind);
  const beam = (list: CountryRail[], height: number, width: number, y: number) =>
    instanced(group, new THREE.BoxGeometry(1, 1, 1), new THREE.MeshLambertMaterial({ color: COLORS.barrier }), list, (r, m) => {
      m.makeRotationFromEuler(new THREE.Euler(0, -r.heading, r.slope, 'YZX')).scale(new THREE.Vector3(r.length, height, width)).setPosition(r.x, r.z + y, r.y);
    });
  beam(rails('median'), 0.8, 0.45, 0.4);
  beam(rails('steel'), 0.32, 0.1, 0.62);
  instanced(group, new THREE.BoxGeometry(0.12, 0.7, 0.12), new THREE.MeshLambertMaterial({ color: COLORS.pole }), rails('steel'), (r, m) => {
    m.setPosition(r.x, r.z + 0.35, r.y);
  });
}

function buildBridge({ line, from, to, walls }: Bridge): { stone: THREE.BufferGeometry[]; earth: THREE.BufferGeometry[] } {
  const half = LAND.half + 0.5;
  const deck = line.slice(from, to);
  const stone = [strip(edge(deck, half, -DECK), edge(deck, -half, -DECK))];
  const earth: THREE.BufferGeometry[] = [];
  for (const side of [-1, 1]) {
    stone.push(strip(edge(deck, side * half, 0.02), edge(deck, side * half, -DECK)));
    stone.push(strip(edge(deck, side * LAND.half, 0.02), edge(deck, side * half, 0.02)));
  }
  const middle = line.at((from + to) / 2);
  if (!walls) {
    // Опоры на разделителе автобана.
    for (const side of [-3, 0, 3]) {
      const p = shift(middle, side);
      stone.push(new THREE.CylinderGeometry(0.35, 0.35, middle.z - DECK, 10).translate(p.x, (middle.z - DECK) / 2, p.y).deleteAttribute('uv'));
    }
  }
  for (const [a, b, end] of [[Math.max(from - 76, 0), from, from], [to, Math.min(to + 76, line.length), to]]) {
    const bank = line.slice(a, b);
    const reach = (p: LinePoint) => half + (walls ? 0 : p.z * 1.7);
    for (const side of [-1, 1]) {
      const top = edge(bank, side * half, 0.02);
      const foot = bank.points.map((p) => at(shift(p, side * reach(p)), GROUND));
      (walls ? stone : earth).push(side > 0 ? strip(top, foot) : strip(foot, top));
      stone.push(strip(edge(bank, side * LAND.half, 0.015), edge(bank, side * half, 0.02)));
    }
    // Торец насыпи под мостом.
    const p = line.at(end);
    const corner = (side: number, height: number) => at(shift(p, side), height);
    stone.push(strip([corner(-reach(p), GROUND), corner(-half, p.z), corner(half, p.z), corner(reach(p), GROUND)], [-reach(p), -half, half, reach(p)].map((side) => corner(side, GROUND))));
  }
  return { stone, earth };
}

/** Знаки, столбики, поля и крыши: только для глаз, камеры сети их не видят. */
export function addCountryDetails(put: Put, city: City, country: Country, stand: StandingPlace): void {
  const rng = new Rng(city.options.seed ^ 0xfa12);
  const posts: Spot[] = [];
  for (const line of country.land) {
    for (let s = 40; s < line.length - 20; s += 25) {
      const p = line.at(s);
      if (p.z > 0.4) continue;
      for (const side of [-1, 1]) {
        const q = shift(p, side * (LAND.half + 0.9));
        if (country.clearance(q.x, q.y) > 0.5) posts.push({ x: q.x, y: q.y, heading: p.heading + (side > 0 ? Math.PI : 0) });
      }
    }
  }
  const { autobahn } = country;
  for (let s = 0; s < autobahn.length; s += 50) {
    for (const side of [-1, 1]) {
      const p = shift(autobahn.at(s), side * (AUTOBAHN.edge + 1.1));
      if (country.clearance(p.x, p.y) > 0.5) posts.push({ x: p.x, y: p.y, heading: p.heading + (side > 0 ? Math.PI : 0) });
    }
  }
  put(150, new Model().box('#f1f1ec', 0.1, 1, 0.12, 0, 0.42, 0).box('#1b1d1f', 0.11, 0.2, 0.13, 0, 0.78, 0).box('#ffb347', 0.12, 0.09, 0.05, 0, 0.79, 0).build(), posts, stand);

  addSigns(put, country, stand);
  addFields(put, city, country, rng, stand);

  // У сельских домов скатные крыши.
  const houses = city.obstacles.filter((o) => o.kind === 'building' && o.minX > city.max);
  const gable = new THREE.Shape([new THREE.Vector2(-0.56, 0), new THREE.Vector2(0.56, 0), new THREE.Vector2(0, 0.42)]);
  const roof = new THREE.ExtrudeGeometry(gable, { depth: 1.08, bevelEnabled: false }).translate(0, 0, -0.54);
  put(420, roof, houses, (o, m, c) => {
    const w = o.maxX - o.minX;
    const d = o.maxY - o.minY;
    if (w > d) m.makeRotationY(Math.PI / 2).scale(new THREE.Vector3(d, d, w));
    else m.makeScale(w, w, d);
    m.setPosition((o.minX + o.maxX) / 2, o.height, (o.minY + o.maxY) / 2);
    c.set(o.tint > 0.5 ? '#9c4a35' : '#7b4a3c');
  }, new THREE.MeshLambertMaterial(), true);
}

function addSigns(put: Put, country: Country, stand: StandingPlace): void {
  const { autobahn, stops, strands, exits } = country;
  const sign = (spots: Spot[], w: number, h: number, y: number, draw: (c: CanvasRenderingContext2D) => void) => {
    if (!spots.length) return;
    const legs = new Model().box(STEEL, 0.08, y, 0.08, -0.06, y / 2, -w * 0.3).box(STEEL, 0.08, y, 0.08, -0.06, y / 2, w * 0.3).box('#8b9298', 0.04, h * 0.7, w * 0.7, -0.03, y, 0);
    put(300, legs.build(), spots, stand);
    const map = picture(w / h, draw);
    put(300, new THREE.PlaneGeometry(w, h).rotateY(Math.PI / 2).translate(0.01, y, 0), spots, stand, new THREE.MeshLambertMaterial({ map, alphaTest: 0.5 }));
  };
  /** Справа от своего потока, лицом к нему. */
  const beside = (s: number, way: number): Spot => {
    const { length } = autobahn;
    const p = autobahn.at(((s % length) + length) % length);
    const q = shift(p, (way === 0 ? 1 : -1) * (AUTOBAHN.edge + 3.2));
    return { x: q.x, y: q.y, heading: p.heading + (way === 0 ? Math.PI : 0) };
  };
  const before = (e: { s: number; way: number }, d: number) => beside(e.s - d * (e.way === 0 ? 1 : -1), e.way);
  const text = (c: CanvasRenderingContext2D, value: string, x: number, y: number, size: number) => {
    c.font = `700 ${size}px system-ui, sans-serif`;
    c.fillText(value, x, y, 250 - x);
  };
  for (const name of ['Nord', 'Süd']) {
    const here = exits.filter((e) => e.name === name);
    sign(here.map((e) => before(e, 500)), 6, 3, 3.6, (c) => {
      board(c, '#1f5fa8');
      text(c, `Neuroheim ${name}`, 14, 50, 30);
      text(c, 'Ausfahrt 500 m', 14, 98, 30);
    });
    sign(here.map((e) => before(e, -8)), 5, 2.5, 3.4, (c) => {
      board(c, '#1f5fa8');
      text(c, 'Ausfahrt', 14, 56, 40);
      text(c, `${name} ↗`, 14, 104, 38);
    });
  }
  for (const bars of [3, 2, 1]) {
    sign(exits.map((e) => before(e, bars * 100)), 0.9, 1.8, 1.4, (c) => {
      c.fillStyle = '#1f5fa8';
      c.fillRect(0, 0, 64, 128);
      c.strokeStyle = '#fff';
      c.lineWidth = 11;
      for (let i = 0; i < bars; i++) {
        c.beginPath();
        c.moveTo(6, 116 - i * 34);
        c.lineTo(58, 88 - i * 34);
        c.stroke();
      }
    });
  }

  // Въезд на автобан и указатели к нему на Landstraße.
  const entries = strands.filter((s) => s.merge < Infinity).map(({ line }) => {
    const p = shift(line.at(14), 4.6);
    return { x: p.x, y: p.y, heading: p.heading + Math.PI };
  });
  sign(entries, 1.6, 1.6, 2.4, (c) => {
    c.fillStyle = '#1f5fa8';
    c.fillRect(0, 0, 128, 128);
    c.strokeStyle = '#fff';
    c.lineWidth = 9;
    c.beginPath();
    for (const side of [-1, 1]) {
      c.moveTo(64 + side * 8, 20);
      c.lineTo(64 + side * 24, 112);
    }
    c.moveTo(22, 52);
    c.lineTo(106, 52);
    c.stroke();
  });
  const roads = strands.filter((s) => s.kind === 'land');
  const roadside = (line: Line, s: number): Spot => {
    const p = shift(line.at(s), LAND.half - LAND.lane + 2);
    return { x: p.x, y: p.y, heading: p.heading + Math.PI };
  };
  const toRamp = roads.filter((s) => s.next.some((n) => country.strand(n)!.next.some((k) => country.strand(k)?.merge !== Infinity)) && s.line.length > 150);
  sign(toRamp.map((s) => roadside(s.line, s.line.length - 95)), 3.2, 1.6, 2.6, (c) => {
    board(c, '#1f5fa8');
    text(c, 'A 7', 18, 60, 50);
    text(c, 'Autobahn', 18, 106, 34);
  });
  sign(roads.filter((s) => s.line.length > 180).map((s) => roadside(s.line, 30)), 1.1, 1.1, 2.3, (c) => {
    for (const [r, color] of [[63, '#d3302a'], [48, '#ffffff']] as const) {
      c.fillStyle = color;
      c.beginPath();
      c.arc(64, 64, r, 0, 7);
      c.fill();
    }
    c.fillStyle = '#15181b';
    c.textAlign = 'center';
    text(c, '100', 64, 82, 48);
  });
  const gates = country.gates.map((g) => {
    const { line } = country.strand(g.in)!;
    const s = line.length - 95;
    return roadside(line, s);
  });
  sign(gates.filter((g) => country.clearance(g.x, g.y) > 0), 2.6, 1.3, 2.2, (c) => {
    c.fillStyle = '#15181b';
    c.fillRect(0, 0, 256, 128);
    c.fillStyle = '#f2c230';
    c.fillRect(5, 5, 246, 118);
    c.fillStyle = '#15181b';
    text(c, 'Neuroheim', 22, 78, 42);
  });
  // Уступи дорогу.
  const yields = stops.map((k): Spot => {
    const heading = k.turn ?? 0;
    return { x: k.x - Math.sin(heading) * 4.2, y: k.y + Math.cos(heading) * 4.2, heading: heading + Math.PI };
  });
  sign(yields, 1.2, 1.2, 2.3, (c) => {
    for (const [r, color] of [[0, '#d3302a'], [22, '#ffffff']] as const) {
      c.fillStyle = color;
      c.beginPath();
      c.moveTo(4 + r, 8 + r * 0.6);
      c.lineTo(124 - r, 8 + r * 0.6);
      c.lineTo(64, 118 - r * 1.2);
      c.fill();
    }
  });
}

/** Поля разного цвета там, где нет дорог, деревьев и домов. */
function addFields(put: Put, city: City, country: Country, rng: Rng, stand: StandingPlace): void {
  const { minY, maxX, maxY } = country.bounds;
  const solid = city.obstacles.filter((o) => (o.kind === 'tree' || o.kind === 'building') && o.maxX > city.max);
  const fields: (Spot & { w: number; d: number; color: string })[] = [];
  for (let i = 0; i < 700 && fields.length < 120; i++) {
    const x = rng.range(city.max + 30, maxX - 30);
    const y = rng.range(minY + 30, maxY - 30);
    const w = rng.range(45, 120);
    const d = rng.range(35, 80);
    const heading = Math.round(rng.range(0, 6)) * 0.12;
    const reach = Math.hypot(w, d) / 2;
    if (fields.some((f) => Math.hypot(f.x - x, f.y - y) < reach + Math.hypot(f.w, f.d) / 2)) continue;
    if (solid.some((o) => Math.hypot(o.minX - x, o.minY - y) < reach * 0.9)) continue;
    let free = true;
    for (let a = -0.5; a <= 0.5; a += 0.125) {
      for (let b = -0.5; b <= 0.5; b += 0.125) {
        const px = x + Math.cos(heading) * a * w - Math.sin(heading) * b * d;
        const py = y + Math.sin(heading) * a * w + Math.cos(heading) * b * d;
        if (country.clearance(px, py) < 14) free = false;
      }
    }
    if (free) fields.push({ x, y, heading, w, d, color: ['#c9b56a', '#a8b45f', '#7d9a4f', '#b79a63', '#d2c24a'][rng.int(5)] });
  }
  const soil = new THREE.MeshLambertMaterial({ polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4 });
  put(420, new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2), fields, (f, m, c) => {
    stand(f, m);
    m.scale(new THREE.Vector3(f.w, 1, f.d)).setPosition(f.x, -0.05, f.y);
    c.set(f.color);
  }, soil);
}
