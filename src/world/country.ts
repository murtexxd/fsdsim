import type { Rng } from '../core/math.ts';
import { blend, Line, project, roundedLine, shift, type LinePoint, type Waypoint } from './line.ts';
import type { Mark } from './markings.ts';

/** Размеры автобана, м. Боковые расстояния от середины разделителя. */
export const AUTOBAHN = {
  lanes: 3,
  laneWidth: 4,
  /** Середина правой полосы. */
  rightLane: 13,
  /** Край асфальта: за правой полосой три метра обочины. */
  edge: 18,
  /** Полоса разгона и торможения. */
  sideLane: 17,
} as const;

/** Landstraße: по полосе в каждую сторону. */
export const LAND = { lane: 2, half: 4.6 } as const;
/** Высота полотна на мостах над автобаном и над городским шоссе, м. */
const BRIDGE = { autobahn: 4.6, ring: 3.7 } as const;
const RAMP_HALF = 3;
/** До середины примыкания: здесь кончаются полосы и начинаются повороты, м. */
const INSET = 13;
/** От середины автобана до перекрёстков съездов с Landstraße, м. */
const TERMINAL = 130;
/** Радиус больших дуг автобана, м. */
const BEND = 660;
/** Строк сетки между двумя выездами из города. */
export const GATE_ROWS = 5;

/** turn: проезд через перекрёсток. */
export type StrandKind = 'autobahn' | 'land' | 'ramp' | 'turn';

/** Одна полоса движения в одну сторону между двумя развилками. У автобана это правая полоса, остальные левее. */
export interface Strand {
  id: number;
  kind: StrandKind;
  line: Line;
  /** Куда по ней сворачивают: числа те же, что в TURN. */
  turn: number;
  next: number[];
  /** Кому уступить перед въездом на неё. */
  yields: number[];
  /** Для автобана: направление и где она начинается по ходу движения. Для въезда: где он вливается. */
  flow: { way: number; at: number } | null;
  /** Въезд на автобан: с этого места идёт полоса разгона, м. */
  merge: number;
}

/** Полотно дороги: линия и сколько асфальта слева и справа от неё. */
export interface Ribbon {
  kind: StrandKind;
  line: Line;
  left: number;
  right: number;
}

/** Полоса краски вдоль линии. dash = 0: сплошная. */
export interface Stripe {
  line: Line;
  width: number;
  dash: number;
  gap: number;
}

export interface CountryRail {
  x: number;
  y: number;
  z: number;
  heading: number;
  slope: number;
  length: number;
  kind: 'median' | 'steel';
}

/** Мост: кусок линии, под которым можно проехать. */
export interface Bridge {
  line: Line;
  from: number;
  to: number;
  /** Насыпь с откосами или с вертикальными стенками. */
  walls: boolean;
}

/** Въезд в загородную сеть с перекрёстка города. */
export interface Gate {
  node: number;
  out: number;
  in: number;
}

const HASH = 24;

/** Загород: автобан кольцом, две Landstraßen и две развязки. Дороги идут как угодно и на разной высоте, без сетки. */
export class Country {
  readonly strands: Strand[] = [];
  readonly ribbons: Ribbon[] = [];
  readonly stripes: Stripe[] = [];
  readonly rails: CountryRail[] = [];
  readonly bridges: Bridge[] = [];
  /** Стоп-линии и вся остальная краска прямоугольниками: для правильного вида сверху. */
  readonly marks: Mark[] = [];
  readonly stops: Mark[] = [];
  readonly gates: Gate[];
  readonly autobahn: Line;
  /** Где съезды: точка, направление потока, номер развязки. */
  readonly exits: { s: number; way: number; name: string }[] = [];
  readonly land: Line[] = [];
  readonly bounds: { minX: number; minY: number; maxX: number; maxY: number };
  private readonly base: number;
  private readonly hash = new Map<number, number[]>();
  private readonly total: number;

