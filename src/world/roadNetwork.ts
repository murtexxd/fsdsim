import { clamp, type Rng, type Vec2 } from '../core/math.ts';
import { bendAt, randomBend, randomCorner, type Bend, type Corner } from './curves.ts';
import type { Vehicle } from '../core/vehicle.ts';
import { Country, GATE_ROWS, type Strand } from './country.ts';
import { CORNER_INSET, HIGHWAY, Highway } from './highway.ts';

/** Размеры дорог, м. */
export const ROAD = {
  laneWidth: 4,
  halfWidth: 4,
  /** Радиус скругления бордюра на перекрёстке. */
  cornerRadius: 6,
  /** За сколько метров до центра перекрёстка начинается поворот. */
  turnInset: 10,
} as const;

/** Направления: 0 +x, 1 +y, 2 -x, 3 -y. Поворот направо это +1. */
export const DIR_X = [1, 0, -1, 0] as const;
export const DIR_Y = [0, 1, 0, -1] as const;

/** Съезд с шоссе у каждого такого по счёту перекрёстка. */
const RAMP_EVERY = 3;
const STREET = 0;
const INNER = 1;
const OUTER = 2;

/**
 * Дороги города: узлы-перекрёстки на сетке, часть участков убрана.
 * Участок с направлением движения (lane) кодируется числом node * 4 + dir.
 */
export class RoadNetwork {
  readonly cols: number;
  readonly rows: number;
  readonly pitch: number;
  /** Шоссе по краю города или null. */
  highway: Highway | null = null;
  /** Загород с автобаном или null. Его полосы нумеруются после городских. */
  country: Country | null = null;
  /** Изогнутые улицы: ключ node * 4 + dir, где dir 0 или 1. */
  private readonly bends = new Map<number, Bend>();
  /** Плавные углы: first это направление первой улицы, вторая на четверть оборота правее. */
  private readonly corners = new Map<number, { shape: Corner; first: number }>();
  private readonly links: Uint8Array;
  /** Для каждой полосы: улица, внутренняя сторона шоссе (по часовой стрелке) или внешняя. */
  private readonly kinds: Uint8Array;

  constructor(cols: number, rows: number, pitch: number) {
    this.cols = cols;
    this.rows = rows;
    this.pitch = pitch;
    this.links = new Uint8Array(cols * rows * 4);
    this.kinds = new Uint8Array(cols * rows * 4);
    for (let n = 0; n < cols * rows; n++) {
      for (let d = 0; d < 4; d++) this.links[n * 4 + d] = this.neighbor(n, d) >= 0 ? 1 : 0;
    }
  }

  get nodeCount(): number {
    return this.cols * this.rows;
  }

  node(col: number, row: number): number {
    return row * this.cols + col;
  }

  nodeX(node: number): number {
    return (node % this.cols) * this.pitch;
  }

  nodeY(node: number): number {
    return Math.floor(node / this.cols) * this.pitch;
  }

  /** Всего номеров полос, вместе с загородными. */
  get laneCount(): number {
    return this.nodeCount * 4 + (this.country?.strands.length ?? 0);
  }

  /** Строит загород к востоку от города. Дорога туда идёт с двух перекрёстков, над шоссе по мосту. Вызывать после addHighway и до addCorners. */
  addCountry(): void {
    const ring = this.highway !== null;
    const col = this.cols - (ring ? 2 : 1);
    // Каждый третий ряд занят съездом с шоссе, номера 1, 4, 7... всегда свободны.
    const row = Math.max(Math.floor(((this.rows - 1) / 2 - GATE_ROWS / 2 - 1) / 3) * 3 + 1, 1);
    const edge = (this.cols - 1) * this.pitch;
    this.country = new Country(this.nodeCount * 4, edge, row * this.pitch, GATE_ROWS * this.pitch, [this.node(col, row), this.node(col, row + GATE_ROWS)], col * this.pitch, ring);
  }

