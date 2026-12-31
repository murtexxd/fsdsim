import { Autopilot } from '../control/autopilot.ts';
import { throttleFor } from '../control/controller.ts';
import { CALM, type Manners } from '../control/style.ts';
import { clamp, type Rng } from '../core/math.ts';
import { DECISION_STEPS, DT } from '../core/simulation.ts';
import { Vehicle, type Action } from '../core/vehicle.ts';
import type { RoadNetwork } from '../world/roadNetwork.ts';
import { ROAD } from '../world/roadNetwork.ts';
import { Route, type Junction } from '../world/route.ts';
import { AUTOBAHN } from '../world/country.ts';
import { JOLT, VIOLATION, type RoadUser, type SlalomFlow, type Surroundings, type TrafficOptions } from './types.ts';

/** Когда машин больше CROWD, каждая следит только за теми, кто ближе NEARBY, м. */
const CROWD = 45;
const NEARBY = 150;

/** Машина трафика на автопилоте по правилам, которая изредка эти правила нарушает. */
export class NpcCar implements RoadUser {
  readonly id: number;
  readonly vehicle = new Vehicle();
  readonly route: Route;
  readonly tint: number;
  prevX: number;
  prevY: number;
  prevHeading: number;
  prevZ = 0;
  prevSlope = 0;
  /** Сколько секунд стоит на месте. */
  idle = 0;
  wrongWayTime = 0;
  action: Action = { steer: 0, throttle: 0 };
  private readonly pilot: Autopilot;
  /** Обычные скорости этого водителя, м/с. */
  private readonly speeds: Pick<Manners, 'cruiseSpeed' | 'highwaySpeed' | 'autobahnSpeed' | 'landSpeed'>;
  /** Под какие настройки трафика водитель уже подстроился. */
  private temper = { pace: 1, bold: 0 };
  /** Сколько ещё секунд тормозит ни с того ни с сего. */
  private jolt = 0;
  private readonly rng: Rng;
  private judged: Junction | null = null;
  private readonly slalom: SlalomFlow | null;
  private inFlow = false;
  /** На сколько едет быстрее потока для шашек, м/с. */
  private pace = 0;

  constructor(id: number, roads: RoadNetwork, lane: number, offset: number, rng: Rng, slalom: SlalomFlow | null = null, left = false) {
    this.id = id;
    this.rng = rng;
    this.tint = rng.next();
    const cruiseSpeed = rng.range(7.5, 11);
    // На шоссе быстрые и медленные машины различаются сильнее, поэтому есть кого обгонять.
    const highwaySpeed = 17 + (cruiseSpeed - 7.5) * 2;
    this.speeds = { cruiseSpeed, highwaySpeed, autobahnSpeed: highwaySpeed * 1.28, landSpeed: highwaySpeed * 0.88 };
    this.pilot = new Autopilot(CALM, this.speeds);
    this.route = new Route(roads, lane, offset);
    this.slalom = slalom;
    this.extendRoute();
    const p = roads.lanePoint(lane, offset);
    this.vehicle.place(p.x, p.y, roads.laneHeading(lane, offset), p.z);
    roads.settle(this.vehicle);
    this.prevZ = this.vehicle.z;
    this.prevSlope = this.vehicle.slope;
    const kind = roads.strand(lane)?.kind;
    this.vehicle.speed = kind === 'autobahn' ? 24 : kind === 'land' ? 15 : kind || roads.isHighway(lane) ? 13 + 4 * +!kind : 5;
    if (slalom && roads.isHighway(lane)) {
      this.inFlow = true;
      this.pace = rng.range(-1, 1);
      this.pilot.command = +left;
    }
    this.prevX = p.x;
    this.prevY = p.y;
    this.prevHeading = this.vehicle.heading;
    this.route.project(p.x, p.y);
  }