  /** base: номер первой полосы. edge: x крайней улицы. nodes: перекрёстки, откуда выезжают из города. ring: между ними и загородом лежит шоссе. */
  constructor(base: number, edge: number, top: number, spread: number, nodes: readonly [number, number], gateX: number, ring: boolean) {
    this.base = base;
    const at = (x: number, y: number, r?: number): Waypoint => [edge + x, top + y, r];
    const low = spread + 450;
    const cross = [-250, low];
    // За развязкой прямая, потом затяжная дуга: по ней едут, почти не сбавляя, и видно её издалека.
    const north = -960 - BEND;
    const south = low + 720 + BEND;
    const east = 430 + BEND * 2 + 620;
    this.bounds = { minX: edge, minY: top + north - 90, maxX: edge + east + 90, maxY: top + south + 90 };

    // Западная сторона идёт на север, поэтому кольцо замыкается по часовой стрелке. Восточная чуть выгнута, чтобы не была одной прямой.
    this.autobahn = roundedLine([
      at(430, north, BEND), at(east, north, BEND), at(east - 60, (north + south) / 2, BEND * 3), at(east, south, BEND), at(430, south, BEND),
    ], true);
    this.ribbons.push({ kind: 'autobahn', line: this.autobahn, left: AUTOBAHN.edge, right: AUTOBAHN.edge });

    const main = roundedLine([
      [gateX + 10, top], at(110, 0, 70), at(200, -250, 70), at(690, -250, 90), at(740, -60, 110), at(650, 120, 90),
      at(780, 300, 100), at(700, low, 80), at(210, low, 80), at(120, spread, 60), [gateX + 10, top + spread],
    ]);
    const spot = (x: number, y: number) => main.locate(edge + x, top + y).s;
    const hills = cross.map((y, i) => ({ s: spot(430, y), flat: 22, drop: 94, top: BRIDGE.autobahn, i }));
    const ends = [spot(5, 0), spot(5, spread)].map((s) => ({ s, flat: 11, drop: 60, top: BRIDGE.ring }));
    const high = [...hills, ...(ring ? ends : [])];
    const first = main.raised((s) => Math.max(0, ...high.map((h) => climb(Math.abs(s - h.s), h.flat, h.drop) * h.top)));
    this.land.push(first);
    for (const h of high) this.bridges.push({ line: first, from: h.s - h.flat, to: h.s + h.flat, walls: h.top === BRIDGE.ring });

    // Вторая дорога отходит от первой и возвращается к ней, поэтому получается круг без автобана.
    const forks = [spot(155, -125), spot(165, (spread + low) / 2)];
    const legs = forks.map((s) => shift(first.at(s), 95));
    const second = roundedLine([
      [first.at(forks[0]).x, first.at(forks[0]).y], [legs[0].x, legs[0].y, 60], at(225, 60, 90), at(295, 200, 80), at(235, 330, 80),
      [legs[1].x, legs[1].y, 60], [first.at(forks[1]).x, first.at(forks[1]).y],
    ]);
    this.land.push(second);

    const terminals = cross.map((y, i) => {
      const s = hills[i].s;
      return { west: spot(430 - TERMINAL, y), east: spot(430 + TERMINAL, y), y, s };
    });
    const joints = [forks[0], terminals[0].west, terminals[0].east, terminals[1].east, terminals[1].west, forks[1]];
    const parts = this.twoWay(first, [0, ...joints.flatMap((s) => [s - INSET, s + INSET]), first.length]);
    const [side] = this.twoWay(second, [INSET, second.length - INSET]);
    this.ribbons.push({ kind: 'land', line: first, left: LAND.half, right: LAND.half }, { kind: 'land', line: second.slice(4, second.length - 4), left: LAND.half, right: LAND.half });

    // Съезд и въезд для потока на север; для встречного они повёрнуты на пол-оборота вокруг моста.
    const ramps = terminals.map(({ y }, i) => {
      const cx = edge + 430;
      const cy = top + y;
      const turned = (way: number) => (dx: number, dy: number, r?: number): Waypoint => (way === 0 ? [cx + dx, cy + dy, r] : [cx - dx, cy - dy, r]);
      return [0, 1].map((way) => {
        const p = turned(way);
        const { rightLane: main, sideLane: extra } = AUTOBAHN;
        // Полоса уходит вбок плавно, чтобы съезжать и вливаться на скорости потока.
        const off = roundedLine([p(main, 372), p(main, 352, 340), p(extra, 314, 340), p(extra, 215, 120), p(TERMINAL, 85, 90), p(TERMINAL, INSET)]);
        const on = roundedLine([p(TERMINAL, -INSET), p(TERMINAL, -85, 90), p(extra, -215, 120), p(extra, -322, 380), p(main, -362, 380), p(main, -384)]);
        const exit = this.add('ramp', off, 1);
        const entry = this.add('ramp', on, 0);
        entry.merge = on.length - 126;
        const s = (dy: number) => this.autobahn.locate(...(p(0, dy).slice(0, 2) as [number, number])).s;
        const from = { off: s(372), on: s(-384) };
        this.exits.push({ s: from.off, way, name: i === 0 ? 'Nord' : 'Süd' });
        this.ribbons.push({ kind: 'ramp', line: off, left: RAMP_HALF, right: RAMP_HALF }, { kind: 'ramp', line: on, left: RAMP_HALF, right: RAMP_HALF });
        this.paintRamp(off, 0, off.length - 45);
        this.paintRamp(on.reversed(), 0, on.length - 45);
        return { exit, entry, from };
      });
    });

    for (const way of [0, 1]) {
      const cuts = ramps.flatMap((pair) => {
        const { exit, entry, from } = pair[way];
        return [{ s: from.off, exit }, { s: from.on, entry }];
      });
      const { length } = this.autobahn;
      const along = (s: number) => (way === 0 ? s : (length - s) % length);
      cuts.sort((a, b) => along(a.s) - along(b.s));
      const through = cuts.map((cut, i) => {
        const next = cuts[(i + 1) % cuts.length];
        const piece = way === 0 ? this.autobahn.slice(cut.s, next.s).shifted(AUTOBAHN.rightLane) : this.autobahn.slice(next.s, cut.s).reversed().shifted(AUTOBAHN.rightLane);
        const strand = this.add('autobahn', piece, 0);
        strand.flow = { way, at: along(cut.s) };
        return strand;
      });
      cuts.forEach((cut, i) => {
        const before = through[(i + cuts.length - 1) % cuts.length];
        before.next.push(through[i].id);
        if ('exit' in cut && cut.exit) before.next.push(through[i].id, cut.exit.id); // дважды: случайная машина чаще едет дальше
        if ('entry' in cut && cut.entry) {
          cut.entry.next.push(through[i].id);
          cut.entry.flow = { way, at: along(cut.s) };
        }
      });
    }

    const arms = (left: { go: Strand; back: Strand }, right: { go: Strand; back: Strand }): Arm[] => [
      { in: left.go, out: left.back, major: true },
      { in: right.back, out: right.go, major: true },
    ];
    const cornerJoin = (i: number, ...minor: Arm[]) => this.join([...arms(parts[i], parts[i + 1]), ...minor]);
    cornerJoin(0, { in: side.back, out: side.go, major: false });
    for (const [i, k, way] of [[1, 0, 1], [2, 0, 0], [3, 1, 0], [4, 1, 1]] as const) {
      const { exit, entry } = ramps[k][way];
      cornerJoin(i, { in: exit, out: null, major: false }, { in: null, out: entry, major: false });
    }
    cornerJoin(5, { in: side.go, out: side.back, major: false });

    this.gates = [
      { node: nodes[0], out: parts[0].go.id, in: parts[0].back.id },
      { node: nodes[1], out: parts[parts.length - 1].back.id, in: parts[parts.length - 1].go.id },
    ];
    this.paintAutobahn();
    this.fence(first);
    this.flatten();
    this.index();
    this.total = this.strands.reduce((sum, s) => sum + (s.kind === 'turn' ? 0 : s.line.length), 0);
  }