  /** Загородная полоса или null, если это обычная городская. */
  strand(lane: number): Strand | null {
    return lane < this.nodeCount * 4 ? null : (this.country?.strand(lane) ?? null);
  }

  private gate(node: number) {
    return this.country?.gates.find((g) => g.node === node) ?? null;
  }

  /** Выходит ли из перекрёстка дорога в эту сторону, хотя бы и за город. */
  hasArm(node: number, dir: number): boolean {
    return this.hasRoad(node, dir) || (dir === 0 && this.gate(node) !== null);
  }

  laneLength(lane: number): number {
    return this.strand(lane)?.line.length ?? this.pitch;
  }

  /** Направление по сетке, 0..3. Загородная полоса у города идёт вдоль x. */
  laneDir(lane: number): number {
    if (lane < this.nodeCount * 4) return lane & 3;
    return this.country!.gates.some((g) => g.in === lane) ? 2 : 0;
  }

  /** Перекрёсток города, с которого начинается полоса, или -1. */
  laneStart(lane: number): number {
    if (lane < this.nodeCount * 4) return lane >> 2;
    return this.country!.gates.find((g) => g.out === lane)?.node ?? -1;
  }

  /** Высота дороги. now: прежняя высота, по ней ясно, на мосту машина или под ним. */
  heightAt(x: number, y: number, now: number): number {
    return this.country?.heightAt(x, y, now) ?? 0;
  }

  /** Ставит машину на высоту дороги под ней. */
  settle(v: Vehicle): void {
    if (!this.country || (v.z === 0 && v.x < this.country.bounds.minX - this.pitch)) return;
    const reach = v.params.wheelbase / 2;
    const cos = Math.cos(v.heading) * reach;
    const sin = Math.sin(v.heading) * reach;
    const front = this.heightAt(v.x + cos, v.y + sin, v.z);
    const back = this.heightAt(v.x - cos, v.y - sin, v.z);
    v.z = (front + back) / 2;
    v.slope = Math.atan2(front - back, reach * 2);
  }

  hasRoad(node: number, dir: number): boolean {
    return this.links[node * 4 + dir] === 1;
  }

  /** Превращает крайние дороги в шоссе. Улицы подходят к нему только на съездах. Вызывать до prune. */
  addHighway(): void {
    const last = this.cols - 1;
    const ramps: { x: number; y: number }[] = [];
    // Сторона dir идёт по часовой стрелке; город у неё справа.
    const starts = [this.node(0, 0), this.node(last, 0), this.node(last, last), this.node(0, last)];
    starts.forEach((start, dir) => {
      for (let i = 0, n = start; i < last; i++) {
        const next = this.neighbor(n, dir);
        this.kinds[n * 4 + dir] = INNER;
        this.kinds[next * 4 + ((dir + 2) % 4)] = OUTER;
        if (i > 0) {
          if (i % RAMP_EVERY === 2 && i < last - 1) ramps.push({ x: this.nodeX(n), y: this.nodeY(n) });
          else this.setRoad(n * 4 + ((dir + 1) % 4), 0);
        }
        n = next;
      }
    });
    this.highway = new Highway(last * this.pitch, ramps);
  }