  /** Ставит в точную точку шоссе: на прямой или на дуге. */
  place(x: number, y: number, heading: number): void {
    this.vehicle.place(x, y, heading);
    this.vehicle.speed = (this.slalom?.speed ?? 16) - 1;
    this.prevX = x;
    this.prevY = y;
    this.prevHeading = heading;
    // Проекция ищет только рядом с прошлой, поэтому догоняет машину в несколько приёмов.
    for (let i = 0, last = -1; i < 10 && this.route.s !== last; i++) {
      last = this.route.s;
      this.route.project(x, y);
    }
  }

  /** Переставляет только что появившуюся машину в эту полосу автобана: 0 правая. */
  startIn(row: number, speed: number): void {
    const v = this.vehicle;
    this.pilot.startIn(row);
    v.x += Math.sin(v.heading) * row * AUTOBAHN.laneWidth;
    v.y -= Math.cos(v.heading) * row * AUTOBAHN.laneWidth;
    v.speed = speed;
    this.prevX = v.x;
    this.prevY = v.y;
    this.route.project(v.x, v.y);
  }

  step(around: Surroundings, stepIndex: number, options: TrafficOptions): void {
    const v = this.vehicle;
    this.prevX = v.x;
    this.prevY = v.y;
    this.prevHeading = v.heading;
    this.prevZ = v.z;
    this.prevSlope = v.slope;
    // Решения разных машин разнесены по шагам, чтобы нагрузка была ровной.
    if ((stepIndex + this.id) % DECISION_STEPS === 0) {
      this.misbehave(options.violations);
      if (this.inFlow) this.keepPattern(around, this.slalom!);
      else this.adapt(options.pace ?? 1, options.bold ?? 0);
      this.action = this.makeRoom(around) ?? this.pilot.drive(this, this.nearby(around));
      if (options.jolts) this.brakeSuddenly(options.jolts);
    }
    v.step(this.action, true, DT);
    // Автобан весь на нулевой высоте, искать её под каждой машиной незачем.
    if (v.z !== 0 || this.route.strand?.kind !== 'autobahn') this.route.roads.settle(v);
    this.route.project(v.x, v.y);
    if (this.route.remaining < 100) {
      this.extendRoute();
      this.route.trim();
    }
    this.idle = Math.abs(v.speed) < 0.3 ? this.idle + DT : 0;
  }

  /** В густом потоке водитель смотрит только на тех, кто рядом: иначе каждая машина сверялась бы с каждой. */
  private nearby(around: Surroundings): Surroundings {
    if (around.users.length <= CROWD) return around;
    const { x, y } = this.vehicle;
    const users = around.users.filter(({ vehicle: o }) => (o.x - x) ** 2 + (o.y - y) ** 2 < NEARBY ** 2);
    const { time, signals, pedestrians, yieldZone } = around;
    return { time, signals, pedestrians, yieldZone, users };
  }

  /** Настройки трафика меняются на ходу. Кто наглый, решает сама машина: с ростом доли к прежним добавляются новые. */
  private adapt(pace: number, bold: number): void {
    if (pace === this.temper.pace && bold === this.temper.bold) return;
    this.temper = { pace, bold };
    const trait = (this.tint * 97) % 1;
    const aggression = trait < bold ? 0.5 + 0.5 * ((this.tint * 989) % 1) : 0;
    const faster = pace * (1 + 0.25 * aggression);
    const { cruiseSpeed, highwaySpeed, autobahnSpeed, landSpeed } = this.speeds;
    this.pilot.setStyle(
      { aggression, violations: 0 },
      { cruiseSpeed: cruiseSpeed * faster, highwaySpeed: highwaySpeed * faster, autobahnSpeed: autobahnSpeed * faster, landSpeed: landSpeed * faster },
    );
  }