  strand(lane: number): Strand | null {
    return this.strands[lane - this.base] ?? null;
  }

  /** Высота полотна в точке. Под мостом два ответа, поэтому берётся ближний к прежней высоте. */
  heightAt(x: number, y: number, now: number): number {
    let best = 0;
    let gap = Infinity;
    let over = 0;
    for (const { ribbon, s, side } of this.under(x, y)) {
      if (side < -ribbon.left - 0.8 || side > ribbon.right + 0.8) continue;
      const { z } = ribbon.line.at(s);
      over = Math.max(over, z);
      if (Math.abs(z - now) >= gap) continue;
      gap = Math.abs(z - now);
      best = z;
    }
    return over > 2.8 && Math.abs(now) < gap ? 0 : best;
  }

  contains(x: number, y: number): boolean {
    return this.under(x, y).some(({ ribbon, side }) => side >= -ribbon.left && side <= ribbon.right);
  }

  /** До края ближайшей дороги, м; дальше полусотни метров не ищет. */
  clearance(x: number, y: number): number {
    let best = 50;
    for (let dx = -48; dx <= 48; dx += HASH) {
      for (let dy = -48; dy <= 48; dy += HASH) {
        for (const id of this.hash.get(key(x + dx, y + dy)) ?? []) {
          const { ribbon, i } = this.unpack(id);
          const { points } = ribbon.line;
          best = Math.min(best, project(points[i], points[i + 1], x, y).off - Math.max(ribbon.left, ribbon.right));
        }
      }
    }
    return best;
  }