  /**
   * Заменяет часть перекрёстков большими дугами и диагоналями. Вызывать до prune.
   */
  addCorners(rng: Rng): void {
    const nodes = rng.shuffle(Array.from({ length: this.nodeCount }, (_, n) => n).filter((n) => !this.onHighway(n)));
    // Углы города уже повороты, их скругляем все.
    nodes.sort((a, b) => +(this.degree(a) > 2) - +(this.degree(b) > 2));
    let left = Math.round(nodes.length / 7);
    for (const n of nodes) {
      const degree = this.degree(n);
      if (degree > 2 && left <= 0) break;
      if (this.gate(n)) continue;
      const around = [0, 1, 2, 3].map((d) => this.neighbor(n, d));
      if (around.some((m, d) => m >= 0 && (this.corners.has(m) || (this.onHighway(m) && this.hasRoad(n, d))))) continue;
      for (const first of rng.shuffle([0, 1, 2, 3])) {
        const keep = [first, (first + 1) % 4];
        if (!keep.every((d) => this.hasRoad(n, d))) continue;
        const cut = [0, 1, 2, 3].filter((d) => !keep.includes(d) && this.hasRoad(n, d));
        if (cut.some((d) => this.degree(around[d]) < 3)) continue;
        for (const d of cut) this.setRoad(n * 4 + d, 0);
        if (!this.isConnected()) {
          for (const d of cut) this.setRoad(n * 4 + d, 1);
          continue;
        }
        this.corners.set(n, { shape: randomCorner(rng), first });
        if (degree > 2) left--;
        break;
      }
    }
  }

  /** Изгибает часть улиц. Вызывать после prune. */
  addBends(fraction: number, rng: Rng): void {
    for (let n = 0; n < this.nodeCount; n++) {
      for (const dir of [0, 1]) {
        if (!this.hasRoad(n, dir)) continue;
        const m = this.neighbor(n, dir);
        if (this.onHighway(n) || this.onHighway(m) || this.corners.has(n) || this.corners.has(m) || !rng.chance(fraction)) continue;
        const bend = randomBend(rng);
        // Крайняя улица гнётся только внутрь города, снаружи для неё нет места.
        const line = dir === 0 ? Math.floor(n / this.cols) : n % this.cols;
        const edge = line === 0 ? 1 : line === (dir === 0 ? this.rows : this.cols) - 1 ? -1 : 0;
        if (edge !== 0) {
          bend.kind = 'bow';
          bend.height = Math.max(Math.abs(bend.height), 4) * edge * (dir === 0 ? 1 : -1);
        }
        this.bends.set(n * 4 + dir, bend);
      }
    }
  }

  isCorner(node: number): boolean {
    return this.corners.has(node);
  }

  /** На сколько метров плавный угол короче пути по сетке. */
  cornerCut(node: number): number {
    const shape = this.corners.get(node)?.shape;
    return shape ? shape.inset * 2 - shape.length : 0;
  }

  /** Проходит ли через квартал плавный угол. */
  crosses(col: number, row: number): boolean {
    // Направление первой улицы, если смотреть из угла квартала внутрь него.
    const inside = [this.node(col, row), this.node(col + 1, row), this.node(col + 1, row + 1), this.node(col, row + 1)];
    return inside.some((n, first) => this.corners.get(n)?.first === first);
  }

  /** Изогнут ли участок или один из его концов. */
  isCurved(lane: number): boolean {
    if (this.strand(lane)) return true;
    return this.bendOf(lane) !== null || this.corners.has(lane >> 2) || this.corners.has(this.laneEnd(lane));
  }

  /** Изогнут ли сам участок, а не его конец. */
  isBent(lane: number): boolean {
    return this.bendOf(lane) !== null;
  }

  /** Полоса, по которой к плавному углу подъезжают так, что угол сетки остаётся справа. */
  cornerEntry(node: number): number {
    const { first } = this.corners.get(node)!;
    return this.neighbor(node, first) * 4 + ((first + 2) % 4);
  }

  /** Точка на диагонали квартала у плавного угла: distance от угла сетки по каждой оси. */
  cornerTip(node: number, distance: number): { x: number; y: number } {
    return this.fromCorner(node, distance, distance);
  }

  /** Насколько точка заходит внутрь квартала с плавным углом, по ближней стороне. */
  cornerDepth(node: number, x: number, y: number): number {
    const { u, v } = this.toCorner(node, x, y);
    return Math.min(u, v);
  }

  private bendOf(lane: number): { bend: Bend; reversed: boolean } | null {
    const reversed = (lane & 3) > 1;
    const bend = this.bends.get(reversed ? this.laneEnd(lane) * 4 + (lane & 3) - 2 : lane);
    return bend ? { bend, reversed } : null;
  }

