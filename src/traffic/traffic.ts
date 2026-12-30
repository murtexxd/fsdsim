import { bounce } from '../core/collision.ts';
import { clamp, Rng } from '../core/math.ts';
import { toLocal, vehicleOverlap } from '../core/obb.ts';
import { DT } from '../core/simulation.ts';
import type { City } from '../world/city.ts';
import { HIGHWAY } from '../world/highway.ts';
import type { Signals } from '../world/signals.ts';
import { NpcCar } from './npcCar.ts';
import { Pedestrian } from './pedestrian.ts';
import type { RoadUser, SlalomFlow, Surroundings, TrafficOptions, YieldZone } from './types.ts';

/** Дальше этого расстояния от нашей машины трафик не существует, м. */
const RANGE = 170;
const DESPAWN = 200;
/** На автобане всё быстрее, поэтому машины нужны дальше. */
const FAR_RANGE = 340;
const FAR_DESPAWN = 400;
const PEDESTRIAN_RADIUS = 0.3;
/** Застрявшая машина исчезает: сначала те, что далеко, потом любые, с. */
const STUCK_FAR = 40;
const STUCK_NEAR = 70;

/**
 * Машины, пешеходы и светофоры вокруг нашей машины. Население живёт только рядом с ней,
 * поэтому цена шага не зависит от размера города.
 */
export class Traffic implements Surroundings {
  time = 0;
  readonly signals: Signals;
  cars: NpcCar[] = [];
  pedestrians: Pedestrian[] = [];
  users: RoadUser[] = [];
  yieldZone: YieldZone | null = null;
  private readonly city: City;
  private readonly ego: RoadUser;
  private readonly options: TrafficOptions;
  private rng = new Rng(0);
  private nextId = 1;
  private readonly local = { along: 0, side: 0 };

  constructor(city: City, ego: RoadUser, options: TrafficOptions) {
    this.city = city;
    this.ego = ego;
    this.options = options;
    this.signals = city.signals;
  }

  reset(seed: number): void {
    this.rng = new Rng(seed ^ 0x2545f491);
    this.time = this.rng.range(0, 60);
    this.cars = [];
    this.pedestrians = [];
    this.nextId = 1;
    this.yieldZone = null;
    this.users = [this.ego];
    const { slalom } = this.options;
    if (slalom) for (let x = -2 * slalom.row; x < RANGE; x += slalom.row) if (Math.abs(x) > 14) this.spawnRow(x, slalom);
    for (let i = 0; i < this.options.cars * 4 && this.cars.length < this.options.cars; i++) this.spawnCar(18);
    for (let i = 0; i < this.options.pedestrians * 4 && this.pedestrians.length < this.options.pedestrians; i++) {
      this.spawnPedestrian(8);
    }
  }

  step(stepIndex: number): void {
    this.time += DT;
    const { violations } = this.options;
    for (const car of this.cars) car.step(this, stepIndex, violations);
    for (const p of this.pedestrians) p.step(DT, this.time, this.users, violations);
    if (stepIndex % 30 === 0) this.repopulate();
  }

  /** Возвращает машину, в которую мы врезались, и выталкивает нас из неё. */
  collideCars(): { impact: number } | null {
    const me = this.ego.vehicle;
    for (const { vehicle: v } of this.cars) {
      if (Math.abs(v.z - me.z) > 2) continue;
      const hit = vehicleOverlap(me, v);
      if (!hit) continue;
      me.x += hit.nx * hit.depth;
      me.y += hit.ny * hit.depth;
      return { impact: bounce(me, v, hit.nx, hit.ny, (me.x + v.x) / 2, (me.y + v.y) / 2) };
    }
    return null;
  }

  /** Сколько пешеходов сбила наша машина на этом шаге. Сбитые и задетые трафиком убираются. */
  collidePedestrians(): number {
    let hits = 0;
    this.pedestrians = this.pedestrians.filter((p) => {
      for (const { id, vehicle: v } of this.users) {
        if (Math.abs(v.speed) < 0.5 || Math.abs(v.x - p.x) > 3 || Math.abs(v.y - p.y) > 3) continue;
        toLocal(v, p.x, p.y, this.local);
        if (Math.abs(this.local.along) > v.params.length / 2 + PEDESTRIAN_RADIUS) continue;
        if (Math.abs(this.local.side) > v.params.width / 2 + PEDESTRIAN_RADIUS) continue;
        if (id === 0) hits++;
        return false;
      }
      return true;
    });
    return hits;
  }