  /** Изредка бьёт по тормозам без причины. */
  private brakeSuddenly(jolts: number): void {
    const { rng, vehicle: v } = this;
    const dt = DT * DECISION_STEPS;
    if (this.jolt <= 0 && v.speed > 6 && rng.chance(JOLT.rate * jolts * dt)) this.jolt = rng.range(...JOLT.seconds);
    if (this.jolt <= 0) return;
    this.jolt = v.speed > 3 ? this.jolt - dt : 0;
    this.action = { steer: this.action.steer, throttle: Math.min(this.action.throttle, -JOLT.brake) };
  }

  private extendRoute(): void {
    if (this.slalom) this.route.extendSame(this.rng, 4);
    else this.route.extendWalk(this.rng, 4);
  }

  /** Держит шахматный порядок: отстаёт от машины впереди, в какой бы полосе она ни ехала. */
  private keepPattern({ users }: Surroundings, { row, speed: flow }: SlalomFlow): void {
    const v = this.vehicle;
    const cos = Math.cos(v.heading);
    const sin = Math.sin(v.heading);
    let speed = flow + this.pace;
    for (const { id, vehicle: o } of users) {
      if (id === 0 || id === this.id || Math.cos(o.heading - v.heading) < 0.5) continue;
      const dx = o.x - v.x;
      const dy = o.y - v.y;
      const ahead = dx * cos + dy * sin;
      const side = Math.abs(dy * cos - dx * sin);
      const need = side < 2.5 ? row * 1.8 : row * 0.9;
      // Едут бок о бок: уступает один из них.
      if (side > 9 || ahead > need || ahead < -2 || (ahead < 2 && this.id < id)) continue;
      speed = Math.min(speed, Math.max(o.speed - 2.5 * (1 - ahead / need), 9));
    }
    this.pilot.manners.highwaySpeed = speed;
  }

  /** Наша машина паркуется: стоящий сразу за ней сдаёт назад, иначе они заперли бы друг друга. */
  private makeRoom({ yieldZone: zone, users }: Surroundings): Action | null {
    if (!zone) return null;
    const v = this.vehicle;
    const me = users[0].vehicle;
    const cos = Math.cos(v.heading);
    const sin = Math.sin(v.heading);
    const ahead = (me.x - v.x) * cos + (me.y - v.y) * sin;
    const inside = Math.hypot(zone.x - v.x, zone.y - v.y) < zone.radius;
    if (!inside || ahead < 0 || ahead > 14 || Math.abs((me.y - v.y) * cos - (me.x - v.x) * sin) > 3) return null;
    const free = users.every(({ id, vehicle: o }) => {
      if (id === 0 || id === this.id) return true;
      const behind = (v.x - o.x) * cos + (v.y - o.y) * sin;
      return behind < 0 || behind > 8 || Math.abs((o.y - v.y) * cos - (o.x - v.x) * sin) > 2;
    });
    return { steer: 0, throttle: free ? throttleFor(-1.5, v.speed) : throttleFor(0, v.speed) };
  }

  private misbehave(violations: number): void {
    const { pilot, rng } = this;
    const dt = DT * DECISION_STEPS;
    const junction = this.route.nextJunction();
    if (junction !== this.judged) {
      this.judged = junction;
      pilot.ignoreLights = rng.chance(VIOLATION.redLight * violations);
    }

    if (this.route.onHighway || this.route.strand) {
      this.wrongWayTime = 0; // через отбойник на встречку не выехать, полосой управляет автопилот
      return;
    }
    const toJunction = junction ? junction.s - this.route.s : 0;
    if (this.wrongWayTime <= 0 && toJunction > 25 && rng.chance(VIOLATION.wrongWay * violations * dt)) {
      this.wrongWayTime = rng.range(3, 6);
    }
    this.wrongWayTime -= dt;
    // Перед перекрёстком или перед лобовым столкновением возвращается в свою полосу.
    if (toJunction < 14 || (pilot.plan.car && this.wrongWayTime < 4.5)) this.wrongWayTime = 0;
    const target = this.wrongWayTime > 0 ? -ROAD.laneWidth : 0;
    pilot.bias += clamp(target - pilot.bias, -3 * dt, 3 * dt);
  }
}
