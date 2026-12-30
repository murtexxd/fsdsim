import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import type { City } from '../world/city.ts';
import { AUTOBAHN, type Country, type CountryRail } from '../world/country.ts';
import { HIGHWAY } from '../world/highway.ts';
import { shift, type LinePoint } from '../world/line.ts';
import type { Put } from './cityDetails.ts';
import { Model } from './model.ts';
import { band } from './surface.ts';

/** Кусок, который отсекается целиком, и шаг точек вдоль городских улиц, м. */
const PIECE = 160;
const STEP = 4;
/** Полуширина накатанной части полосы и ширина обочины, м. */
const TRACK = 1.35;
const VERGE = 1.5;
/** Накат лежит выше полотна, но ниже краски: в городе она ближе к асфальту, чем за ним. */
const TRACK_LIFT = { city: 0.022, country: 0.03 };
/** Перед концом городской полосы, у стоп-линии, тормозят: там следы темнее, м. */
const BRAKING = 16;

type Place = Pick<LinePoint, 'x' | 'y' | 'heading'> & { z?: number };

/** Накатанные колеи, гравий у края асфальта и профиль ограждений: только для глаз, камеры сети их не видят. */
export function addRoadDetails(put: Put, city: City): void {
  const pieces = new Map<string, THREE.BufferGeometry[]>();
  const wear = (points: Place[], brakes: boolean) => {
    for (let i = 0; i < points.length - 1; ) {
      const part = points.slice(i, i + Math.max(Math.round(PIECE / span(points)), 2));
      const key = `${Math.floor(part[0].x / PIECE)},${Math.floor(part[0].y / PIECE)}`;
      pieces.set(key, [...(pieces.get(key) ?? []), track(part, i, points.length, brakes)]);
      i += part.length - 1;
    }
  };

  const { roads } = city;
  const { highway, country } = roads;
  for (let lane = 0; lane < roads.nodeCount * 4; lane++) {
    if (!roads.hasRoad(lane >> 2, lane & 3) || (highway && roads.isHighway(lane))) continue;
    const length = roads.laneLength(lane);
    const from = 9;
    const count = Math.max(Math.round((length - from * 2) / STEP), 2);
    wear(Array.from({ length: count + 1 }, (_, i) => {
      const s = from + ((length - from * 2) * i) / count;
      return { ...roads.lanePoint(lane, s), heading: roads.laneHeading(lane, s) };
    }), true);
  }
  if (highway) {
    for (const side of [HIGHWAY.rightLane, HIGHWAY.leftLane, -HIGHWAY.leftLane, -HIGHWAY.rightLane]) {
      const count = Math.round(highway.length / STEP);
      wear(Array.from({ length: count + 1 }, (_, i) => highway.pointAt((highway.length * i) / count, side)), false);
    }
  }
  for (const { kind, line } of country?.strands ?? []) {
    if (kind === 'turn') continue;
    // У автобана линия идёт по правой полосе, остальные левее.
    for (let row = 0; row < (kind === 'autobahn' ? AUTOBAHN.lanes : 1); row++) wear(line.points.map((p) => shift(p, -row * AUTOBAHN.laneWidth)), false);
  }
  const rubber = band('track');
  for (const parts of pieces.values()) put(260, mergeGeometries(parts), [0], () => {}, rubber);

  addRails(put, [...(country?.rails ?? []), ...(highway?.rails ?? []).map((r) => ({ ...r, z: 0, slope: 0, kind: r.median ? ('median' as const) : ('steel' as const) }))]);
  if (country) addVerges(put, country);
}

function span(points: Place[]): number {
  return Math.max(Math.hypot(points[1].x - points[0].x, points[1].y - points[0].y), 0.5);
}

/** Лента вдоль точек. У каждой вершины: сколько метров вбок от середины, сколько вдоль и насколько лента видна. */
function ribbon(rows: { left: readonly number[]; right: readonly number[]; along: number; shown: number }[], from: number, to: number): THREE.BufferGeometry {
  const position: number[] = [];
  const spot: number[] = [];
  const index: number[] = [];
  rows.forEach(({ left, right, along, shown }, i) => {
    position.push(...left, ...right);
    spot.push(from, along, shown, to, along, shown);
    if (i < rows.length - 1) index.push(i * 2, i * 2 + 1, i * 2 + 2, i * 2 + 2, i * 2 + 1, i * 2 + 3);
  });
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(position, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(rows.flatMap(() => [0, 1, 0, 0, 1, 0]), 3));
  g.setAttribute('aBand', new THREE.Float32BufferAttribute(spot, 3));
  g.setIndex(index);
  return g;
}

const beside = (p: Place, right: number, up: number) => [p.x - Math.sin(p.heading) * right, (p.z ?? 0) + up, p.y + Math.cos(p.heading) * right];

