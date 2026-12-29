import { clamp, wrapAngle, type Rng, type Vec2 } from '../core/math.ts';
import { DIR_X, DIR_Y, ROAD, type RoadNetwork } from './roadNetwork.ts';

const STRAIGHT_STEP = 2;
const CURVE_STEP = 1;
const ARC_STEPS = 12;

/** Поворот на перекрёстке: разность направлений по модулю 4. */
export const TURN = { straight: 0, right: 1, left: 3 } as const;

/** Перекрёсток на маршруте. */
export interface Junction {
  /** Координата маршрута в turnInset метрах до центра перекрёстка. */
  s: number;
  node: number;
  /** Направление, с которого подъезжаем. */
  dir: number;
  turn: number;
}

/**
 * Маршрут: ломаная по оси правой полосы и текущее положение машины на ней.
 * Координата s (метры от старта) только растёт при продлении маршрута.
 */
export class Route {
  readonly roads: RoadNetwork;
  private xs: number[] = [];
  private ys: number[] = [];
  private ss: number[] = [];
  /** Шоссе ли участок, который начинается в этой точке. */
  private fast: boolean[] = [];
  /** Участки маршрута по порядку; это всё, что знает о нём навигатор. */
  readonly lanes: number[];
  readonly junctions: Junction[] = [];
  /** Координата s, на которой кончается каждый участок. */
  private readonly ends: number[] = [];
  private index = 0;

  /** Проекция машины на маршрут; обновляется в project(). */
  s = 0;
  /** Отклонение от оси полосы, + вправо. */
  lateral = 0;
  /** Расстояние до маршрута. */
  distance = 0;
  heading = 0;
  /** Направление маршрута в точке, которую последней вернул pointAt(). */
  pointHeading = 0;

  constructor(roads: RoadNetwork, startLane: number, startOffset: number) {
    this.roads = roads;
    if ((roads.isHighwayCorner(startLane >> 2) || roads.isCorner(startLane >> 2)) && startOffset < roads.inset(startLane >> 2)) {
      // Машина на дуге: маршрут начинается чуть раньше неё.
      const before = roads.beforeCorner(startLane);
      this.lanes = [before];
      this.addLane(before, roads.pitch - roads.inset(startLane >> 2) - 1);
      this.append(startLane);
      return;
    }
    this.lanes = [startLane];
    this.addLane(startLane, Math.min(startOffset, roads.pitch - roads.inset(roads.laneEnd(startLane)) - 1));
  }

  get onHighway(): boolean {
    return this.fast[this.index];
  }

  get length(): number {
    return this.ss[this.ss.length - 1];
  }

  get remaining(): number {
    return this.length - this.s;
  }

  /** Продлевает маршрут до случайной точки города кратчайшим путём. */
  extendRandom(rng: Rng, stay = false): void {
    const last = this.lanes[this.lanes.length - 1];
    if (this.roads.highway && this.roads.isHighway(last) && (stay || this.lanes.length < 3 || rng.chance(0.75))) {
      // По шоссе обычно едут дальше. А в начале маршрута до съезда может быть слишком близко, чтобы успеть затормозить.
      this.extendSame(rng, 5);
      return;
    }
    for (const lane of planRandomTrip(this.roads, this.lanes[this.lanes.length - 1], rng)) {
      this.append(lane);
    }
  }

  /**
   * Ведёт маршрут к точке на полосе и возвращает её координату s, или null, если туда не проехать.
   * Ближайшие метры не меняются: повернуть на них машина уже не успеет. А остановиться по пути может раньше.
   */
  steerTo(lane: number, offset: number, notice: number): number | null {
    const plan = this.planTo(lane, offset, notice);
    if (!plan) return null;
    this.cut(plan.keep);
    for (const next of plan.path) this.append(next);
    return this.find(this.lanes.length - 1, lane, offset);
  }

  /** Сколько примерно метров ехать до точки на полосе. */
  costTo(lane: number, offset: number, notice: number): number {
    const plan = this.planTo(lane, offset, notice);
    if (!plan) return Infinity;
    return plan.path.length ? this.ends[plan.keep] - this.s + (plan.path.length - 1) * this.roads.pitch + offset : this.find(plan.keep, lane, offset) - this.s;
  }

  private planTo(lane: number, offset: number, notice: number): { keep: number; path: number[] } | null {
    let keep = this.ends.findIndex((end) => end > this.s + notice);
    if (keep < 0) keep = this.lanes.length - 1;
    for (let i = this.ends.findIndex((end) => end > this.s); i >= 0 && i <= keep; i++) {
      if (this.lanes[i] === lane && this.find(i, lane, offset) > this.s + notice * 0.6) return { keep: i, path: [] };
    }
    // Начинает со следующих участков, поэтому найдёт и круг вокруг квартала обратно на эту же полосу.
    const { parent } = explore(this.roads, this.lanes[keep], true);
    if (parent[lane] === UNSEEN) return null;
    const path: number[] = [];
    for (let at = lane; at !== START; at = parent[at]) path.push(at);
    return { keep, path: path.reverse() };
  }