  /** Полоса, по которой едут через эту точку в эту сторону. */
  nearest(x: number, y: number, heading: number, z: number): { lane: number; offset: number; off: number } {
    let best = { lane: this.base, offset: 0, off: Infinity };
    let least = Infinity;
    for (const { id, kind, line } of this.strands) {
      // Грубо отбрасываем далёкие: между точками два метра.
      let near = Infinity;
      for (let i = 0; i < line.points.length; i += 8) near = Math.min(near, Math.abs(line.points[i].x - x) + Math.abs(line.points[i].y - y));
      if (near > least * 1.5 + 40) continue;
      const p = line.locate(x, y);
      const height = Math.abs(line.at(p.s).z - z);
      const off = kind === 'autobahn' && p.side < 0 ? Math.max(p.off - 9, 0) : p.off;
      const cost = off + (Math.cos(p.heading - heading) < 0.2 ? 30 : 0) + (kind === 'turn' ? 1.5 : 0) + (height > 2 ? 20 : 0);
      if (cost >= least) continue;
      least = cost;
      best = { lane: id, offset: p.s, off };
    }
    return best;
  }

  /** Случайное место на дороге не ближе from и не дальше to от точки. */
  sample(rng: Rng, x: number, y: number, from: number, to: number): { lane: number; offset: number } | null {
    for (let i = 0; i < 40; i++) {
      let left = rng.next() * this.total;
      const strand = this.strands.find((s) => s.kind !== 'turn' && (left -= s.line.length) < 0);
      if (!strand || strand.line.length < 40) continue;
      const offset = rng.range(5, strand.line.length - (strand.kind === 'ramp' ? 130 : 25));
      if (offset < 5) continue;
      const p = strand.line.at(offset);
      const d = Math.hypot(p.x - x, p.y - y);
      if (d >= from && d <= to) return { lane: strand.id, offset };
    }
    return null;
  }

  /** Полоса автобана в at метрах по ходу движения в эту сторону. */
  onAutobahn(way: number, at: number): { lane: number; offset: number } | null {
    const { length } = this.autobahn;
    for (const { id, kind, flow, line } of this.strands) {
      if (kind !== 'autobahn' || flow!.way !== way) continue;
      const offset = (((at - flow!.at) % length) + length) % length;
      if (offset < line.length) return { lane: id, offset };
    }
    return null;
  }

  private add(kind: StrandKind, line: Line, turn: number): Strand {
    const strand: Strand = { id: this.base + this.strands.length, kind, line, turn, next: [], yields: [], flow: null, merge: Infinity };
    this.strands.push(strand);
    return strand;
  }

  /** Режет дорогу на куски cuts[0]..cuts[1], cuts[2]..cuts[3] и кладёт на каждый две полосы и разметку. */
  private twoWay(line: Line, cuts: number[]): { go: Strand; back: Strand }[] {
    const out = [];
    for (let i = 0; i < cuts.length; i += 2) {
      const piece = line.slice(cuts[i], cuts[i + 1]);
      out.push({ go: this.add('land', piece.shifted(LAND.lane), 0), back: this.add('land', piece.reversed().shifted(LAND.lane), 0) });
      for (const side of [-1, 1]) this.stripes.push({ line: piece.shifted(side * 4.2), width: 0.16, dash: 0, gap: 0 });
      // В крутых поворотах и на мостах обгонять нельзя: осевая там сплошная.
      const closed = (s: number) => piece.curvatureAt(s) > 1 / 95 || piece.at(s).z > 0.3;
      for (let from = 0, s = 0; s <= piece.length; s += 4) {
        const end = s + 4 > piece.length;
        if (!end && closed(s) === closed(s + 4)) continue;
        const to = end ? piece.length : s + 4;
        if (to - from > 1) this.stripes.push({ line: piece.slice(from, to), width: 0.16, dash: closed(from + 0.1) ? 0 : 4, gap: 6 });
        from = to;
      }
    }
    return out;
  }