  private repopulate(): void {
    const despawn = this.ego.route.strand ? FAR_DESPAWN : DESPAWN;
    this.cars = this.cars.filter(
      (c) => this.distance(c.vehicle) < despawn && c.idle < (this.distance(c.vehicle) > 50 ? STUCK_FAR : STUCK_NEAR),
    );
    this.pedestrians = this.pedestrians.filter((p) => this.distance(p) < DESPAWN);
    this.users = [this.ego, ...this.cars];
    if (this.options.slalom) this.refillRows(this.options.slalom);
    if (this.cars.length < this.options.cars) this.spawnCar(this.ego.route.strand ? Math.max(90, this.ego.vehicle.speed * 4.5) : 90);
    for (let i = this.pedestrians.length; i < this.options.pedestrians; i++) this.spawnPedestrian(60);
  }

  private spawnCar(minDistance: number): void {
    if (this.ego.route.strand) {
      this.spawnFar(minDistance);
      return;
    }
    const { rng } = this;
    const { roads, options } = this.city;
    const { x, y } = this.highwayPoint(minDistance) ?? this.randomPoint(minDistance);
    const { lane, offset } = roads.nearestLane(x, y, rng.range(0, Math.PI * 2));
    const at = roads.isHighway(lane) || roads.isCurved(lane) ? roads.clampOffset(lane, offset) : clamp(offset, 12, options.pitch - 22);
    const p = roads.lanePoint(lane, at);
    if (this.distance(p) < minDistance) return;
    const { slalom } = this.options;
    // Нашу сторону шоссе заполняет spawnRow().
    if (slalom && roads.isHighway(lane) && this.along(p.x, p.y) !== null) return;
    if (this.users.some(({ vehicle: v }) => Math.hypot(v.x - p.x, v.y - p.y) < 12)) return;
    const car = new NpcCar(this.nextId++, roads, lane, at, new Rng(rng.int(2 ** 31)), slalom, rng.chance(0.5));
    this.cars.push(car);
    this.users.push(car);
  }

  /** За городом: на автобане и Landstraßen вокруг нас. */
  private spawnFar(minDistance: number): void {
    const { rng } = this;
    const { roads } = this.city;
    const { x, y } = this.ego.vehicle;
    const at = roads.country!.sample(rng, x, y, minDistance, FAR_RANGE);
    if (!at) return;
    const p = roads.lanePoint(at.lane, at.offset);
    if (this.users.some(({ vehicle: v }) => Math.hypot(v.x - p.x, v.y - p.y) < 25)) return;
    const car = new NpcCar(this.nextId++, roads, at.lane, at.offset, new Rng(rng.int(2 ** 31)));
    this.cars.push(car);
    this.users.push(car);
  }

  /** Сколько метров по шоссе до точки, + впереди. null, если она не на нашей стороне. */
  private along(x: number, y: number): number | null {
    const { highway } = this.city.roads;
    if (!highway || !this.ego.route.onHighway) return null;
    const me = highway.locate(this.ego.vehicle.x, this.ego.vehicle.y);
    const at = highway.locate(x, y);
    if (Math.abs(at.d) > HIGHWAY.halfWidth || at.d < 0 !== me.d < 0) return null;
    return highway.ahead(me.s, at.s) * (me.d < 0 ? 1 : -1);
  }

  /** Поток для шашек: новые ряды появляются впереди, а проеханные исчезают далеко позади. */
  private refillRows(flow: SlalomFlow): void {
    let front = 0;
    let back = 0;
    this.cars = this.cars.filter(({ vehicle: v }) => {
      const x = this.along(v.x, v.y);
      if (x === null) return true;
      if (x < -110) return false;
      front = Math.max(front, x);
      back = Math.min(back, x);
      return true;
    });
    this.users = [this.ego, ...this.cars];
    if (front + flow.row < RANGE) this.spawnRow(Math.max(front + flow.row * this.rng.range(1, 1.3), 90), flow);
    // Мы медленнее потока: он уезжает, поэтому подвозим сзади.
    if (this.ego.vehicle.speed < flow.speed - 1 && back - flow.row > -100) this.spawnRow(-100, flow);
  }

