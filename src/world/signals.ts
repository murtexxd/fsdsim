import { DIR_X, DIR_Y, type RoadNetwork } from './roadNetwork.ts';

export type Light = 'red' | 'yellow' | 'green';

const GREEN = 10;
const YELLOW = 2.5;
const ALL_RED = 1.5;
const HALF_CYCLE = GREEN + YELLOW + ALL_RED;
/** Пешеход начинает переход только в начале фазы, чтобы успеть дойти. */
const WALK_WINDOW = 3.5;

/** Разметка перекрёстка: расстояния от его центра, м. */
export const JUNCTION = { crosswalk: 6.2, stopLine: 8.6, pole: 7.3 } as const;

export interface SignalHead {
  x: number;
  y: number;
  /** Направление движения, для которого горит этот светофор. */
  dir: number;
}

/** Светофоры. Состояние вычисляется из времени, поэтому ничего не нужно хранить и обновлять. */
export class Signals {
  private readonly roads: RoadNetwork;

  constructor(roads: RoadNetwork) {
    this.roads = roads;
  }

  has(node: number): boolean {
    return node >= 0 && this.roads.degree(node) >= 3 && !this.roads.onHighway(node);
  }

  /** Перекрёстки со светофорами в квадрате вокруг точки. */
  near(x: number, y: number, range: number): number[] {
    const { cols, rows, pitch } = this.roads;
    const out: number[] = [];
    for (let r = Math.max(Math.ceil((y - range) / pitch), 0); r <= Math.min((y + range) / pitch, rows - 1); r++) {
      for (let c = Math.max(Math.ceil((x - range) / pitch), 0); c <= Math.min((x + range) / pitch, cols - 1); c++) {
        const n = this.roads.node(c, r);
        if (this.has(n)) out.push(n);
      }
    }
    return out;
  }

  light(node: number, dir: number, time: number): Light {
    const { axis, elapsed } = this.phase(node, time);
    if (axis !== (dir & 1) || elapsed >= GREEN + YELLOW) return 'red';
    return elapsed < GREEN ? 'green' : 'yellow';
  }

  /** axis: 0, если пешеход идёт вдоль x, 1 вдоль y. */
  canWalk(node: number, axis: number, time: number): boolean {
    const p = this.phase(node, time);
    return p.axis === axis && p.elapsed < WALK_WINDOW;
  }

  /** Два светофора на каждый въезд: на ближнем и на дальнем углу справа. */
  heads(node: number): SignalHead[] {
    if (!this.has(node)) return [];
    const out: SignalHead[] = [];
    for (let dir = 0; dir < 4; dir++) {
      if (!this.roads.hasArm(node, (dir + 2) % 4)) continue;
      for (const along of [-JUNCTION.pole, JUNCTION.pole]) {
        out.push({
          x: this.roads.nodeX(node) + DIR_X[dir] * along - DIR_Y[dir] * JUNCTION.pole,
          y: this.roads.nodeY(node) + DIR_Y[dir] * along + DIR_X[dir] * JUNCTION.pole,
          dir,
        });
      }
    }
    return out;
  }

  private phase(node: number, time: number): { axis: number; elapsed: number } {
    const shift = ((node * 7919) % 97) / 97;
    const t = (time + shift * HALF_CYCLE * 2) % (HALF_CYCLE * 2);
    return { axis: t < HALF_CYCLE ? 0 : 1, elapsed: t % HALF_CYCLE };
  }
}
