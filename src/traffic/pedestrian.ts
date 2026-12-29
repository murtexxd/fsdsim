import { clamp, type Rng } from '../core/math.ts';
import { toLocal } from '../core/obb.ts';
import type { City } from '../world/city.ts';
import { DIR_X, DIR_Y, ROAD } from '../world/roadNetwork.ts';
import { VIOLATION, type RoadUser } from './types.ts';

/** Отступ линии ходьбы от края квартала. */
const INSET = 2.2;
/** Парковку обходят за ней, на таком расстоянии от её края, и начинают сворачивать за столько метров. */
const BAY_GAP = 0.55;
const BAY_TURN = 4;
/** Углы квартала по часовой стрелке. */
const CORNER_X = [-1, 1, 1, -1] as const;
const CORNER_Y = [-1, -1, 1, 1] as const;

type State = 'walk' | 'wait' | 'cross';

/** Пешеход: обходит кварталы по тротуару и переходит дороги. */
export class Pedestrian {
  x = 0;
  y = 0;
  vx = 0;
  vy = 0;
  prevX = 0;
  prevY = 0;
  state: State = 'walk';
  jaywalking = false;
  readonly tint: number;
  private readonly city: City;
  private readonly rng: Rng;
  private readonly pace: number;
  private readonly spin: 1 | -1;
  private speed: number;
  private col: number;
  private row: number;
  /** Угол, к которому идёт. */
  private corner: number;
  /** Место на линии ходьбы без учёта обхода парковки. */
  private lineX = 0;
  private lineY = 0;
  private targetX = 0;
  private targetY = 0;
  /** Ось перехода, на котором ждёт или идёт: 0 вдоль x, 1 вдоль y. */
  private axis = 0;
  private scan = { along: 0, side: 0 };

  constructor(city: City, col: number, row: number, rng: Rng) {
    this.city = city;
    this.rng = rng;
    this.col = col;
    this.row = row;
    this.tint = rng.next();
    this.spin = rng.chance(0.5) ? 1 : -1;
    this.pace = rng.range(1.1, 1.7);
    this.speed = this.pace;
    const from = rng.int(4);
    this.corner = (from + this.spin + 4) % 4;
    const t = rng.range(0.1, 0.9);
    this.lineX = this.cornerX(from) * (1 - t) + this.cornerX(this.corner) * t;
    this.lineY = this.cornerY(from) * (1 - t) + this.cornerY(this.corner) * t;
    this.goToCorner();
    this.standAside();
    this.prevX = this.x;
    this.prevY = this.y;
  }

  step(dt: number, time: number, users: readonly RoadUser[], violations: number): void {
    this.prevX = this.x;
    this.prevY = this.y;
    this.vx = 0;
    this.vy = 0;
    if (this.state === 'wait') {
      const ignore = this.rng.chance(VIOLATION.walkOnRed * violations * dt);
      if (!ignore && !this.mayCross(time, users)) return;
      this.jaywalking = ignore;
      this.startCrossing();
    }
    const dx = this.targetX - this.lineX;
    const dy = this.targetY - this.lineY;
    const left = Math.hypot(dx, dy);
    if (left < this.speed * dt) {
      this.x = this.lineX = this.targetX;
      this.y = this.lineY = this.targetY;
      this.arrive();
      return;
    }
    const ux = dx / left;
    const uy = dy / left;
    if (this.state === 'cross' && this.carAhead(ux, uy, users)) return;
    this.vx = ux * this.speed;
    this.vy = uy * this.speed;
    this.lineX += this.vx * dt;
    this.lineY += this.vy * dt;
    this.standAside();
    if (this.state === 'walk' && this.rng.chance(VIOLATION.jaywalk * violations * dt)) this.tryJaywalk(ux, uy);
  }

  /** Ставит пешехода на линию ходьбы или, у парковки, вглубь квартала за ней. */
  private standAside(): void {
    this.x = this.lineX;
    this.y = this.lineY;
    if (this.state !== 'walk') return;
    const dx = this.lineX - (this.col + 0.5) * this.city.options.pitch;
    const dy = this.lineY - (this.row + 0.5) * this.city.options.pitch;
    const vertical = Math.abs(dx) > Math.abs(dy);
    const dir = vertical ? (dx > 0 ? 1 : 3) : dy > 0 ? 2 : 0;
    const along = this.sideAlong(dir, dx, dy);
    const bend = this.city.roads.shiftAt(this.sideLane(dir), along).side;
    if (bend !== 0) {
      this.x -= DIR_Y[dir] * bend;
      this.y += DIR_X[dir] * bend;
      return;
    }
    const bay = this.city.parking.bay(this.col, this.row, dir);
    if (!bay) return;
    const outside = Math.abs(vertical ? dy : dx) - bay.half;
    const aside = clamp(1 - outside / BAY_TURN, 0, 1) * (bay.depth + BAY_GAP - INSET);
    if (vertical) this.x -= Math.sign(dx) * aside;
    else this.y -= Math.sign(dy) * aside;
  }

  /** Полоса у стороны квартала, вдоль которой едут в направлении dir, и место на ней. */
  private sideLane(dir: number): number {
    return this.city.roads.node(this.col + (dir === 1 || dir === 2 ? 1 : 0), this.row + (dir > 1 ? 1 : 0)) * 4 + dir;
  }

  private sideAlong(dir: number, dx: number, dy: number): number {
    return this.city.options.pitch / 2 + dx * DIR_X[dir] + dy * DIR_Y[dir];
  }

