import type { Simulation } from '../core/simulation.ts';
import { DEFAULT_VEHICLE, type Vehicle } from '../core/vehicle.ts';
import { centerDashes, crosswalkStripes, stopLines, type Mark } from '../world/markings.ts';
import { DIR_X, DIR_Y } from '../world/roadNetwork.ts';
import type { City } from '../world/city.ts';
import { CAR_FIELDS, listObjects, PERSON_FIELDS } from './objects.ts';
import { FAR, LAYER, VIEW } from './viewGrid.ts';

const marksByCity = new WeakMap<City, Map<number, Mark[]>>();

/**
 * Правильный вид сверху вокруг машины: по нему сеть учится понимать камеры.
 * Это ответ для обучения. На вход сети и на экран он не попадает.
 */
export function drawTruth(sim: Simulation, out: Uint8Array, { cars, people } = listObjects(sim)): void {
  const { city, traffic, vehicle: me } = sim;
  const cos = Math.cos(me.heading);
  const sin = Math.sin(me.heading);
  for (let r = 0, k = 0; r < VIEW.rows; r++) {
    const f = VIEW.ahead - (r + 0.5) * VIEW.cell;
    for (let c = 0; c < VIEW.cols; c++, k++) {
      const s = (c + 0.5) * VIEW.cell - VIEW.side;
      out[k] = city.isPaved(me.x + cos * f - sin * s, me.y + sin * f + cos * s) ? LAYER.road : 0;
    }
  }

  const put = (x: number, y: number, layer: number) => {
    const dx = x - me.x;
    const dy = y - me.y;
    const r = Math.floor((VIEW.ahead - (dx * cos + dy * sin)) / VIEW.cell);
    const c = Math.floor((dy * cos - dx * sin + VIEW.side) / VIEW.cell);
    if (r >= 0 && c >= 0 && r < VIEW.rows && c < VIEW.cols) out[r * VIEW.cols + c] |= layer;
  };

  putMarks(city, me, VIEW.ahead + 5, 0.25, put);
  const fill = (x: number, y: number, heading: number, length: number, width: number, layer: number) => {
    const vc = Math.cos(heading);
    const vs = Math.sin(heading);
    for (let a = -length / 2; a <= length / 2; a += 0.3) {
      for (let b = -width / 2; b <= width / 2; b += 0.3) put(x + vc * a - vs * b, y + vs * a + vc * b, layer);
    }
  };
  for (let i = 0; i < cars.length; i += CAR_FIELDS) {
    const [f, s, heading, , , hidden] = cars.subarray(i, i + CAR_FIELDS);
    if (hidden === 0) fill(me.x + cos * f - sin * s, me.y + sin * f + cos * s, me.heading + heading, DEFAULT_VEHICLE.length, DEFAULT_VEHICLE.width, LAYER.car);
  }
  for (const bay of city.parking.near(me.x, me.y, VIEW.ahead)) {
    for (const { kind, x, y, dir, car } of bay.slots) {
      if (car || !visible(sim, x, y)) continue;
      const heading = (dir * Math.PI) / 2;
      // Свободное место закрашено не до линий, чтобы соседние места не слиплись.
      fill(x, y, heading, kind === 'parallel' ? 5 : 4.2, 1.7, LAYER.slot);
    }
  }
  for (const node of city.signals.near(me.x, me.y, VIEW.ahead)) {
    for (const h of city.signals.heads(node)) {
      // Огни видны, только если светофор повёрнут к нам.
      const dx = h.x - me.x;
      const dy = h.y - me.y;
      if (dx * DIR_X[h.dir] + dy * DIR_Y[h.dir] < Math.hypot(dx, dy) * 0.5 || !visible(sim, h.x, h.y)) continue;
      const layer = LAYER[city.signals.light(node, h.dir, traffic.time)];
      for (const a of [-0.5, 0, 0.5]) for (const b of [-0.5, 0, 0.5]) put(h.x + a, h.y + b, layer);
    }
  }
  for (let i = 0; i < people.length; i += PERSON_FIELDS) {
    const [f, s, , , hidden] = people.subarray(i, i + PERSON_FIELDS);
    if (hidden !== 0) continue;
    // Человек уже одной клетки, поэтому отмечаем его чуть шире.
    for (const a of [-0.4, 0, 0.4]) for (const b of [-0.4, 0, 0.4]) put(me.x + cos * f - sin * s + a, me.y + sin * f + cos * s + b, LAYER.person);
  }
}