  private paintRamp(line: Line, from: number, to: number): void {
    // По началу съезда идёт толстый пунктир автобана, поэтому своя левая линия начинается там, где дорога отошла.
    const leaves = 175;
    this.stripes.push({ line: line.slice(from + 60, to + 32).shifted(2.6), width: 0.18, dash: 0, gap: 0 });
    this.stripes.push({ line: line.slice(leaves, to + 32).shifted(-2.6), width: 0.18, dash: 0, gap: 0 });
  }

  private paintAutobahn(): void {
    const { length } = this.autobahn;
    // Напротив съездов обочину отделяет не сплошная линия, а толстый пунктир.
    const open = this.exits.map(({ s, way }) => (way === 0 ? { way, from: s, to: s + 155 } : { way, from: s - 155, to: s }));
    for (const way of [0, 1]) {
      const sign = way === 0 ? 1 : -1;
      const whole = (d: number, width: number, dash: number, gap: number) => this.stripes.push({ line: this.autobahn.shifted(d * sign), width, dash, gap });
      whole(3, 0.26, 0, 0);
      whole(7, 0.18, 6, 12);
      whole(11, 0.18, 6, 12);
      const entries = this.strands.filter((s) => s.merge < Infinity && s.flow?.way === way).map((s) => (way === 0 ? { from: s.flow!.at - 155, to: s.flow!.at } : { from: length - s.flow!.at, to: length - s.flow!.at + 155 }));
      const gaps = [...open.filter((o) => o.way === way), ...entries].sort((a, b) => a.from - b.from);
      gaps.forEach(({ from, to }, i) => {
        const next = gaps[(i + 1) % gaps.length].from;
        this.stripes.push({ line: this.autobahn.slice(from, to).shifted(15 * sign), width: 0.34, dash: 6, gap: 3 });
        this.stripes.push({ line: this.autobahn.slice(to, next).shifted(15 * sign), width: 0.3, dash: 0, gap: 0 });
      });
    }
  }

  /** Повороты через перекрёсток и кто кому на нём уступает. */
  private join(arms: Arm[]): void {
    const majors = arms.filter((a) => a.major);
    const ways: { from: Arm; to: Arm; strand: Strand }[] = [];
    for (const from of arms) {
      for (const to of arms) {
        if (from === to || !from.in || !to.out || (!from.major && !to.major)) continue;
        const a = from.in.line.at(from.in.line.length);
        const b = to.out.line.at(0);
        const angle = Math.atan2(Math.sin(b.heading - a.heading), Math.cos(b.heading - a.heading));
        const line = blend(a, b, Math.abs(angle) > 0.5 ? 0.42 : 0.35);
        const strand = this.add('turn', line, angle > 0.5 ? 1 : angle < -0.5 ? 3 : 0);
        strand.next.push(to.out.id);
        from.in.next.push(strand.id);
        ways.push({ from, to, strand });
        if (strand.turn) this.ribbons.push({ kind: 'turn', line, left: 2.6, right: 2.6 });
      }
    }
    const straight = (arm: Arm) => ways.find((w) => w.from === arm && w.strand.turn === 0);
    for (const { from, to, strand } of ways) {
      const other = majors.find((m) => m !== from && m !== to);
      let rivals: Arm[] = [];
      if (!from.major) rivals = strand.turn === 1 ? majors.filter((m) => straight(m)?.to === to) : majors;
      else if (strand.turn === 3) rivals = majors.filter((m) => m !== from);
      if (from.major && strand.turn === 1) rivals = [];
      if (!from.major && !rivals.length && other) rivals = [other];
      for (const arm of rivals) {
        strand.yields.push(arm.in!.id);
        const through = straight(arm);
        if (through) strand.yields.push(through.strand.id);
      }
    }
    for (const arm of arms) {
      if (arm.major || !arm.in) continue;
      const p = arm.in.line.at(arm.in.line.length - 0.5);
      this.stops.push({ x: p.x, y: p.y, w: 0.45, d: arm.in.kind === 'ramp' ? 5 : 3.6, turn: p.heading });
    }
  }