  private arrive(): void {
    if (this.state === 'cross') {
      this.speed = this.pace;
      this.state = 'walk';
      if (this.jaywalking) {
        this.jaywalking = false;
        this.goToCorner();
        return;
      }
    }
    this.axis = this.rng.int(2);
    if (this.rng.chance(0.45) && this.neighborExists()) {
      this.state = 'wait';
      return;
    }
    this.corner = (this.corner + this.spin + 4) % 4;
    this.goToCorner();
  }

  /** Можно ли перейти с текущего угла: по светофору или когда рядом нет машин. */
  private mayCross(time: number, users: readonly RoadUser[]): boolean {
    const { roads, signals } = this.city;
    const node = this.cornerNode();
    // Дорога, которую пересекаем, перпендикулярна движению.
    const arm = this.axis === 0 ? (CORNER_Y[this.corner] > 0 ? 3 : 1) : CORNER_X[this.corner] > 0 ? 2 : 0;
    if (!roads.hasRoad(node, arm)) return true;
    if (signals.has(node)) return signals.canWalk(node, this.axis, time);
    return !users.some(({ vehicle: v }) => Math.abs(v.speed) > 0.5 && Math.hypot(v.x - this.x, v.y - this.y) < 25);
  }

  private cornerNode(): number {
    return this.city.roads.node(this.col + (CORNER_X[this.corner] > 0 ? 1 : 0), this.row + (CORNER_Y[this.corner] > 0 ? 1 : 0));
  }

  private startCrossing(): void {
    const width = (ROAD.halfWidth + INSET) * 2;
    this.targetX = this.x;
    this.targetY = this.y;
    if (this.axis === 0) {
      const d = CORNER_X[this.corner];
      this.targetX += d * width;
      this.col += d;
      this.corner = this.cornerAt(-d, CORNER_Y[this.corner]);
    } else {
      const d = CORNER_Y[this.corner];
      this.targetY += d * width;
      this.row += d;
      this.corner = this.cornerAt(CORNER_X[this.corner], -d);
    }
    this.state = 'cross';
  }

  /** Срывается через дорогу посреди квартала, не глядя на машины. */
  private tryJaywalk(ux: number, uy: number): void {
    const toCorner = Math.hypot(this.targetX - this.x, this.targetY - this.y);
    const side = this.city.blockSize - INSET * 2;
    if (toCorner < 12 || toCorner > side - 12) return;
    this.axis = Math.abs(ux) > Math.abs(uy) ? 1 : 0;
    if (!this.neighborExists() || this.parkingBeside() || this.bentBeside()) return;
    this.startCrossing();
    this.jaywalking = true;
    this.speed = this.rng.range(1.5, 2.8);
  }

  /** На изгибе не перебегают: там не видно, кто едет. */
  private bentBeside(): boolean {
    const out = this.axis === 0 ? CORNER_X[this.corner] : CORNER_Y[this.corner];
    const lane = this.sideLane(this.axis === 0 ? (out > 0 ? 1 : 3) : out > 0 ? 2 : 0);
    return this.city.roads.hasRoad(lane >> 2, lane & 3) && this.city.roads.isCurved(lane);
  }

  /** Есть ли парковка на этой или противоположной стороне дороги, которую собрался перебежать. */
  private parkingBeside(): boolean {
    const { parking } = this.city;
    const out = this.axis === 0 ? CORNER_X[this.corner] : CORNER_Y[this.corner];
    const [near, far] = this.axis === 0 ? (out > 0 ? [1, 3] : [3, 1]) : out > 0 ? [2, 0] : [0, 2];
    const c = this.col + (this.axis === 0 ? out : 0);
    const r = this.row + (this.axis === 1 ? out : 0);
    return parking.bay(this.col, this.row, near) !== null || parking.bay(c, r, far) !== null;
  }

  private neighborExists(): boolean {
    const c = this.col + (this.axis === 0 ? CORNER_X[this.corner] : 0);
    const r = this.row + (this.axis === 1 ? CORNER_Y[this.corner] : 0);
    const { size } = this.city.options;
    if (c < 0 || r < 0 || c >= size || r >= size || this.city.blocks[r * size + c].cut || this.city.blocks[r * size + c].crossed) return false;
    return !this.city.roads.onHighway(this.cornerNode()); // у шоссе не переходят
  }

  /** Не заходит под едущую машину прямо перед собой. */
  private carAhead(ux: number, uy: number, users: readonly RoadUser[]): boolean {
    for (const { vehicle: v } of users) {
      if (Math.abs(v.speed) < 0.5 || Math.abs(v.x - this.x) > 5 || Math.abs(v.y - this.y) > 5) continue;
      toLocal(v, this.x + ux * 0.9, this.y + uy * 0.9, this.scan);
      if (Math.abs(this.scan.along) < v.params.length / 2 + 0.6 && Math.abs(this.scan.side) < v.params.width / 2 + 0.6) {
        return true;
      }
    }
    return false;
  }

  private goToCorner(): void {
    this.targetX = this.cornerX(this.corner);
    this.targetY = this.cornerY(this.corner);
  }

  private cornerAt(sx: number, sy: number): number {
    return CORNER_X.findIndex((x, i) => x === sx && CORNER_Y[i] === sy);
  }

  private cornerX(corner: number): number {
    return (this.col + 0.5) * this.city.options.pitch + CORNER_X[corner] * (this.city.blockSize / 2 - INSET);
  }

  private cornerY(corner: number): number {
    return (this.row + 0.5) * this.city.options.pitch + CORNER_Y[corner] * (this.city.blockSize / 2 - INSET);
  }
}