  /** Насколько ось улицы в этом месте правее прямой линии сетки и как круто уходит. */
  shiftAt(lane: number, along: number): { side: number; slope: number } {
    const found = this.bendOf(lane);
    if (!found) return { side: 0, slope: 0 };
    if (!found.reversed) return bendAt(found.bend, along, this.pitch);
    const { side, slope } = bendAt(found.bend, this.pitch - along, this.pitch);
    return { side: -side, slope };
  }

  /** Точка на оси дороги и направление движения в ней. На плавном углу не дальше его середины. */
  axisAt(lane: number, offset: number): { x: number; y: number; heading: number } {
    const n = lane >> 2;
    const d = lane & 3;
    const heading = (d * Math.PI) / 2;
    const from = this.corners.get(n);
    const end = this.laneEnd(lane);
    const to = this.corners.get(end);
    if (from && offset < from.shape.inset) {
      const p = from.shape.axis(offset);
      const right = d === from.first;
      return { ...this.fromCorner(n, right ? p.u : p.v, right ? p.v : p.u), heading: heading + (right ? -1 : 1) * p.tilt };
    }
    if (to && this.pitch - offset < to.shape.inset) {
      const p = to.shape.axis(this.pitch - offset);
      const first = (d + 2) % 4 === to.first;
      return { ...this.fromCorner(end, first ? p.u : p.v, first ? p.v : p.u), heading: heading + (first ? -1 : 1) * p.tilt };
    }
    const { side, slope } = this.shiftAt(lane, offset);
    return {
      x: this.nodeX(n) + DIR_X[d] * offset - DIR_Y[d] * side,
      y: this.nodeY(n) + DIR_Y[d] * offset + DIR_X[d] * side,
      heading: heading + Math.atan(slope),
    };
  }

  private fromCorner(node: number, u: number, v: number): { x: number; y: number } {
    const a = this.corners.get(node)!.first;
    const b = (a + 1) % 4;
    return { x: this.nodeX(node) + DIR_X[a] * u + DIR_X[b] * v, y: this.nodeY(node) + DIR_Y[a] * u + DIR_Y[b] * v };
  }

  private toCorner(node: number, x: number, y: number): { u: number; v: number } {
    const a = this.corners.get(node)!.first;
    const b = (a + 1) % 4;
    const dx = x - this.nodeX(node);
    const dy = y - this.nodeY(node);
    return { u: dx * DIR_X[a] + dy * DIR_Y[a], v: dx * DIR_X[b] + dy * DIR_Y[b] };
  }

  /** Линия через плавный угол для едущего по полосе from, на right метров правее оси. */
  cornerPath(from: number, right: number): { x: number; y: number; heading: number }[] {
    const node = this.laneEnd(from);
    const { shape, first } = this.corners.get(node)!;
    // Из первой улицы во вторую поворачивают налево, угол сетки остаётся справа.
    const left = ((from & 3) + 2) % 4 === first;
    const start = ((from & 3) * Math.PI) / 2;
    const path = shape.path(left ? right : -right);
    if (left) return path.map(({ u, v, tilt }) => ({ ...this.fromCorner(node, u, v), heading: start - tilt }));
    return path.reverse().map(({ u, v, tilt }) => ({ ...this.fromCorner(node, u, v), heading: start + Math.PI / 2 - tilt }));
  }

  /** Осевые линии всех дорог по одному разу, для карт и разметки. Плавный угол это отдельная линия. */
  axisLines(node: number): { x: number; y: number; heading: number }[][] {
    const out = [];
    for (const dir of [0, 1]) {
      if (!this.hasRoad(node, dir)) continue;
      const lane = node * 4 + dir;
      const from = this.corners.get(node)?.shape.inset ?? 0;
      const to = this.pitch - (this.corners.get(this.laneEnd(lane))?.shape.inset ?? 0);
      const line = [];
      const steps = this.bendOf(lane) ? 35 : 1;
      for (let i = 0; i <= steps; i++) line.push(this.axisAt(lane, from + ((to - from) * i) / steps));
      out.push(line);
    }
    if (this.corners.has(node)) out.push(this.cornerPath(this.cornerEntry(node), 0));
    return out;
  }