/** То же для дальней сетки, но только дорога и разметка: машины там сеть учит по списку. */
export function drawFarTruth({ city, vehicle: me }: Simulation, out: Uint8Array): void {
  const cos = Math.cos(me.heading);
  const sin = Math.sin(me.heading);
  for (let r = 0, k = 0; r < FAR.rows; r++) {
    const f = FAR.ahead - (r + 0.5) * FAR.cell;
    for (let c = 0; c < FAR.cols; c++, k++) {
      const s = (c + 0.5) * FAR.cell - FAR.side;
      out[k] = city.isPaved(me.x + cos * f - sin * s, me.y + sin * f + cos * s) ? LAYER.road : 0;
    }
  }
  putMarks(city, me, FAR.ahead + 5, 0.5, (x, y, layer) => {
    const dx = x - me.x;
    const dy = y - me.y;
    const r = Math.floor((FAR.ahead - (dx * cos + dy * sin)) / FAR.cell);
    const c = Math.floor((dy * cos - dx * sin + FAR.side) / FAR.cell);
    if (r >= 0 && c >= 0 && r < FAR.rows && c < FAR.cols) out[r * FAR.cols + c] |= layer;
  });
}

/** Обходит всю краску не дальше reach от машины точками через step м. */
function putMarks(city: City, me: Vehicle, reach: number, step: number, put: (x: number, y: number, layer: number) => void): void {
  const turned: Mark[] = [];
  for (const m of marksNear(city, me, reach)) {
    if (m.turn !== undefined) {
      turned.push(m);
      continue;
    }
    for (let x = -m.w / 2 + 0.05; x < m.w / 2; x += step) {
      for (let y = -m.d / 2 + 0.05; y < m.d / 2; y += step) put(m.x + x, m.y + y, LAYER.marking);
    }
  }
  for (const m of [...turned, ...(city.roads.highway?.marks ?? []), ...(city.roads.country?.marks ?? [])]) {
    if (Math.abs(m.x - me.x) > reach || Math.abs(m.y - me.y) > reach) continue;
    const mc = Math.cos(m.turn ?? 0);
    const ms = Math.sin(m.turn ?? 0);
    for (let a = -m.w / 2; a <= m.w / 2; a += step) put(m.x + mc * a, m.y + ms * a, LAYER.marking);
  }
}

/** Сигнал светофора для нашего направления: 0 нет, 1 красный, 2 жёлтый, 3 зелёный. */
export function lightAhead(sim: Simulation): number {
  const junction = sim.route.nextJunction();
  if (!junction || junction.s - sim.route.s > 40 || !sim.city.signals.has(junction.node)) return 0;
  return { red: 1, yellow: 2, green: 3 }[sim.city.signals.light(junction.node, junction.dir, sim.traffic.time)];
}

/** Не требуем видеть то, что закрыто домом. */
function visible({ vehicle: me, city }: Simulation, x: number, y: number): boolean {
  const dist = Math.hypot(x - me.x, y - me.y);
  if (dist > VIEW.ahead + 5) return false;
  if (dist < 1) return true;
  return city.sight.raycast(me.x, me.y, (x - me.x) / dist, (y - me.y) / dist, dist) >= dist - 0.5;
}

function marksNear(city: City, me: Vehicle, reach: number): Mark[] {
  let cache = marksByCity.get(city);
  if (!cache) marksByCity.set(city, (cache = new Map()));
  const { roads, signals } = city;
  const out: Mark[] = [];
  const c0 = Math.max(Math.floor((me.x - reach) / roads.pitch), 0);
  const r0 = Math.max(Math.floor((me.y - reach) / roads.pitch), 0);
  for (let r = r0; r <= Math.min((me.y + reach) / roads.pitch, roads.rows - 1); r++) {
    for (let c = c0; c <= Math.min((me.x + reach) / roads.pitch, roads.cols - 1); c++) {
      const n = roads.node(c, r);
      let marks = cache.get(n);
      if (!marks) cache.set(n, (marks = [...centerDashes(roads, n), ...crosswalkStripes(roads, n), ...stopLines(roads, signals, n)]));
      out.push(...marks);
    }
  }
  for (const bay of city.parking.near(me.x, me.y, reach)) out.push(...bay.marks);
  return out;
}