  /** Координата s ближайшей к точке полосы вершины на участке i. */
  private find(i: number, lane: number, offset: number): number {
    const p = this.roads.lanePoint(lane, offset);
    let best = this.ends[i];
    let bestDist = Infinity;
    for (let k = this.xs.length - 1; k >= 0 && this.ss[k] >= (this.ends[i - 1] ?? 0); k--) {
      if (this.ss[k] > this.ends[i]) continue;
      const d = Math.hypot(this.xs[k] - p.x, this.ys[k] - p.y);
      if (d < bestDist) [best, bestDist] = [this.ss[k], d];
    }
    return best;
  }

  /** Отрезает всё после участка keep. */
  private cut(keep: number): void {
    const end = this.ends[keep];
    let n = this.ss.length;
    while (n > 2 && this.ss[n - 1] > end + 1e-6) n--;
    this.xs.length = this.ys.length = this.ss.length = this.fast.length = n;
    this.lanes.length = this.ends.length = keep + 1;
    while (this.junctions.length && this.junctions[this.junctions.length - 1].s >= end - 1e-6) this.junctions.pop();
  }

  /** Продлевает маршрут случайным блужданием: дешевле, чем поездка к цели. */
  extendWalk(rng: Rng, steps: number): void {
    for (let i = 0; i < steps; i++) {
      const next = this.roads.nextLanes(this.lanes[this.lanes.length - 1]);
      this.append(next[rng.int(next.length)]);
    }
  }

  /** Продлевает так, чтобы остаться там же: на шоссе или в городе. */
  extendSame(rng: Rng, steps: number): void {
    const { roads } = this;
    for (let i = 0; i < steps; i++) {
      const last = this.lanes[this.lanes.length - 1];
      const next = roads.nextLanes(last);
      const same = next.filter((l) => roads.isHighway(l) === roads.isHighway(last));
      const from = same.length ? same : next;
      this.append(from.length > 1 ? from[rng.int(from.length)] : from[0]);
    }
  }

  /** Ближайший перекрёсток, в который машина ещё не въехала. */
  nextJunction(): Junction | null {
    while (this.junctions.length > 0 && this.junctions[0].s < this.s - 0.5) this.junctions.shift();
    return this.junctions[0] ?? null;
  }

  /** Забывает пройденное, чтобы бесконечная поездка не копила память. */
  trim(keepBehind = 30): void {
    let cut = 0;
    while (cut < this.index && this.ss[cut] < this.s - keepBehind) cut++;
    if (cut < 200) return;
    this.xs.splice(0, cut);
    this.ys.splice(0, cut);
    this.ss.splice(0, cut);
    this.fast.splice(0, cut);
    this.index -= cut;
  }

  /** Проецирует точку на маршрут, просматривая только участок рядом с прошлой проекцией. */
  project(x: number, y: number): void {
    const { xs, ys, ss } = this;
    const from = Math.max(this.index - 8, 0);
    const to = Math.min(this.index + 20, xs.length - 2);
    let best = Infinity;
    for (let i = from; i <= to; i++) {
      const sx = xs[i + 1] - xs[i];
      const sy = ys[i + 1] - ys[i];
      const len2 = sx * sx + sy * sy;
      const t = clamp(((x - xs[i]) * sx + (y - ys[i]) * sy) / len2, 0, 1);
      const ex = x - xs[i] - sx * t;
      const ey = y - ys[i] - sy * t;
      const d2 = ex * ex + ey * ey;
      if (d2 >= best) continue;
      best = d2;
      const len = Math.sqrt(len2);
      this.index = i;
      this.s = ss[i] + len * t;
      this.lateral = (sx * ey - sy * ex) / len;
      this.heading = Math.atan2(sy, sx);
    }
    this.distance = Math.sqrt(best);
  }