  /** Насколько круто изгибается участок в этом месте, 1/м. На обычных улицах, перекрёстках и шоссе 0. */
  curvatureAt(lane: number, along: number): number {
    const strand = this.strand(lane);
    if (strand) return strand.line.curvatureAt(along);
    for (const [node, far] of [[lane >> 2, along], [this.laneEnd(lane), this.pitch - along]] as const) {
      const shape = this.corners.get(node)?.shape;
      if (shape && far < shape.inset) return 1 / shape.radius;
    }
    if (!this.isBent(lane)) return 0;
    return Math.abs(Math.atan(this.shiftAt(lane, along + 1).slope) - Math.atan(this.shiftAt(lane, along - 1).slope)) / 2;
  }

  /** Ось одного участка по ходу движения; плавные углы до середины. */
  lanePath(lane: number): { x: number; y: number }[] {
    if (!this.isCurved(lane)) return [this.axisAt(lane, 0), this.axisAt(lane, this.pitch)];
    const out = [];
    for (let i = 0; i <= 35; i++) out.push(this.axisAt(lane, (this.pitch * i) / 35));
    return out;
  }

  /** Положение точки относительно оси участка: метры вдоль, вправо и направление дороги. past: уже на другой половине плавного угла. */
  locate(lane: number, x: number, y: number): { along: number; side: number; heading: number; past: boolean } {
    const strand = this.strand(lane);
    if (strand) {
      const { s, side, heading } = strand.line.locate(x, y);
      return { along: s, side, heading, past: false };
    }
    const n = lane >> 2;
    const d = lane & 3;
    const dx = x - this.nodeX(n);
    const dy = y - this.nodeY(n);
    const along = dx * DIR_X[d] + dy * DIR_Y[d];
    const across = dy * DIR_X[d] - dx * DIR_Y[d];
    const heading = (d * Math.PI) / 2;
    const end = this.laneEnd(lane);
    for (const [node, start] of [[n, true], [end, false]] as const) {
      const corner = this.corners.get(node);
      if (!corner) continue;
      const far = start ? along : this.pitch - along;
      if (far >= corner.shape.inset) continue;
      const { u, v } = this.toCorner(node, x, y);
      const { side, tilt } = corner.shape.locate(u, v);
      const first = (start ? d : (d + 2) % 4) === corner.first;
      const other = first ? v : u;
      const past = other > far;
      const angle = past ? Math.PI / 2 - tilt : tilt;
      // Из первой улицы поворачивают налево, и угол сетки остаётся справа, из второй наоборот.
      const outer = first === start ? -1 : 1;
      return { along: past ? (start ? -other : this.pitch + other) : along, side: side * outer, heading: heading + (first ? -1 : 1) * angle, past };
    }
    const { side, slope } = this.shiftAt(lane, along);
    return { along, side: (across - side) * Math.cos(Math.atan(slope)), heading: heading + Math.atan(slope), past: false };
  }

  /** До оси ближайшей изогнутой дороги, м. Бесконечность, если рядом только прямые. */
  curveDistance(x: number, y: number): number {
    let best = Infinity;
    const c = clamp(Math.floor(x / this.pitch), 0, this.cols - 2);
    const r = clamp(Math.floor(y / this.pitch), 0, this.rows - 2);
    for (const n of [this.node(c, r), this.node(c + 1, r), this.node(c, r + 1), this.node(c + 1, r + 1)]) {
      for (let d = 0; d < 4; d++) {
        const lane = n * 4 + d;
        if (!this.hasRoad(n, d) || !this.isCurved(lane)) continue;
        const p = this.locate(lane, x, y);
        if (p.along > -4 && p.along < this.pitch + 4 && !p.past) best = Math.min(best, Math.abs(p.side));
      }
    }
    return best;
  }

