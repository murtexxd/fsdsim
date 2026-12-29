import { Rng } from '../core/math.ts';
import { DIR_X, DIR_Y, ROAD, type RoadNetwork } from './roadNetwork.ts';
import type { Mark } from './markings.ts';

/** parallel: машины стоят вдоль дороги; across: поперёк, заезжать можно передом и задом. */
export type ParkingKind = 'parallel' | 'across';

/** Карман у края квартала. along и depth: размер одного места вдоль дороги и вглубь квартала, м. */
export const BAY = {
  parallel: { along: 6.4, depth: 2.5, count: 6 },
  across: { along: 2.8, depth: 5.3, count: 12 },
} as const;

export const PARKED = { length: 4.2, width: 1.8 };
/** Доля сторон квартала с парковкой и доля занятых мест. */
const BAY_CHANCE = 0.3;
const TAKEN = 0.62;
const LINE = 0.15;

export interface ParkingSlot {
  kind: ParkingKind;
  x: number;
  y: number;
  /** Направление длинной стороны: вдоль полосы или вглубь квартала. */
  dir: number;
  /** Стоящая машина или null, если место свободно. */
  car: { x: number; y: number; dir: number; tint: number } | null;
}

export interface Bay {
  kind: ParkingKind;
  /** Направление полосы, у правого края которой карман. */
  dir: number;
  /** Половина длины; карман стоит посередине стороны квартала. */
  half: number;
  depth: number;
  slots: ParkingSlot[];
  marks: Mark[];
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

/** Парковки города. У каждой стороны квартала не больше одного кармана. */
export class Parking {
  /** Индекс: номер квартала * 4 + направление соседней полосы. */
  readonly bays: (Bay | null)[] = [];
  private readonly size: number;
  private readonly pitch: number;

  constructor(roads: RoadNetwork, size: number, seed: number) {
    // Свой генератор: парковки не меняют остальной город с тем же номером.
    const rng = new Rng(seed ^ 0x5bd1e995);
    this.size = size;
    this.pitch = roads.pitch;
    for (let i = 0; i < size * size * 4; i++) {
      const dir = i % 4;
      const col = (i >> 2) % size;
      const row = Math.floor((i >> 2) / size);
      const wanted = rng.chance(BAY_CHANCE);
      const kind = rng.chance(0.5) ? 'parallel' : 'across';
      const node = roads.node(col + (dir === 1 ? 1 : 0), row + (dir === 2 ? 1 : 0));
      this.bays.push(wanted && !(roads.hasRoad(node, dir % 2) && roads.isCurved(node * 4 + (dir % 2))) && roads.hasRoad(node, dir % 2) && !roads.isHighway(node * 4 + (dir % 2)) ? this.createBay(col, row, dir, kind, rng) : null);
    }
  }

  /** Карман на стороне квартала, у которой едут в направлении dir. */
  bay(col: number, row: number, dir: number): Bay | null {
    if (col < 0 || row < 0 || col >= this.size || row >= this.size) return null;
    return this.bays[(row * this.size + col) * 4 + dir];
  }

  contains(x: number, y: number): boolean {
    const col = Math.floor(x / this.pitch);
    const row = Math.floor(y / this.pitch);
    for (let dir = 0; dir < 4; dir++) {
      const b = this.bay(col, row, dir);
      if (b && x >= b.minX && x <= b.maxX && y >= b.minY && y <= b.maxY) return true;
    }
    return false;
  }

  near(x: number, y: number, range: number): Bay[] {
    const out: Bay[] = [];
    const last = (v: number) => Math.min(Math.floor((v + range) / this.pitch), this.size - 1);
    const first = (v: number) => Math.max(Math.floor((v - range) / this.pitch), 0);
    for (let row = first(y); row <= last(y); row++) {
      for (let col = first(x); col <= last(x); col++) {
        for (let dir = 0; dir < 4; dir++) {
          const b = this.bay(col, row, dir);
          if (b && b.maxX > x - range && b.minX < x + range && b.maxY > y - range && b.minY < y + range) out.push(b);
        }
      }
    }
    return out;
  }

  private createBay(col: number, row: number, dir: number, kind: ParkingKind, rng: Rng): Bay {
    const { along, depth, count } = BAY[kind];
    const half = (along * count) / 2;
    const inward = (dir + 1) % 4;
    const edge = this.pitch / 2 - ROAD.halfWidth;
    const cx = (col + 0.5) * this.pitch;
    const cy = (row + 0.5) * this.pitch;
    /** a: вдоль дороги от середины, inset: вглубь от бордюра. */
    const at = (a: number, inset: number) => ({
      x: cx + DIR_X[dir] * a - DIR_X[inward] * (edge - inset),
      y: cy + DIR_Y[dir] * a - DIR_Y[inward] * (edge - inset),
    });
    const rect = (a: number, inset: number, len: number, deep: number): Mark => ({
      ...at(a, inset),
      w: dir % 2 === 0 ? len : deep,
      d: dir % 2 === 0 ? deep : len,
    });

    const free = rng.int(count); // хотя бы одно место свободно всегда
    const slots: ParkingSlot[] = [];
    const marks: Mark[] = [];
    for (let i = 0; i <= count; i++) marks.push(rect(-half + i * along, depth / 2, LINE, depth));
    for (let i = 0; i < count; i++) {
      const a = -half + (i + 0.5) * along;
      const long = kind === 'parallel' ? dir : inward;
      const taken = rng.chance(TAKEN) && i !== free;
      const p = at(a + rng.range(-0.12, 0.12), depth / 2 + rng.range(-0.08, 0.08));
      const facing = kind === 'across' && rng.chance(0.5) ? (long + 2) % 4 : long;
      const tint = rng.next();
      slots.push({ kind, ...at(a, depth / 2), dir: long, car: taken ? { ...p, dir: facing, tint } : null });
    }
    const box = rect(0, depth / 2, half * 2, depth);
    return {
      kind,
      dir,
      half,
      depth,
      slots,
      marks,
      minX: box.x - box.w / 2,
      minY: box.y - box.d / 2,
      maxX: box.x + box.w / 2,
      maxY: box.y + box.d / 2,
    };
  }
}