  /** Ставит машину в x метрах от нашей в ту полосу, которая в соседнем ряду свободна. */
  private spawnRow(x: number, flow: SlalomFlow): void {
    const { rng, ego } = this;
    const { roads } = this.city;
    const { highway } = roads;
    if (!highway || !ego.route.onHighway) return;
    const me = highway.locate(ego.vehicle.x, ego.vehicle.y);
    const inner = me.d < 0;
    const at = highway.pointAt(me.s + (inner ? x : -x), 0);
    const { lane, offset } = roads.nearestLane(at.x, at.y, at.heading + (inner ? 0 : Math.PI));
    if (!roads.isHighway(lane)) return;
    let nearest = Infinity;
    let left = rng.chance(0.5);
    for (const { vehicle: v } of this.cars) {
      const other = this.along(v.x, v.y);
      if (other === null || Math.abs(other - x) >= nearest) continue;
      nearest = Math.abs(other - x);
      left = Math.abs(highway.locate(v.x, v.y).d) > (HIGHWAY.leftLane + HIGHWAY.rightLane) / 2;
    }
    if (nearest < flow.row * 0.8) return;
    const car = new NpcCar(this.nextId++, roads, lane, offset, new Rng(rng.int(2 ** 31)), flow, left);
    const side = (inner ? -1 : 1) * (left ? HIGHWAY.leftLane : HIGHWAY.rightLane);
    const p = highway.pointAt(me.s + (inner ? x : -x), side);
    car.place(p.x, p.y, p.heading + (inner ? 0 : Math.PI));
    if (this.users.some(({ vehicle: v }) => Math.hypot(v.x - p.x, v.y - p.y) < 12)) return;
    this.cars.push(car);
    this.users.push(car);
  }

  private spawnPedestrian(minDistance: number): void {
    const { rng } = this;
    const { size, pitch } = this.city.options;
    const { x, y } = this.randomPoint(minDistance);
    if (this.ego.route.strand && this.distance({ x, y }) > RANGE) return; // мы далеко за городом
    const cell = (v: number) => clamp(Math.floor(v / pitch), 0, size - 1);
    if (this.city.blocks[cell(y) * size + cell(x)].cut || this.city.blocks[cell(y) * size + cell(x)].crossed) return;
    const p = new Pedestrian(this.city, cell(x), cell(y), new Rng(rng.int(2 ** 31)));
    if (this.distance(p) >= minDistance) this.pedestrians.push(p);
  }

  /** Пока мы на шоссе, большая часть машин появляется на нём же. */
  private highwayPoint(minDistance: number): { x: number; y: number } | null {
    const { highway } = this.city.roads;
    if (!highway || this.options.slalom || !this.ego.route.onHighway || this.rng.chance(0.25)) return null;
    const { x, y } = this.ego.vehicle;
    const away = this.rng.range(minDistance, RANGE) * (this.rng.chance(0.65) ? 1 : -1);
    const { s, d } = highway.locate(x, y);
    return highway.pointAt(s + away * (d < 0 ? 1 : -1), 0);
  }

  private randomPoint(minDistance: number): { x: number; y: number } {
    const a = this.rng.range(0, Math.PI * 2);
    const d = Math.sqrt(this.rng.range(minDistance ** 2, RANGE ** 2));
    const limit = this.city.options.size * this.city.options.pitch;
    const { x, y } = this.ego.vehicle;
    return { x: clamp(x + Math.cos(a) * d, 0, limit), y: clamp(y + Math.sin(a) * d, 0, limit) };
  }

  private distance(p: { x: number; y: number }): number {
    return Math.hypot(p.x - this.ego.vehicle.x, p.y - this.ego.vehicle.y);
  }
}