  isHighway(lane: number): boolean {
    return (this.kinds[lane] ?? STREET) !== STREET;
  }

  /** Внешняя сторона шоссе: съездов с неё нет. */
  isTrapped(lane: number): boolean {
    return this.kinds[lane] === OUTER;
  }

  /** Перекрёсток на шоссе: без светофора и перехода. */
  onHighway(node: number): boolean {
    return node >= 0 && (this.isHighway(node * 4) || this.isHighway(node * 4 + 1) || this.isHighway(node * 4 + 2) || this.isHighway(node * 4 + 3));
  }

  isHighwayCorner(node: number): boolean {
    return this.onHighway(node) && this.isHighway(node * 4) !== this.isHighway(node * 4 + 2);
  }

  /** За сколько метров до центра узла кончается прямая. */
  inset(node: number): number {
    return this.isHighwayCorner(node) ? CORNER_INSET : (this.corners.get(node)?.shape.inset ?? ROAD.turnInset);
  }

  /** Насколько ось полосы правее линии сетки. */
  laneSide(lane: number): number {
    return this.kinds[lane] === OUTER ? HIGHWAY.shift + HIGHWAY.rightLane : ROAD.laneWidth / 2;
  }

  /** Подходящее место на полосе, чтобы поставить машину: не на перекрёстке и не на дуге. */
  clampOffset(lane: number, offset: number): number {
    const strand = this.strand(lane);
    if (strand) return clamp(offset, 0, Math.max(strand.line.length - 5, 0));
    const from = this.inset(lane >> 2) + 2;
    return clamp(offset, from, Math.max(from, this.pitch - this.inset(this.laneEnd(lane)) - 12));
  }

  /** Полоса перед плавным углом, из которого выходит lane; на шоссе той же его стороны. */
  beforeCorner(lane: number): number {
    const corner = this.corners.get(lane >> 2);
    if (corner) {
      const other = (lane & 3) === corner.first ? (corner.first + 1) % 4 : corner.first;
      return this.neighbor(lane >> 2, other) * 4 + ((other + 2) % 4);
    }
    const back = this.kinds[lane] === INNER ? 3 : 1;
    const dir = ((lane & 3) + back) % 4;
    return this.neighbor(lane >> 2, (dir + 2) % 4) * 4 + dir;
  }

  laneEnd(lane: number): number {
    return this.neighbor(lane >> 2, lane & 3);
  }

  /** Куда можно поехать с конца полосы, без разворота. */
  nextLanes(lane: number): number[] {
    const strand = this.strand(lane);
    if (strand) {
      const home = this.country!.gates.find((g) => g.in === lane);
      return home ? [1, 2, 3].filter((d) => this.hasRoad(home.node, d)).map((d) => home.node * 4 + d) : strand.next;
    }
    const end = this.laneEnd(lane);
    const back = ((lane & 3) + 2) % 4;
    const out: number[] = [];
    for (let d = 0; d < 4; d++) if (d !== back && this.hasRoad(end, d) && this.canTurn(lane, end * 4 + d)) out.push(end * 4 + d);
    const gate = this.gate(end);
    if (gate) out.push(gate.out);
    return out;
  }

  /** Через разделитель шоссе не повернуть: въезд и съезд только направо, на внутренней стороне. */
  private canTurn(from: number, to: number): boolean {
    const a = this.kinds[from];
    const b = this.kinds[to];
    if (a === b) return true;
    return a !== OUTER && b !== OUTER && ((to & 3) - (from & 3) + 4) % 4 === 1;
  }

  /** Направление движения по полосе в этом месте. */
  laneHeading(lane: number, offset: number): number {
    const strand = this.strand(lane);
    if (strand) return strand.line.at(offset).heading;
    return this.isCurved(lane) ? this.axisAt(lane, offset).heading : ((lane & 3) * Math.PI) / 2;
  }