/** Колеи одной полосы: к концам улицы сходят на нет, у стоп-линии темнеют. */
function track(part: Place[], first: number, total: number, brakes: boolean): THREE.BufferGeometry {
  const step = span(part);
  return ribbon(
    part.map((p, i) => {
      const along = (first + i) * step;
      const left = (total - 1 - first - i) * step;
      const shown = Math.min(along / 6, left / 3, 1) * (brakes && left < BRAKING ? 1 + (1 - left / BRAKING) * 0.9 : 1);
      const lift = p.z === undefined ? TRACK_LIFT.city : TRACK_LIFT.country;
      return { left: beside(p, -TRACK, lift), right: beside(p, TRACK, lift), along, shown };
    }),
    -TRACK,
    TRACK,
  );
}

/** Гравий и пыль между асфальтом и травой. Там, где рядом другая дорога, и на мостах его нет. */
function addVerges(put: Put, country: Country): void {
  const gravel = band('gravel');
  const pieces = new Map<string, THREE.BufferGeometry[]>();
  for (const { kind, line, left, right } of country.ribbons) {
    if (kind === 'turn') continue;
    for (const side of [-1, 1]) {
      const edge = side < 0 ? left : right;
      let run: Parameters<typeof ribbon>[0] = [];
      const finish = () => {
        if (run.length > 1) {
          run[0].shown = run[run.length - 1].shown = 0;
          const key = `${Math.floor(run[0].left[0] / PIECE)},${Math.floor(run[0].left[2] / PIECE)}`;
          pieces.set(key, [...(pieces.get(key) ?? []), ribbon(run, side < 0 ? VERGE : -0.25, side < 0 ? -0.25 : VERGE)]);
        }
        run = [];
      };
      for (let s = 0; s <= line.length; s += STEP) {
        const p = line.at(s);
        const out = shift(p, side * (edge + 0.8));
        if (p.z > 0.25 || country.clearance(out.x, out.y) < 0.7) {
          finish();
          continue;
        }
        const inner = beside(p, side * (edge - 0.25), 0.028);
        const outer = beside(p, side * (edge + VERGE), -0.085);
        run.push({ left: side < 0 ? outer : inner, right: side < 0 ? inner : outer, along: s, shown: 1 });
        if (run.length * STEP >= PIECE) {
          const last = run[run.length - 1];
          const key = `${Math.floor(last.left[0] / PIECE)},${Math.floor(last.left[2] / PIECE)}`;
          pieces.set(key, [...(pieces.get(key) ?? []), ribbon(run, side < 0 ? VERGE : -0.25, side < 0 ? -0.25 : VERGE)]);
          run = [{ ...last }];
        }
      }
      finish();
    }
  }
  for (const parts of pieces.values()) put(240, mergeGeometries(parts), [0], () => {}, gravel);
}

/** Камеры видят ограждения простыми брусками, человек видит на их месте волну из стали и бетонный профиль. */
function addRails(put: Put, rails: Pick<CountryRail, 'x' | 'y' | 'z' | 'heading' | 'slope' | 'length' | 'kind'>[]): void {
  const outline = (points: [number, number][]) => {
    const shape = new THREE.Shape(points.map(([z, y]) => new THREE.Vector2(z, y)));
    // Вытягивается вдоль x, длиной 1.
    return new THREE.ExtrudeGeometry(shape, { depth: 1, bevelEnabled: false }).translate(0, 0, -0.5).rotateY(Math.PI / 2);
  };
  const wave: [number, number][] = [[0.065, 0.45], [0.115, 0.5], [0.115, 0.55], [0.065, 0.6], [0.065, 0.64], [0.115, 0.69], [0.115, 0.74], [0.065, 0.79]];
  const steel = new Model().add(outline([...wave, ...wave.map(([z, y]): [number, number] => [-z, y]).reverse()]), '#aab1b5');
  const wall = new Model().add(outline([[0.42, 0], [0.42, 0.09], [0.29, 0.34], [0.235, 0.815], [-0.235, 0.815], [-0.29, 0.34], [-0.42, 0.09], [-0.42, 0]]), '#b4b6b3');
  for (const [kind, shape] of [['steel', steel], ['median', wall]] as const) {
    put(300, shape.build(), rails.filter((r) => r.kind === kind), (r, m) => {
      m.makeRotationFromEuler(new THREE.Euler(0, -r.heading, r.slope, 'YZX')).scale(new THREE.Vector3(r.length, 1, 1)).setPosition(r.x, r.z, r.y);
    });
  }
  // Отражатели на бетонной стенке.
  const cat = new Model().box('#ffb648', 0.06, 0.09, 0.5, 0, 0.7, 0);
  put(140, cat.build(), rails.filter((r) => r.kind === 'median').filter((_, i) => i % 3 === 0), (r, m) => {
    m.makeRotationFromEuler(new THREE.Euler(0, -r.heading, r.slope, 'YZX')).setPosition(r.x, r.z, r.y);
  });
}