  /** Точка маршрута на координате s. */
  pointAt(s: number, out: Vec2): Vec2 {
    const { xs, ys, ss } = this;
    const last = ss.length - 1;
    let lo = 0;
    let hi = last;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (ss[mid] <= s) lo = mid;
      else hi = mid;
    }
    const t = clamp((s - ss[lo]) / (ss[hi] - ss[lo]), 0, 1);
    out.x = xs[lo] + (xs[hi] - xs[lo]) * t;
    out.y = ys[lo] + (ys[hi] - ys[lo]) * t;
    this.pointHeading = Math.atan2(ys[hi] - ys[lo], xs[hi] - xs[lo]);
    return out;
  }

  /** Обходит изломы впереди: расстояние до точки и кривизна в ней (1/м). */
  scanCurvature(maxDist: number, visit: (dist: number, curvature: number) => void): void {
    const { xs, ys, ss } = this;
    for (let i = this.index + 1; i < xs.length - 1 && ss[i] - this.s < maxDist; i++) {
      const a = Math.atan2(ys[i] - ys[i - 1], xs[i] - xs[i - 1]);
      const b = Math.atan2(ys[i + 1] - ys[i], xs[i + 1] - xs[i]);
      visit(Math.max(ss[i] - this.s, 0), Math.abs(wrapAngle(b - a)) / ((ss[i + 1] - ss[i - 1]) / 2));
    }
  }

  /** Точки от машины вперёд, для отрисовки. */
  forEachAhead(maxDist: number, visit: (x: number, y: number) => void): void {
    for (let i = this.index + 1; i < this.xs.length && this.ss[i] - this.s < maxDist; i++) {
      visit(this.xs[i], this.ys[i]);
    }
  }

  private append(lane: number): void {
    const from = this.lanes[this.lanes.length - 1];
    const turn = ((lane & 3) - (from & 3) + 4) % 4;
    // Плавный угол это не перекрёсток: дорога просто изгибается.
    if (!this.roads.isCorner(lane >> 2)) this.junctions.push({ s: this.length, node: lane >> 2, dir: from & 3, turn });
    this.addTurn(from, lane);
    this.addLane(lane, this.roads.inset(lane >> 2));
    this.lanes.push(lane);
  }

  private addLane(lane: number, from: number): void {
    const to = this.roads.pitch - this.roads.inset(this.roads.laneEnd(lane));
    const fast = this.roads.isHighway(lane);
    const steps = Math.max(Math.ceil((to - from) / (this.roads.isCurved(lane) ? CURVE_STEP : STRAIGHT_STEP)), 1);
    for (let i = 0; i <= steps; i++) {
      const p = this.roads.lanePoint(lane, from + ((to - from) * i) / steps);
      this.push(p.x, p.y, fast);
    }
    this.ends.push(this.length);
  }

  /** Дуга поворота. При движении прямо ничего не нужно: участки соединятся отрезком. */
  private addTurn(from: number, to: number): void {
    const d = from & 3;
    const turn = ((to & 3) - d + 4) % 4;
    if (turn === 0) return;
    if (this.roads.isCorner(to >> 2)) {
      for (const p of this.roads.cornerPath(from, ROAD.laneWidth / 2)) this.push(p.x, p.y, false);
      return;
    }
    const side = turn === 1 ? 1 : -1;
    const inset = this.roads.inset(to >> 2);
    const radius = inset - side * this.roads.laneSide(from);
    const start = this.roads.lanePoint(from, this.roads.pitch - inset);
    const steps = Math.max(ARC_STEPS, Math.ceil(radius / 2));
    const fast = this.roads.isHighway(from) && this.roads.isHighway(to);
    const cx = start.x - DIR_Y[d] * side * radius;
    const cy = start.y + DIR_X[d] * side * radius;
    const a0 = Math.atan2(start.y - cy, start.x - cx);
    for (let i = 1; i < steps; i++) {
      const a = a0 + (side * (Math.PI / 2) * i) / steps;
      this.push(cx + Math.cos(a) * radius, cy + Math.sin(a) * radius, fast);
    }
  }

  private push(x: number, y: number, fast: boolean): void {
    const n = this.xs.length;
    if (n === 0) {
      this.ss.push(0);
    } else {
      const step = Math.hypot(x - this.xs[n - 1], y - this.ys[n - 1]);
      if (step < 1e-6) return;
      this.ss.push(this.ss[n - 1] + step);
    }
    this.xs.push(x);
    this.ys.push(y);
    this.fast.push(fast);
  }
}

const UNSEEN = -1;
const START = -2;

/** Обход полос в ширину без разворотов. loop: до самой start тоже нужно доехать, а не считать, что мы уже там. */
function explore(roads: RoadNetwork, start: number, loop = false): { parent: Int32Array; depth: Int32Array; queue: number[] } {
  const parent = new Int32Array(roads.nodeCount * 4).fill(UNSEEN);
  const depth = new Int32Array(roads.nodeCount * 4);
  const queue = [start];
  if (!loop) parent[start] = start;
  for (let i = 0; i < queue.length; i++) {
    for (const next of roads.nextLanes(queue[i])) {
      if (parent[next] !== UNSEEN) continue;
      parent[next] = loop && i === 0 ? START : queue[i];
      depth[next] = depth[queue[i]] + 1;
      queue.push(next);
    }
  }
  return { parent, depth, queue };
}

/** Кратчайший путь (BFS без разворотов) до случайной полосы не ближе трёх кварталов. */
function planRandomTrip(roads: RoadNetwork, start: number, rng: Rng): number[] {
  const { parent, depth, queue } = explore(roads, start);
  const far = queue.filter((lane) => depth[lane] >= 3);
  let targets = far.length > 0 ? far : queue.slice(1);
  // В городе с шоссе часть поездок ведёт на него.
  if (roads.highway && rng.chance(0.4)) targets = targets.filter((lane) => roads.isHighway(lane));
  const path: number[] = [];
  for (let lane = targets[rng.int(targets.length)]; lane !== start; lane = parent[lane]) path.push(lane);
  return path.reverse();
}