  /** Точка на оси полосы в offset метрах от её начального перекрёстка. */
  lanePoint(lane: number, offset: number): Vec2 & { z?: number } {
    const strand = this.strand(lane);
    if (strand) return strand.line.at(offset);
    const n = lane >> 2;
    const d = lane & 3;
    const side = this.laneSide(lane);
    if (this.isCurved(lane)) {
      const p = this.axisAt(lane, offset);
      return { x: p.x - Math.sin(p.heading) * side, y: p.y + Math.cos(p.heading) * side };
    }
    return {
      x: this.nodeX(n) + DIR_X[d] * offset - DIR_Y[d] * side,
      y: this.nodeY(n) + DIR_Y[d] * offset + DIR_X[d] * side,
    };
  }

  /** Ближайшая полоса, направление которой лучше совпадает с курсом. */
  nearestLane(x: number, y: number, heading: number, z = 0): { lane: number; offset: number } {
    const far = this.outside(x, y, z) && this.country!.nearest(x, y, heading, z);
    if (far) return far;
    const n = this.nearestNode(x, y);
    const dx = x - this.nodeX(n);
    const dy = y - this.nodeY(n);
    let best = { lane: -1, offset: 0 };
    let bestDist = Infinity;
    // Напротив съезда ось улицы бывает ближе, но машина всё равно на шоссе.
    const onHighway = this.highway?.contains(x, y) ?? false;
    for (let d = 0; d < 4; d++) {
      if (!this.hasRoad(n, d) || (onHighway && !this.isHighway(n * 4 + d))) continue;
      let along = clamp(dx * DIR_X[d] + dy * DIR_Y[d], 0, this.pitch);
      let dist = Math.hypot(dx - DIR_X[d] * along, dy - DIR_Y[d] * along);
      let course = (d * Math.PI) / 2;
      if (this.isCurved(n * 4 + d)) {
        const p = this.locate(n * 4 + d, x, y);
        if (p.past) continue;
        course = p.heading;
        dist = Math.hypot(p.side, p.along - clamp(p.along, 0, this.pitch));
        along = clamp(p.along, 0, this.pitch);
      }
      if (dist >= bestDist) continue;
      bestDist = dist;
      const forward = Math.cos(heading) * Math.cos(course) + Math.sin(heading) * Math.sin(course) >= -1e-9;
      best = forward
        ? { lane: n * 4 + d, offset: along }
        : { lane: this.neighbor(n, d) * 4 + ((d + 2) % 4), offset: this.pitch - along };
    }
    return best;
  }

  /** Ближе ли точка к загородной дороге, чем к городской. */
  private outside(x: number, y: number, z: number): boolean {
    if (!this.country) return false;
    if (this.highway?.contains(x, y)) return z > 1.5;
    if (x > this.country.bounds.minX + (this.highway ? HIGHWAY.shift + HIGHWAY.halfWidth : ROAD.halfWidth)) return true;
    // Начало дороги за город лежит на пустом месте сетки.
    return this.country.gates.some((g) => Math.abs(y - this.nodeY(g.node)) < 7 && x > this.nodeX(g.node) + ROAD.turnInset && x < this.nodeX(g.node) + this.pitch);
  }