  private fence(land: Line): void {
    const rail = (line: Line, from: number, to: number, kind: CountryRail['kind'], step = 4) => {
      const n = Math.max(Math.round((to - from) / step), 1);
      for (let i = 0; i < n; i++) {
        const a = line.at(from + ((to - from) * i) / n);
        const b = line.at(from + ((to - from) * (i + 1)) / n);
        const length = Math.hypot(b.x - a.x, b.y - a.y);
        this.rails.push({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, z: (a.z + b.z) / 2, heading: Math.atan2(b.y - a.y, b.x - a.x), slope: Math.atan2(b.z - a.z, length), length: length + 0.06, kind });
      }
    };
    rail(this.autobahn, 0, this.autobahn.length, 'median');
    // Стальное ограждение: на концах кольца и у опор мостов.
    const near = this.bridges.filter((b) => !b.walls).map((b) => {
      const p = land.at((b.from + b.to) / 2);
      return this.autobahn.locate(p.x, p.y).s;
    });
    for (const d of [-1, 1]) {
      const line = this.autobahn.shifted(d * (AUTOBAHN.edge + 0.5));
      const steps = Math.floor(this.autobahn.length / 40);
      for (let i = 0; i < steps; i++) {
        const middle = ((i + 0.5) / steps) * this.autobahn.length;
        if (this.autobahn.curvatureAt(middle) < 1 / 400 && !near.some((s) => Math.abs(s - middle) < 130)) continue;
        rail(line, (i / steps) * line.length, ((i + 1) / steps) * line.length, 'steel');
      }
      const side = land.shifted(d * (LAND.half + 0.25));
      for (let s = 0; s < side.length - 4; s += 4) if (side.at(s + 2).z > 0.5) rail(side, s, s + 4, 'steel');
    }
  }

  private flatten(): void {
    this.marks.push(...this.stops);
    for (const { line, width, dash, gap } of this.stripes) {
      const piece = dash || 3;
      for (let s = 0; s + piece * 0.5 < line.length; s += piece + gap) {
        const p = line.at(s + piece / 2);
        this.marks.push({ x: p.x, y: p.y, w: piece + (dash ? 0 : 0.05), d: width, turn: p.heading });
      }
    }
  }

  private index(): void {
    this.ribbons.forEach(({ line, left, right }, r) => {
      const wide = Math.max(left, right) + 1;
      line.points.forEach((a, i) => {
        const b = line.points[i + 1];
        if (!b) return;
        for (let cx = Math.floor((Math.min(a.x, b.x) - wide) / HASH); cx <= Math.floor((Math.max(a.x, b.x) + wide) / HASH); cx++) {
          for (let cy = Math.floor((Math.min(a.y, b.y) - wide) / HASH); cy <= Math.floor((Math.max(a.y, b.y) + wide) / HASH); cy++) {
            const k = cx * 65536 + cy;
            const cell = this.hash.get(k);
            if (cell) cell.push(r * 65536 + i);
            else this.hash.set(k, [r * 65536 + i]);
          }
        }
      });
    });
  }

  private unpack(id: number): { ribbon: Ribbon; i: number } {
    return { ribbon: this.ribbons[Math.floor(id / 65536)], i: id % 65536 };
  }

  /** Все полотна, которые проходят рядом с точкой, и её место на каждом. */
  private under(x: number, y: number): { ribbon: Ribbon; s: number; side: number }[] {
    const cell = this.hash.get(key(x, y));
    if (!cell) return [];
    const out: { ribbon: Ribbon; s: number; side: number; off: number }[] = [];
    for (const id of cell) {
      const { ribbon, i } = this.unpack(id);
      const { points, s } = ribbon.line;
      const p = project(points[i], points[i + 1], x, y);
      // За концом полотна асфальта нет.
      if (p.off > Math.abs(p.side) + 0.3) continue;
      const known = out.find((o) => o.ribbon === ribbon);
      if (known && known.off <= p.off) continue;
      const at = { ribbon, s: s[i] + p.t * (s[i + 1] - s[i]), side: p.side, off: p.off };
      if (known) Object.assign(known, at);
      else out.push(at);
    }
    return out;
  }
}

interface Arm {
  in: Strand | null;
  out: Strand | null;
  /** Главная дорога. */
  major: boolean;
}

function key(x: number, y: number): number {
  return Math.floor(x / HASH) * 65536 + Math.floor(y / HASH);
}

/** Подъём на мост: 1 на самом мосту, 0 у земли, уклон постоянный со скруглениями. */
function climb(distance: number, flat: number, foot: number): number {
  const t = (foot - distance) / (foot - flat);
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  const soft = 0.18;
  const k = 1 / (1 - soft);
  if (t < soft) return (k * t * t) / (2 * soft);
  if (t > 1 - soft) return 1 - (k * (1 - t) ** 2) / (2 * soft);
  return k * (t - soft / 2);
}

export type { LinePoint };
