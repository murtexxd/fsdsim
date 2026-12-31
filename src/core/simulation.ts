import { Gps, GPS } from '../sensors/gps.ts';
import { Navigator } from '../sensors/navigator.ts';
import { Traffic } from '../traffic/traffic.ts';
import { NO_TRAFFIC, type RoadUser, type TrafficOptions } from '../traffic/types.ts';
import type { City } from '../world/city.ts';
import { DIR_X, DIR_Y } from '../world/roadNetwork.ts';
import { Route } from '../world/route.ts';
import { JUNCTION } from '../world/signals.ts';
import { resolveCollisions } from './collision.ts';
import { Rng } from './math.ts';
import { OWN_VEHICLE, Vehicle, type Action } from './vehicle.ts';

/** Шаг физики, с. Одинаков в браузере и при обучении. */
export const DT = 1 / 60;

/** Автопилот и нейросеть принимают решение раз в столько шагов (10 раз в секунду). */
export const DECISION_STEPS = 6;

const GPS_STEPS = Math.round(1 / DT / GPS.rate);

/** Где начать: true городское шоссе, false где угодно в городе. */
export type Place = boolean | 'autobahn' | 'land';

export interface SimulationOptions {
  /** true: маршрут продлевается без конца; false: конечная поездка длиной routeLength. */
  endless: boolean;
  routeLength: number;
  traffic: TrafficOptions;
}

const EXTEND_WHEN_LEFT = 200;
/** м/с: примерно с такой скоростью едет поток. */
const HIGHWAY_START = 16;
const AUTOBAHN_START = 25;
const CORNERS = [
  [1, 1],
  [1, -1],
  [-1, 1],
  [-1, -1],
] as const;

/** Наша машина в городе с трафиком. Не зависит от браузера и рендера. */
export class Simulation implements RoadUser {
  readonly id = 0;
  readonly city: City;
  readonly vehicle = new Vehicle(OWN_VEHICLE);
  readonly options: SimulationOptions;
  readonly traffic: Traffic;
  readonly gps = new Gps();
  readonly navigator = new Navigator();
  route!: Route;
  steps = 0;
  /** Удары о здания, столбы и машины. */
  collisions = 0;
  pedestriansHit = 0;
  redLights = 0;
  onRoad = true;
  /** Точка на полосе, куда ведёт маршрут, и её координата s; null, если едем куда глаза глядят. */
  destination: { lane: number; offset: number; s: number } | null = null;
  private rng = new Rng(0);
  private touching = false;
  private stopLineGap = Infinity;

  constructor(city: City, options: Partial<SimulationOptions> = {}) {
    this.city = city;
    this.options = { endless: true, routeLength: 400, traffic: NO_TRAFFIC, ...options };
    this.traffic = new Traffic(city, this, this.options.traffic);
    this.reset(0);
  }

  get time(): number {
    return this.steps * DT;
  }

  /** Ставит машину на случайную полосу. Одинаковый seed даёт одинаковый старт, маршрут и трафик. */
  reset(seed: number, place: Place = false): void {
    const highway = place === true;
    const { roads } = this.city;
    this.destination = null;
    this.rng = new Rng(seed);
    let lane: number;
    do lane = this.rng.int(roads.nodeCount * 4);
    while (!roads.hasRoad(lane >> 2, lane & 3) || (highway && roads.highway && !roads.isHighway(lane)));

    let offset = this.rng.range(12, roads.pitch - 25);
    if (roads.isHighway(lane) || roads.isCurved(lane)) offset = roads.clampOffset(lane, offset);
    if (typeof place === 'string' && roads.country) {
      const choice = roads.country.strands.filter((s) => s.kind === place && s.line.length > 250);
      const strand = choice[this.rng.int(choice.length)];
      lane = strand.id;
      offset = this.rng.range(20, strand.line.length - 200);
    }
    const p = roads.lanePoint(lane, offset);
    this.vehicle.place(p.x, p.y, roads.laneHeading(lane, offset), p.z);
    roads.settle(this.vehicle);
    // На шоссе появляется на ходу, иначе её тут же догонял бы поток.
    if (roads.isHighway(lane)) this.vehicle.speed = HIGHWAY_START;
    if (typeof place === 'string' && roads.country) this.vehicle.speed = place === 'autobahn' ? AUTOBAHN_START : HIGHWAY_START;
    this.steps = 0;
    this.collisions = 0;
    this.pedestriansHit = 0;
    this.redLights = 0;
    this.touching = false;
    this.stopLineGap = Infinity;
    this.onRoad = true;
    this.startRoute(lane, offset);
    this.gps.reset(this.vehicle, seed);
    this.navigator.update(this.gps, this.route);
    this.traffic.reset(seed);
  }