  isOnRoad(x: number, y: number): boolean {
    if (this.country?.contains(x, y)) return true;
    if (this.highway?.contains(x, y)) return true;
    const n = this.nearestNode(x, y);
    const dx = x - this.nodeX(n);
    const dy = y - this.nodeY(n);
    const ax = Math.abs(dx);
    const ay = Math.abs(dy);
    const half = ROAD.halfWidth;
    const dirX = dx > 0 ? 0 : 2;
    const dirY = dy > 0 ? 1 : 3;
    const highX = this.isHighway(n * 4 + dirX);
    const highY = this.isHighway(n * 4 + dirY);
    if (highX && highY) return false; // на углу шоссе срезает квартал дугой
    if (this.corners.has(n)) return this.nearCorner(n, x, y);
    if (ax <= half && ay <= half) return !this.isHighwayCorner(n);
    const roadX = this.hasArm(n, dirX);
    const roadY = this.hasRoad(n, dirY);
    for (const [road, dir] of [[roadX, dirX], [roadY, dirY]] as const) {
      if (!road || !this.isCurved(n * 4 + dir)) continue;
      const end = this.neighbor(n, dir);
      if (this.corners.has(end) ? this.nearCorner(end, x, y) : Math.abs(this.locate(n * 4 + dir, x, y).side) <= half) return true;
    }
    if (ay <= half) return roadX && !highX && !this.isCurved(n * 4 + dirX);
    if (ax <= half) return roadY && !highY && !this.isCurved(n * 4 + dirY);
    // Скруглённый угол между двумя соседними дорогами.
    const reach = half + ROAD.cornerRadius;
    return roadX && roadY && ax < reach && ay < reach && Math.hypot(reach - ax, reach - ay) > ROAD.cornerRadius;
  }

  private nearCorner(node: number, x: number, y: number): boolean {
    const { u, v } = this.toCorner(node, x, y);
    return Math.max(u, v) <= this.pitch && Math.abs(this.corners.get(node)!.shape.locate(u, v).side) <= ROAD.halfWidth;
  }

  /** Убирает часть участков, сохраняя связность и минимум две дороги у перекрёстка. */
  prune(fraction: number, rng: Rng): void {
    const candidates: number[] = [];
    for (let n = 0; n < this.nodeCount; n++) {
      for (let d = 0; d < 2; d++) if (this.hasRoad(n, d) && !this.onHighway(n) && !this.onHighway(this.neighbor(n, d))) candidates.push(n * 4 + d);
    }
    let left = Math.floor(candidates.length * fraction);
    for (const lane of rng.shuffle(candidates)) {
      if (left === 0) break;
      const a = lane >> 2;
      const b = this.laneEnd(lane);
      if (this.degree(a) < 3 || this.degree(b) < 3) continue;
      this.setRoad(lane, 0);
      if (this.isConnected()) left--;
      else this.setRoad(lane, 1);
    }
  }

  isConnected(): boolean {
    // По шоссе ездят в одну сторону, поэтому улицы должны быть связаны и без него.
    const first = this.highway ? this.node(1, 1) : 0;
    const total = this.highway ? (this.cols - 2) * (this.rows - 2) : this.nodeCount;
    const seen = new Uint8Array(this.nodeCount);
    const stack = [first];
    seen[first] = 1;
    let count = 1;
    while (stack.length) {
      const n = stack.pop()!;
      for (let d = 0; d < 4; d++) {
        if (!this.hasRoad(n, d)) continue;
        const m = this.neighbor(n, d);
        if (seen[m] || (this.highway && this.onHighway(m))) continue;
        seen[m] = 1;
        count++;
        stack.push(m);
      }
    }
    return count === total;
  }

  degree(node: number): number {
    let k = 0;
    for (let d = 0; d < 4; d++) k += this.links[node * 4 + d];
    return k + +(this.gate(node) !== null);
  }

  private setRoad(lane: number, value: 0 | 1): void {
    this.links[lane] = value;
    this.links[this.laneEnd(lane) * 4 + (((lane & 3) + 2) % 4)] = value;
  }

  nearestNode(x: number, y: number): number {
    const c = clamp(Math.round(x / this.pitch), 0, this.cols - 1);
    const r = clamp(Math.round(y / this.pitch), 0, this.rows - 1);
    return this.node(c, r);
  }

  private neighbor(node: number, dir: number): number {
    const c = (node % this.cols) + DIR_X[dir];
    const r = Math.floor(node / this.cols) + DIR_Y[dir];
    return c < 0 || r < 0 || c >= this.cols || r >= this.rows ? -1 : this.node(c, r);
  }
}