  step(action: Action): void {
    const v = this.vehicle;
    v.step(action, this.onRoad, DT);
    this.steps++;
    this.traffic.step(this.steps);

    const impact = Math.max(resolveCollisions(v, this.city.grid), this.traffic.collideCars()?.impact ?? 0);
    const hit = impact > 0.5;
    if (hit && !this.touching) this.collisions++;
    this.touching = hit;
    this.pedestriansHit += this.traffic.collidePedestrians();
    this.checkRedLight();
    this.city.roads.settle(v);

    this.onRoad = this.city.isPaved(v.x, v.y);
    this.route.project(v.x, v.y);
    if (this.route.skipped) {
      this.route.skipped = false;
      if (this.destination && !this.driveTo(this.destination.lane, this.destination.offset)) this.destination = null;
    }
    if (this.steps % GPS_STEPS === 0) {
      this.gps.measure(v);
      this.navigator.update(this.gps, this.route);
    }
    if (this.options.endless) this.maintainRoute();
  }

  /** Сколько углов кузова за пределами дороги, 0..4. */
  cornersOffRoad(): number {
    const { x, y, heading, params } = this.vehicle;
    const cos = Math.cos(heading);
    const sin = Math.sin(heading);
    let count = 0;
    for (const [a, b] of CORNERS) {
      const f = (a * params.length) / 2;
      const s = (b * params.width) / 2;
      if (!this.city.isPaved(x + cos * f - sin * s, y + sin * f + cos * s)) count++;
    }
    return count;
  }

  /** Строит маршрут заново от машины, если она стоит далеко от прежнего или смотрит против него. */
  rerouteIfNeeded(): void {
    const { x, y, heading } = this.vehicle;
    this.route.project(x, y);
    if (this.route.distance < 5 && Math.cos(heading - this.route.heading) > 0.5) return;
    const { lane, offset } = this.city.roads.nearestLane(x, y, heading, this.vehicle.z);
    this.startRoute(lane, offset);
    this.navigator.update(this.gps, this.route);
  }

  /** Перестраивает маршрут к точке на полосе. false, если туда не проехать. */
  driveTo(lane: number, offset: number): boolean {
    const s = this.route.steerTo(lane, offset, this.notice);
    if (s === null) return false;
    this.destination = { lane, offset, s };
    this.navigator.update(this.gps, this.route);
    return true;
  }

  /** Сколько метров ехать до точки на полосе. */
  costTo(lane: number, offset: number): number {
    return this.route.costTo(lane, offset, this.notice);
  }

  /** За сколько метров машина ещё успеет свернуть. */
  private get notice(): number {
    return this.vehicle.speed ** 2 / 4 + (this.route.onHighway || this.route.strand ? 40 : 8);
  }

  clearDestination(): void {
    this.destination = null;
  }

  /** Сколько метров до цели по маршруту. */
  get destinationLeft(): number {
    return this.destination ? this.destination.s - this.route.s : Infinity;
  }

  private startRoute(lane: number, offset: number): void {
    this.route = new Route(this.city.roads, lane, offset);
    do this.route.extendRandom(this.rng, Boolean(this.options.traffic.slalom));
    while (this.route.length < this.options.routeLength);
    // Проекция ищет только рядом с прошлой, а на дуге шоссе машина может быть дальше от начала маршрута.
    for (let i = 0, last = -1; i < 10 && this.route.s !== last; i++) {
      last = this.route.s;
      this.route.project(this.vehicle.x, this.vehicle.y);
    }
    // Сбился с пути: новый маршрут ведёт туда же.
    if (this.destination && !this.driveTo(this.destination.lane, this.destination.offset)) this.destination = null;
  }

  private maintainRoute(): void {
    // Маршрут перестраивает навигатор, поэтому и решает он по GPS, а не по точным координатам.
    if (this.navigator.offRoute && this.steps % 60 === 0) {
      const { x, y, course } = this.gps;
      const { lane, offset } = this.city.roads.nearestLane(x, y, course, this.vehicle.z);
      this.startRoute(lane, offset);
      this.navigator.update(this.gps, this.route);
    }
    if (this.route.remaining < EXTEND_WHEN_LEFT) {
      this.route.extendRandom(this.rng, Boolean(this.options.traffic.slalom));
      this.route.trim();
    }
  }

  /** Считает пересечения стоп-линии передним бампером на красный. */
  private checkRedLight(): void {
    const { roads, signals } = this.city;
    const v = this.vehicle;
    const dir = ((Math.round(v.heading / (Math.PI / 2)) % 4) + 4) % 4;
    const frontX = v.x + (Math.cos(v.heading) * v.params.length) / 2;
    const frontY = v.y + (Math.sin(v.heading) * v.params.length) / 2;
    const node = roads.nearestNode(frontX, frontY);
    const dx = roads.nodeX(node) - frontX;
    const dy = roads.nodeY(node) - frontY;
    const gap = dx * DIR_X[dir] + dy * DIR_Y[dir] - JUNCTION.stopLine;
    const side = Math.abs(dx * DIR_Y[dir] - dy * DIR_X[dir]);
    const crossed = this.stopLineGap > 0 && this.stopLineGap < 2 && gap <= 0 && gap > -2 && side < 5;
    this.stopLineGap = gap;
    if (crossed && signals.has(node) && signals.light(node, dir, this.traffic.time) === 'red') this.redLights++;
  }
}
