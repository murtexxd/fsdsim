import { clamp, wrapAngle, type Vec2 } from '../core/math.ts';
import { toLocal } from '../core/obb.ts';
import { DECISION_STEPS, DT, type Simulation } from '../core/simulation.ts';
import { understeer, type Action } from '../core/vehicle.ts';
import { crosses, sizable } from '../sensors/objects.ts';
import { FAR } from '../sensors/viewGrid.ts';
import type { RoadUser, Surroundings } from '../traffic/types.ts';
import { AUTOBAHN, type Strand } from '../world/country.ts';
import { HIGHWAY } from '../world/highway.ts';
import { DIR_X, DIR_Y, ROAD } from '../world/roadNetwork.ts';
import { TURN, type Junction } from '../world/route.ts';
import { cutInLimit, moveAt, onRoad, planWeave, readFlow, WEAVE_BRAKE, WEAVE_DEFAULTS, type Arc, type FlowCar, type Weave, type WeaveSettings } from './weaver.ts';
import { throttleFor, type Controller } from './controller.ts';
import { CALM, manners, weaveManners, WEAVING, type DrivingStyle, type Manners } from './style.ts';

/** Решение автопилота до перевода в педали; это же правильный ответ для обучения нейросети. */
export interface Plan {
  steer: number;
  targetSpeed: number;
  /** Что заставило притормозить. */
  light: boolean;
  car: boolean;
  pedestrian: boolean;
  /** Куда сейчас лучше перестроиться на шоссе или автобане: 1 влево, 0 вправо, 0.5 никуда, -1 не там или решает маршрут. */
  lane: number;
  /** Полоса, на которую он бы сейчас перестроился: 0 правая. */
  row: number;
}

/** За сколько метров до съезда занимать правую полосу. */
export function exitPrepare(aggression: number): number {
  return 260 - 90 * aggression;
}

/** То же на автобане: на каждую полосу, которую надо пересечь, нужно своё место. */
export function autobahnPrepare(row: number): number {
  return 500 + 250 * row;
}

/** С какой задержкой машина слушается руля, с. */
const STEER_LAG = 0.25;
/** За сколько метров до съезда заканчивать шашки. */
const WEAVE_EXIT = 110;
/** С какой скоростью проскакивает на красный, м/с. */
const RED_ROLL = 7;
const SAMPLE_STEP = 1.5;
const MAX_SAMPLES = 24;
const SIDE_MARGIN = 0.35;
/** За сколько метров до начала перекрёстка остановиться: бампер встаёт за 1,5 м до стоп-линии. */
const STOP_MARGIN = 2.2;
/** Дальше этого машины на автобане не мешают, м: столько видно и с камеры. */
const AUTOBAHN_SIGHT = 185;
/** Съезд пропущен, если за столько метров до него мы ещё настолько левее правой полосы. */
const MISSED = { left: 30, side: 1.5 };
/** На сколько секунд вперёд смотреть, куда соседа ведёт вбок, и ближе скольких метров он считается стоящим сбоку. */
const DRIFT_SECONDS = 1.2;
const BESIDE = 7;
/** Кто столько секунд не может повернуть налево, того встречные пропускают. */
const PATIENCE = 20;
/** Глаза передней камеры, м вперёд от центра машины. */
const EYE = 0.6;
/** На дугах круче этой, 1/м, автобан уже кончился: это съезд. */
const RAMP_CURVE = 1 / 200;
/** На шоссе путь проверяется дальше, для этого точки ставятся реже. */
const HIGHWAY_STEP = 4;

/**
 * Автопилот по правилам. Знает точный маршрут и всё, что вокруг: рулит на точку
 * впереди (pure pursuit), соблюдает светофоры, держит дистанцию, пропускает пешеходов.
 * Ведёт машины трафика и служит учителем для нейросети.
 */
export class Autopilot implements Controller {
  readonly everySteps = DECISION_STEPS;
  manners: Manners;
  style: DrivingStyle;
  /** Манеры выбранного стиля: на время шашек их заменяют другие. */
  private ownManners: Manners;
  /** Полоса, которую задаёт другой водитель (нейросеть, которую учим): 0 правая, дальше левее. null: выбираем сами. */
  command: number | null = null;
  readonly plan: Plan = { steer: 0, targetSpeed: 0, light: false, car: false, pedestrian: false, lane: -1, row: 0 };
  /** Режим шашек: на шоссе ныряет в просветы потока. Действует, только когда вокруг есть машины. */
  weaving = false;
  private weaveSettings = WEAVE_DEFAULTS;
  private weaveManners = weaveManners(WEAVE_DEFAULTS);
  /** Шашка, которую он сейчас задумал. */
  weave: Weave | null = null;
  /** Смещение от своей полосы, + вправо. Нарушители выезжают так на встречку. */
  bias = 0;
  ignoreLights = false;
  private readonly target: Vec2 = { x: 0, y: 0 };
  private readonly local = { along: 0, side: 0 };
  private readonly path = new Float64Array(MAX_SAMPLES * 2);
  private sampleStep = SAMPLE_STEP;
  private left = false;
  /** Полоса автобана: 0 правая, 2 левая. */
  private row = 0;
  private anchorX = Infinity;
  private anchorY = Infinity;
  private sinceChange = 10;
  /** Сколько метров нашей полосы в метре разделителя: на дуге не один. */
  private scale = 1;
  /** Не быстрее этого, потому что нас подрезают, м/с. */
  private cutIn = Infinity;
  /** Ближайшая дуга на маршруте. */
  private arc: Arc | null = null;
  /** Наше движение относительно полосы. */
  private flow: FlowCar = { x: 0, y: 0, speed: 0, drift: 0 };
  /** Машины, которые уже учёл планировщик шашек. */
  private seen = new Set<number | undefined>();
  /** Кривизна дороги рядом. */
  private bend = 0;
  /** Кого видно с камер нашей машины. По остальным полосу не выбираем: сеть учится у автопилота, а угадать невидимое она не может. */
  private visible: Set<RoadUser> | null = null;
  private stuckTime = 0;
  private reverseTime = 0;
  private detourTime = 0;
  private reverseSteer = 0;
  private attempts = 0;

  constructor(style: DrivingStyle = CALM, manner: Partial<Manners> = {}) {
    this.style = style;
    this.ownManners = this.manners = { ...manners(style), ...manner };
  }

  setWeave(settings: WeaveSettings): void {
    this.weaveSettings = settings;
    this.weaveManners = weaveManners(settings);
  }

  setStyle(style: DrivingStyle, manner: Partial<Manners> = {}): void {
    this.style = style;
    this.ownManners = this.manners = { ...manners(style), ...manner };
  }

  /** Машина появилась сразу в этой полосе шоссе или автобана: 0 правая. */
  startIn(row: number): void {
    this.row = row;
    this.left = row > 0;
  }

  /** Едет ли сейчас по левой полосе шоссе. */
  get onLeft(): boolean {
    return this.command === null ? this.left : this.command > 0;
  }

  /** Задуманная шашка точками на дороге. */
  weavePath(self: RoadUser): Vec2[] {
    const { highway } = self.route.roads;
    return this.weave && highway ? this.weave.path.map((p) => onRoad(highway, self, this.scale, p)) : [];
  }

  reset(): void {
    this.weave = null;
    this.stuckTime = 0;
    this.reverseTime = 0;
    this.detourTime = 0;
    this.attempts = 0;
    this.bias = 0;
    this.left = false;
    this.row = 0;
    this.anchorX = this.anchorY = Infinity;
    this.sinceChange = 10;
    this.command = null;
    this.ignoreLights = false;
  }

  act(sim: Simulation): Action {
    return this.drive(sim, sim.traffic);
  }

  drive(self: RoadUser, around: Surroundings): Action {
    const v = self.vehicle;
    const { plan } = this;
    const weaving = this.weaving && self.route.onHighway;
    // В плотном потоке до съезда можно не успеть перестроиться: лучше проехать мимо, чем резать соседей.
    if (self.route.strand?.kind === 'autobahn' && self.route.lateral < -MISSED.side && this.nextExit(self) < MISSED.left) self.route.skipExit();
    this.manners = weaving ? this.weaveManners : this.ownManners;
    this.visible = self.id === 0 && (self.route.onHighway || self.route.strand?.kind === 'autobahn') ? seenBy(self, around) : null;
    this.cutIn = this.weaving ? this.watchSides(self, around) : Infinity;
    if (!weaving || !this.weaveThrough(self, around)) {
      this.weave = null;
      this.chooseLane(self, around);
    }
    plan.steer = this.weave ? this.steerSmoothly(self) : this.steerToRoute(self);
    plan.targetSpeed = this.planSpeed(self, around);

    // Упёрся в препятствие: сдаёт назад. Каждая новая попытка дольше и с другим рулём,
    // иначе в узком месте машина бесконечно повторяла бы один и тот же манёвр.
    const dt = DT * this.everySteps;
    if (self.route.distance < 2 && v.speed > 2) this.attempts = 0;
    const wantsToGo = plan.targetSpeed > 1;
    // Скорость у стены дрожит от ударов, поэтому важно, сдвинулась ли машина.
    if (!wantsToGo || Math.hypot(v.x - this.anchorX, v.y - this.anchorY) > 1) {
      this.anchorX = v.x;
      this.anchorY = v.y;
      this.stuckTime = 0;
    } else this.stuckTime += dt;
    if (this.stuckTime > 1.5) {
      this.stuckTime = 0;
      // Застрял и задним ходом: сразу пробует вперёд.
      this.reverseTime = this.reverseTime > 0 ? 0 : 2.5 + (this.attempts % 5);
      this.reverseSteer = -Math.sign(plan.steer) * (this.attempts % 2);
      this.attempts++;
    }
    if (this.reverseTime > 0) {
      this.reverseTime -= dt;
      if (this.reverseTime <= 0 && this.attempts > 1) this.detourTime = 1.5 + (this.attempts % 4);
      return { steer: this.reverseSteer, throttle: -1 };
    }
    if (this.detourTime > 0) {
      // Прямо к дороге не пускает стена: объезжает её стороной.
      this.detourTime -= dt;
      return { steer: -this.reverseSteer, throttle: throttleFor(4, v.speed) };
    }
    // Чем сильнее поворачивает, тем осторожнее газ: сцепление у колёс одно на всё.
    const cornering = Math.abs(v.speed * v.yawRate) / 9;
    const grip = 1 - 0.8 * Math.min(cornering, 1);
    const throttle = Math.min(throttleFor(plan.targetSpeed, v.speed), grip);
    // Плавно тормозит с запасом, а когда машина впереди уже близко, берёт всё, что осталось у колёс.
    const brake = plan.car || this.weave?.safe === false ? Math.max(Math.sqrt(1 - Math.min(cornering, 0.92) ** 2), grip) : grip;
    return { steer: plan.steer, throttle: this.weave && !plan.pedestrian ? Math.max(throttle, -brake) : throttle };
  }

  private steerToRoute({ vehicle: v, route }: RoadUser): number {
    const lookahead = 3.5 + Math.abs(v.speed) * (route.onHighway || v.speed > 15 ? 0.55 : 0.35);
    this.pathPoint(route, lookahead, v.speed);
    const p = this.target;
    const dx = p.x - v.x;
    const dy = p.y - v.y;
    const right = dy * Math.cos(v.heading) - dx * Math.sin(v.heading);
    const curvature = (2 * right) / Math.max(dx * dx + dy * dy, 1);
    return clamp((Math.atan(curvature * v.params.wheelbase) * understeer(v.speed)) / v.params.maxSteer, -1, 1);
  }

  /** Точка маршрута впереди. Нужное смещение из полосы набирается плавно, поэтому рулит он одинаково, откуда бы ни начал. */
  private pathPoint(route: RoadUser['route'], ahead: number, speed: number): void {
    const p = route.pointAt(route.s + ahead, this.target);
    const reach = (this.sideRate(speed) * ahead) / Math.max(speed, 0.1);
    const off = speed < 6 ? this.bias : route.lateral + clamp(this.bias - route.lateral, -reach, reach);
    if (off === 0) return;
    p.x -= Math.sin(route.pointHeading) * off;
    p.y += Math.cos(route.pointHeading) * off;
  }

  /** На шоссе обгоняет, а агрессивный водитель ещё и шашкует: едет по той полосе, которая сейчас быстрее. */
  private chooseLane(self: RoadUser, around: Surroundings): void {
    const { route, vehicle: me } = self;
    const { highway } = route.roads;
    this.plan.lane = -1;
    this.plan.row = 0;
    const { strand } = route;
    if (strand) {
      this.left = false;
      if (strand.kind === 'autobahn') this.chooseRow(self, around);
      else {
        this.row = 0;
        this.bias = 0;
      }
      return;
    }
    if (!highway || !route.onHighway) {
      this.left = false;
      this.row = 0;
      if (self.id === 0) this.bias = 0; // в городе смещением машин трафика управляет NpcCar
      return;
    }
    this.sinceChange += DT * this.everySteps;
    const mine = highway.locate(me.x, me.y);
    const inner = mine.d < 0;
    const { aggression } = this.style;
    const wanted = this.manners.highwaySpeed;
    const weaving = aggression >= WEAVING;
    // Индекс 0 это правая полоса, 1 левая.
    const free = [true, true];
    const flow = [wanted, wanted];
    const nearest = [Infinity, Infinity];
    for (const other of around.users) {
      if (other.id === self.id || (this.visible && !this.visible.has(other))) continue;
      const v = other.vehicle;
      if (Math.abs(v.x - me.x) > 130 || Math.abs(v.y - me.y) > 130) continue;
      const at = highway.locate(v.x, v.y);
      if (Math.abs(at.d) > HIGHWAY.halfWidth || at.d < 0 !== inner) continue;
      const gap = highway.ahead(mine.s, at.s) * (inner ? 1 : -1);
      const lane = Math.abs(at.d) > (HIGHWAY.leftLane + HIGHWAY.rightLane) / 2 ? 0 : 1;
      // Сколько места съест разница скоростей за время перестроения.
      const reach = 9 - 2 * aggression + Math.max(gap > 0 ? me.speed - v.speed : v.speed - me.speed, 0) * (3 - 1.6 * aggression);
      if (Math.abs(gap) < reach) free[lane] = false;
      if (gap <= 0) continue;
      nearest[lane] = Math.min(nearest[lane], v.speed < wanted - 3 ? gap : Infinity);
      // Чем дальше машина, тем меньше она мешает.
      flow[lane] = Math.min(flow[lane], v.speed + Math.max(gap - 14, 0) / 7);
    }
    const current = this.onLeft;
    const now = +current;
    const next = 1 - now;
    let left = current;
    if (weaving) {
      if (free[next] && flow[next] > flow[now] + 2.2 - 1.2 * aggression) left = !current;
      // Обе полосы свободны: спокойнее ехать справа.
      else if (current && free[0] && flow[0] >= wanted) left = false;
    } else if (!current) left = nearest[0] < 60 && free[1] && flow[1] > flow[0] + 1;
    else if (free[0] && nearest[0] > 80) left = false;

    // Почти стоя влезать нельзя: сзади догоняет поток.
    if (me.speed < 7) left = current;

    const exit = this.exitDistance(self);
    // Рядом со съездом полосу выбирает маршрут, а не обстановка, поэтому учить по этому моменту нельзя.
    if (exit > exitPrepare(aggression) + 40) this.plan.lane = 0.5 + (+left - +current) / 2;
    else left = exit < exitPrepare(aggression) ? current && !free[0] : left && current;
    this.plan.row = +left;
    if (left !== this.left && (this.sinceChange > 2.5 - 1.5 * aggression || !left)) {
      this.left = left;
      this.sinceChange = 0;
    }
    this.bias = this.onLeft ? -ROAD.laneWidth : 0;
  }

  /** Автобан: едет как можно правее, а медленных обгоняет только слева, и к своему съезду заранее уходит вправо. */
  private chooseRow(self: RoadUser, around: Surroundings): void {
    const { route, vehicle: me } = self;
    this.sinceChange += DT * this.everySteps;
    const wanted = this.freeSpeed(self);
    const { aggression } = this.style;
    const last = AUTOBAHN.lanes - 1;
    const free = [true, true, true];
    const flow = [wanted, wanted, wanted];
    // Есть ли впереди справа от полосы машина, которая вот-вот может сама на неё выехать.
    const tempted = [false, false, false];
    // Есть ли в полосе машина прямо сбоку от нас.
    const beside = [false, false, false];
    const { length } = route.roads.country!.autobahn;
    for (const other of around.users) {
      if (other.id === self.id || (this.visible && !this.visible.has(other))) continue;
      const gap = aheadOnAutobahn(self, other, length);
      if (gap === null || Math.abs(gap) > AUTOBAHN_SIGHT) continue;
      const v = other.vehicle;
      const at = rowOf(other);
      // Кто уже поехал вбок, скоро займёт соседнюю полосу: двое не должны влезть в неё с разных сторон.
      const soon = at - (v.speed * Math.sin(v.heading - other.route.heading) * DRIFT_SECONDS) / AUTOBAHN.laneWidth;
      const closing = Math.max(gap > 0 ? me.speed - v.speed : v.speed - me.speed, 0);
      // Вперёд хватает места, чтобы спокойно затормозить. Назад нужно больше: догоняющий может ехать намного быстрее.
      const room = 11 - 2 * aggression + closing * (gap > 0 ? 1.6 : 3.2 - 1.2 * aggression);
      for (let row = 0; row <= last; row++) {
        // Кто перестраивается, занимает обе полосы.
        if (gap > 0 && closing > 2 && gap < 25 + closing * 2.5 && Math.abs(at + 1 - row) < 0.65) tempted[row] = true;
        if (Math.abs(at - row) > 0.65 && Math.abs(soon - row) > 0.5) continue;
        if (Math.abs(gap) < BESIDE) beside[row] = true;
        if (Math.abs(gap) < room) free[row] = false;
        // Чем быстрее едем, тем раньше медленная машина впереди становится помехой.
        if (gap > 0) flow[row] = Math.min(flow[row], v.speed + Math.max(gap - 20, 0) / 5);
      }
    }
    const current = Math.min(this.command ?? this.row, last);
    let row = current;
    const exit = this.nextExit(self);
    if (exit < autobahnPrepare(row)) {
      // Рядом со съездом полосу выбирает маршрут, учить по этому моменту нельзя.
      if (row > 0 && free[row - 1]) row--;
    } else {
      if (me.speed > 12) {
        if (row < last && flow[row] < wanted - 1.5 && flow[row + 1] > flow[row] + 1.5 && free[row + 1]) row++;
        else if (row > 0 && flow[row - 1] > wanted - 1 && free[row - 1] && !tempted[row - 1]) row--;
      }
      if (exit > autobahnPrepare(current) + 40) this.plan.lane = 0.5 + (row - current) / 2;
      if (this.command === null && this.sinceChange < 2 - aggression) row = current;
    }
    // Начал перестраиваться, а место заняли: пока сам ещё в прежней полосе, возвращается.
    const mine = rowOf(self);
    const home = clamp(Math.round(mine), 0, last);
    if (this.command === null && beside[current] && home !== current && !beside[home]) row = home;
    this.plan.row = row;
    if (row !== this.row) {
      this.row = row;
      this.sinceChange = 0;
    }
    this.bias = -(this.command ?? this.row) * AUTOBAHN.laneWidth;
  }

  /** Метров до съезда с автобана, на который ведёт маршрут. */
  private nextExit({ route }: RoadUser): number {
    for (let i = route.lane + 1; i < route.lanes.length; i++) {
      const kind = route.roads.strand(route.lanes[i])?.kind;
      if (kind === 'ramp') return route.distanceTo(i);
      if (kind !== 'autobahn') break;
    }
    return Infinity;
  }

  /** С какой скоростью едет по этой дороге, если никто не мешает. */
  private freeSpeed(self: RoadUser): number {
    const { route } = self;
    const { cruiseSpeed, highwaySpeed, autobahnSpeed, landSpeed } = this.manners;
    const kind = route.strand?.kind;
    if (kind === 'autobahn') return autobahnSpeed;
    // По въезду разгоняется до скорости потока, на съезде скорость ограничат изгибы.
    if (kind === 'ramp') return route.strand!.merge === Infinity || route.along > route.strand!.merge - 60 ? autobahnSpeed : 20;
    if (kind === 'land') {
      // К городу подъезжает уже с городской скоростью: за мостом бывает очередь к светофору.
      const left = route.strand!.line.length - route.along;
      return route.strand!.next.length ? landSpeed : Math.min(landSpeed, Math.sqrt(cruiseSpeed ** 2 + 3 * Math.max(left - 45, 0)));
    }
    if (kind === 'turn' && route.strand!.turn === 0) return landSpeed;
    return route.onHighway ? highwaySpeed : cruiseSpeed;
  }

  /** Въезд на автобан: разгоняется и подстраивается под просвет, а если его нет, ждёт в конце полосы разгона. */
  private rampLimit(self: RoadUser, around: Surroundings): number {
    const { route, vehicle: me } = self;
    const strand = route.strand;
    if (!strand || strand.merge === Infinity || route.along < strand.merge - 40) return Infinity;
    const { length } = route.roads.country!.autobahn;
    const left = strand.line.length - route.along - 58;
    if (left < -12) return Infinity; // уже перестраивается
    let limit = Infinity;
    for (const other of around.users) {
      if (other.id === self.id || other.route.strand?.kind !== 'autobahn') continue;
      const row = -other.route.lateral / AUTOBAHN.laneWidth;
      if (row > 0.7) continue;
      const gap = aheadOnAutobahn(self, other, length);
      if (gap === null) continue;
      const v = other.vehicle.speed;
      // Поток встал и ждёт нас: если ждать его, не поедет никто.
      if (gap < -me.params.length - 1.5 && v < 2) continue;
      if (gap > -10 - Math.max(v - me.speed, 0) * 3.2 && gap < 9 + Math.max(me.speed - v, 0) * 2) {
        limit = Math.min(limit, this.stopSpeed(Math.max(left, 0)), gap > 4 ? Math.max(v - 2, 0) : Infinity);
      }
    }
    return limit;
  }

  /** Перекрёсток без светофора: уступает тем, кто едет по главной или навстречу. */
  private yieldLimit(self: RoadUser, around: Surroundings): number {
    const { route } = self;
    const { roads } = route;
    if (!route.strand) return Infinity;
    const next = roads.strand(route.lanes[route.lane + 1]);
    if (!next?.yields.length) return Infinity;
    const dist = route.distanceTo(route.lane + 1) - 2.6;
    if (dist > 60 || dist < -1.5) return Infinity;
    // Через обе полосы ехать дольше, чем вписаться в ближнюю.
    const seconds = next.turn === TURN.left ? 6.6 : 5.2;
    for (const other of around.users) {
      if (other.id === self.id || !other.route.strand || !next.yields.includes(other.route.strand.id)) continue;
      const theirs = other.route;
      const passing = theirs.strand!.kind === 'turn';
      const after = roads.strand(theirs.lanes[theirs.lane + 1]);
      // Стоит и сам ждёт, чтобы повернуть налево.
      if (!passing && after?.turn === TURN.left && other.vehicle.speed < 2) continue;
      const left = theirs.strand!.line.length - theirs.along;
      if (passing ? left > 6 : left < 9 + Math.max(other.vehicle.speed, 4) * seconds) return this.stopSpeed(dist);
    }
    return Infinity;
  }

  /** Продумывает шашку и выбирает по ней полосу. false, если шашковать не среди кого или скоро съезд. */
  private weaveThrough(self: RoadUser, around: Surroundings): boolean {
    const { highway } = self.route.roads;
    const { speed, x, y } = self.vehicle;
    if (!highway || this.command !== null) return false;
    this.scale = this.bend > 0.01 ? 1 + highway.locate(x, y).d / HIGHWAY.radius : 1;
    const { me, others } = readFlow(self, around, highway, this.scale);
    const room = this.exitDistance(self) - WEAVE_EXIT;
    if (!others.length || room < 0 || speed < 7) return false;
    const last = this.weave?.move;
    const passed = last ? last.passed + DT * this.everySteps : 0;
    const move = last && passed < last.time ? { ...last, passed } : null;
    this.flow = me;
    this.weave = planWeave({ me, others, wanted: this.manners.highwaySpeed, left: this.left, move, room, rate: this.weaveSettings.rate, gap: this.weaveSettings.gap, arc: this.arc });
    this.seen = new Set(others.map((o) => o.id));
    this.plan.lane = -1;
    this.left = this.weave.left;
    this.bias = this.left ? -ROAD.laneWidth : 0;
    return true;
  }

  /** Подрезают и на съезде, где шашек уже нет. */
  private watchSides(self: RoadUser, around: Surroundings): number {
    const { highway } = self.route.roads;
    if (!highway || !highway.contains(self.vehicle.x, self.vehicle.y)) return Infinity;
    const { me, others } = readFlow(self, around, highway, 1);
    return cutInLimit(me, others);
  }

  /** Ведёт по плавной кривой шашки: знает её изгиб заранее, поэтому руль поворачивает, а не дёргает. */
  private steerSmoothly({ vehicle: v, route }: RoadUser): number {
    const { move, left } = this.weave!;
    const { y, drift } = this.flow;
    const still = { y: left ? -ROAD.laneWidth : 0, drift: 0, push: 0 };
    // Руль и шины отвечают не сразу, поэтому сравнивает, где машина окажется и где должна быть чуть позже.
    // Без этого руль раскачивал бы машину.
    const soon = move ? moveAt(move, move.passed + STEER_LAG) : still;
    const ahead = v.speed * STEER_LAG;
    // Маршрут состоит из отрезков, и руль дёргался бы на каждом изломе. Изгиб берётся у самого шоссе.
    const highway = route.roads.highway!;
    const { s, d } = highway.locate(v.x, v.y);
    const way = d < 0 ? 1 : -1;
    const heading = (dist: number) => highway.pointAt(s + (way * dist) / this.scale, 0).heading;
    const road = wrapAngle(heading(ahead + 3) - heading(ahead - 3)) / 6;
    const turning = v.speed * (v.yawRate - v.speed * road);
    const push = clamp(soon.push + 1.6 * (soon.y - y - drift * STEER_LAG) + 1.9 * (soon.drift - drift - turning * STEER_LAG), -8, 8);
    const curvature = road + push / Math.max(v.speed * v.speed, 25);
    return clamp((Math.atan(curvature * v.params.wheelbase) * understeer(v.speed)) / v.params.maxSteer, -1, 1);
  }

  /** Скорость перестроения, м/с. На дуге плавнее: часть сцепления уже занята поворотом. */
  private sideRate(speed: number): number {
    const rate = this.manners.laneRate * (1 - Math.min(speed * speed * Math.abs(this.bend) * 0.1, 0.6));
    // При торможении зад разгружается, и на резком перестроении его сносит.
    return this.weave && this.plan.targetSpeed < speed - 0.7 ? Math.min(rate, 2) : rate;
  }

  /** Метров до съезда с шоссе. */
  private exitDistance({ route }: RoadUser): number {
    route.nextJunction();
    const exit = route.junctions.find((j) => j.turn !== TURN.straight && !route.roads.isHighwayCorner(j.node));
    return exit ? exit.s - route.s : Infinity;
  }

  private planSpeed(self: RoadUser, around: Surroundings): number {
    const { plan } = this;
    const fast = self.route.onHighway;
    const kind = self.route.strand?.kind;
    const far = kind !== undefined;
    const autobahn = kind === 'autobahn';
    const brakeAccel = autobahn ? this.manners.autobahnBrake : this.manners.brakeAccel;
    const { speed } = self.vehicle;
    let limit = this.freeSpeed(self);
    this.bend = 0;
    this.arc = null;
    const lateralAccel = kind === 'land' ? this.manners.landLateral : this.manners.lateralAccel + (fast || kind === 'ramp' ? 1 : 0);
    this.sampleStep = fast || far ? clamp(self.vehicle.speed * 0.16, SAMPLE_STEP, HIGHWAY_STEP) : SAMPLE_STEP;
    self.route.scanCurvature(this.weave ? 240 : autobahn ? 60 + (speed * speed) / (2 * brakeAccel) : far ? 220 : fast ? 160 : 30, (dist, curvature) => {
      if (curvature < (far ? 0.002 : 0.01)) return;
      if (this.arc && dist - this.arc.to < 15) {
        this.arc.to = dist;
        this.arc.curvature = Math.max(this.arc.curvature, curvature);
      }
      else this.arc ??= { from: dist, to: dist, curvature };
      if (dist < 25) this.bend = Math.max(this.bend, curvature);
      // Крутой поворот на съезд проходит как обычно, даже если до этого шашковал.
      const accel = far && curvature < RAMP_CURVE ? this.manners.autobahnLateral : curvature > 0.05 ? Math.min(lateralAccel, this.ownManners.lateralAccel + 1) : lateralAccel;
      limit = Math.min(limit, Math.sqrt(accel / curvature + 2 * brakeAccel * Math.max(dist - 2, 0)));
    });

    if (this.weave) limit = Math.min(limit, Math.max(self.vehicle.speed + this.weave.accel * (this.weave.accel > 0 ? 1.2 : this.weave.safe ? 0.2 : 0.35), 0));
    limit = Math.min(limit, this.cutIn);
    const free = limit;
    const light = Math.min(this.lightLimit(self, around), this.mergeLimit(self, around), this.yieldLimit(self, around), this.rampLimit(self, around));
    this.samplePath(self);
    const car = Math.min(this.carLimit(self, around), autobahn ? this.followLimit(self, around) : Infinity);
    const pedestrian = this.pedestrianLimit(self, around);
    plan.light = light < free;
    plan.car = car < free;
    plan.pedestrian = pedestrian < free;
    return Math.min(free, light, car, pedestrian, this.zoneLimit(self, around));
  }

  /** Останавливается перед кругом, где паркуется наша машина. Кто уже внутри, спокойно выезжает. */
  private zoneLimit(self: RoadUser, { yieldZone: zone }: Surroundings): number {
    if (!zone || self.id === 0) return Infinity;
    const { x, y } = self.vehicle;
    if (Math.hypot(zone.x - x, zone.y - y) < zone.radius) return Infinity;
    for (let i = 0; i < MAX_SAMPLES; i++) {
      if (Math.hypot(zone.x - this.path[i * 2], zone.y - this.path[i * 2 + 1]) < zone.radius) return this.stopSpeed(i * this.sampleStep);
    }
    return Infinity;
  }

  /** Скорость, с которой ещё можно остановиться через dist метров. */
  private stopSpeed(dist: number): number {
    return dist < 0.4 ? 0 : Math.sqrt(2 * this.manners.brakeAccel * dist);
  }

  private lightLimit(self: RoadUser, around: Surroundings): number {
    const junction = self.route.nextJunction();
    if (!junction || !around.signals.has(junction.node)) return Infinity;
    const dist = junction.s - STOP_MARGIN - self.route.s;
    if (dist > 45) return Infinity;
    const light = around.signals.light(junction.node, junction.dir, around.time);
    const v = self.vehicle.speed;
    if (junction.turn !== TURN.left || dist > 4) self.route.patience = 0;
    else if (v < 0.5) self.route.patience += DT * this.everySteps;
    if (light === 'red' || (light === 'yellow' && (v * v) / 9 < dist + STOP_MARGIN)) {
      if (this.ignoreLights) return Infinity;
      if (this.style.violations < 0.5 || !this.crossingClear(self, junction, around)) return this.stopSpeed(dist);
      // Поперёк никого: притормаживает и проскакивает.
      return Math.max(RED_ROLL, this.stopSpeed(dist));
    }
    if (junction.turn === TURN.left && this.oncoming(self, junction, around)) return this.stopSpeed(dist);
    if (this.letsTurn(self, junction, dist, around)) return this.stopSpeed(dist);
    return Infinity;
  }

  /** Машина трафика первой стоит у линии, а встречная давно не может повернуть налево: пропускает её. */
  private letsTurn(self: RoadUser, { node, dir, turn }: Junction, dist: number, around: Surroundings): boolean {
    if (self.id === 0 || turn === TURN.left || dist > 3 || self.vehicle.speed > 0.5) return false;
    return around.users.some(({ route }) => {
      if (route.patience < PATIENCE) return false;
      const theirs = route.nextJunction();
      return theirs?.node === node && theirs.turn === TURN.left && theirs.dir === (dir + 2) % 4;
    });
  }

  /** Перед въездом на шоссе ждёт просвета в правой полосе. */
  private mergeLimit(self: RoadUser, around: Surroundings): number {
    const { roads } = self.route;
    const junction = self.route.nextJunction();
    if (!roads.highway || !junction || junction.node < 0 || self.route.onHighway || !roads.onHighway(junction.node)) return Infinity;
    const dist = junction.s - STOP_MARGIN - self.route.s;
    if (dist > 40 || dist < -1) return Infinity;
    const gate = roads.highway.locate(roads.nodeX(junction.node), roads.nodeY(junction.node)).s;
    for (const { id, vehicle: v } of around.users) {
      if (id === self.id) continue;
      const at = roads.highway.locate(v.x, v.y);
      // Кто уже сдвинулся из левой полосы, тот перестраивается в правую.
      if (at.d > -(HIGHWAY.leftLane + 0.7) || at.d < -HIGHWAY.halfWidth) continue;
      const toGate = roads.highway.ahead(at.s, gate);
      // Кто разгоняется, подъедет раньше.
      if (toGate > -14 && toGate < 12 + Math.max(v.speed + Math.max(v.accel, 0) * 2, 0) * 4.5) return this.stopSpeed(dist);
    }
    return Infinity;
  }

  /** Можно ли проскочить на красный: поперёк никто не едет, на переходах никого. */
  private crossingClear(self: RoadUser, { node, dir }: Junction, around: Surroundings): boolean {
    const { roads } = self.route;
    const nx = roads.nodeX(node);
    const ny = roads.nodeY(node);
    for (const p of around.pedestrians) {
      if (p.state !== 'walk' && Math.abs(p.x - nx) < 12 && Math.abs(p.y - ny) < 12) return false;
    }
    for (const { id, vehicle: v } of around.users) {
      if (id === self.id) continue;
      const dx = nx - v.x;
      const dy = ny - v.y;
      const dist = Math.hypot(dx, dy);
      const across = Math.abs(Math.cos(v.heading) * DIR_X[dir] + Math.sin(v.heading) * DIR_Y[dir]) < 0.8;
      if (dist < 11 && (across || v.speed < 2)) return false;
      const coming = dx * Math.cos(v.heading) + dy * Math.sin(v.heading) > 0;
      if (across && coming && dist < 14 + Math.max(v.speed, 5) * 4) return false;
    }
    return true;
  }

  /** Есть ли встречная машина, которой надо уступить при повороте налево. */
  private oncoming(self: RoadUser, junction: Junction, around: Surroundings): boolean {
    const { roads } = self.route;
    const nx = roads.nodeX(junction.node);
    const ny = roads.nodeY(junction.node);
    const dx = -DIR_X[junction.dir];
    const dy = -DIR_Y[junction.dir];
    // Встречная улица может изгибаться: тогда меряем вдоль неё.
    const opposite = roads.hasRoad(junction.node, junction.dir) ? roads.laneEnd(junction.node * 4 + junction.dir) : -1;
    const facing = opposite * 4 + ((junction.dir + 2) % 4);
    const bent = opposite >= 0 && roads.isCurved(facing);
    for (const other of around.users) {
      if (other.id === self.id) continue;
      const v = other.vehicle;
      if (Math.cos(v.heading) * dx + Math.sin(v.heading) * dy < (bent ? 0.6 : 0.8)) continue;
      let toCenter = (nx - v.x) * dx + (ny - v.y) * dy;
      let side = Math.abs((v.x - nx) * dy - (v.y - ny) * dx);
      if (bent && toCenter > 0) {
        const at = roads.locate(facing, v.x, v.y);
        toCenter = roads.pitch - at.along;
        side = Math.abs(at.side);
      }
      if (toCenter < -6 || toCenter > 32 || side > 4.5) continue;
      if (other.route.nextJunction()?.turn === TURN.left && toCenter > 9) continue;
      // Мы ждём давно, и он нас пропускает: стоит у своей линии.
      if (self.route.patience > PATIENCE && other.id !== 0 && v.speed < 0.3 && toCenter > 9) continue;
      return true;
    }
    return false;
  }

  /** Раскладывает путь впереди на точки, с которыми сравниваются машины и пешеходы. */
  private samplePath(self: RoadUser): void {
    for (let i = 0; i < MAX_SAMPLES; i++) {
      this.pathPoint(self.route, 2.5 + i * this.sampleStep, self.vehicle.speed);
      this.path[i * 2] = this.target.x;
      this.path[i * 2 + 1] = this.target.y;
    }
  }

  private carLimit(self: RoadUser, around: Surroundings): number {
    const me = self.vehicle;
    const { local, path } = this;
    // Перед дугой поток тормозит, поэтому дистанция больше.
    const braking = this.arc && this.arc.from < 80 && this.bend < 0.01;
    // За городом едут быстрее, и тормоза отвечают не мгновенно: просвет растёт со скоростью.
    const headway = this.weave ? me.speed * (braking ? 0.12 : 0) : self.route.strand ? Math.max(me.speed - 5, 0) * (0.45 - 0.15 * this.style.aggression) : 0;
    const brake = this.weave ? WEAVE_BRAKE : this.manners.brakeAccel;
    let limit = Infinity;
    const country = self.route.strand?.kind === 'autobahn' ? self.route.roads.country : null;
    const ahead = self.route.strand ? self.route.lanes.slice(self.route.lane, self.route.lane + 4) : [];
    for (const other of around.users) {
      if (other.id === self.id || (this.weave?.safe && this.seen.has(other.id))) continue;
      const v = other.vehicle;
      // Тех, кто едет по автобану вместе с нами, учитывает followLimit().
      if (country && aheadOnAutobahn(self, other, country.autobahn.length) !== null) continue;
      // Едет по мосту над нами или под ним. Очередь у съезда с моста тоже ниже нас, но она на нашей дороге.
      if (Math.abs(v.z - me.z) > 2.2 && !ahead.includes(other.route.lanes[other.route.lane])) continue;
      const range = 9 + MAX_SAMPLES * this.sampleStep;
      if (Math.abs(v.x - me.x) > range || Math.abs(v.y - me.y) > range) continue;
      const angle = Math.abs(wrapAngle(v.heading - me.heading));
      // Машину, едущую наперерез, учитываем с запасом вперёд. Между собой уступает только одна.
      // По шоссе едем по главной: уступают нам.
      const crossing = !self.route.onHighway && !self.route.strand && angle > 0.6 && angle < 2.5 && (self.id === 0 || (other.id !== 0 && self.id > other.id));
      const front = v.params.length / 2 + 0.3 + (crossing ? Math.max(v.speed, 0) * 1.2 : 0);
      const side = (v.params.width + me.params.width) / 2 + SIDE_MARGIN;
      for (let i = 0; i < MAX_SAMPLES; i++) {
        toLocal(v, path[i * 2], path[i * 2 + 1], local);
        if (local.along < -v.params.length / 2 - 0.3 || local.along > front || Math.abs(local.side) > side) continue;
        const gap = 2.5 + i * this.sampleStep - me.params.length / 2 - this.manners.gap - headway;
        const along = Math.max(v.speed * Math.cos(angle), 0);
        limit = Math.min(limit, gap < 0.4 ? Math.max(along - 1 - (this.weave ? 2 * (0.4 - gap) : 0), 0) : Math.sqrt(along * along + 2 * brake * gap));
        break;
      }
    }
    return limit;
  }

  /**
   * Автобан: с какой скоростью догонять машину впереди. Она уезжает, поэтому тормозить надо не до нуля,
   * а до её скорости, и только если обойти её не вышло.
   */
  private followLimit(self: RoadUser, around: Surroundings): number {
    const { aggression } = this.style;
    const { length } = self.route.roads.country!.autobahn;
    const rows = [rowOf(self), this.command ?? this.row];
    let limit = Infinity;
    for (const other of around.users) {
      if (other.id === self.id || (this.visible && !this.visible.has(other))) continue;
      const gap = aheadOnAutobahn(self, other, length);
      if (gap === null || gap <= 0 || gap > AUTOBAHN_SIGHT || !rows.some((row) => Math.abs(rowOf(other) - row) < 0.6)) continue;
      // Кто ещё на полосе разгона, нам не мешает.
      if (other.route.strand!.kind === 'ramp' && other.route.strand!.line.length - other.route.along > 70) continue;
      const v = Math.max(other.vehicle.speed, 0);
      const room = Math.max(gap - self.vehicle.params.length - 3 - (0.5 - 0.2 * aggression) * v, 0);
      limit = Math.min(limit, v + Math.min(0.7 * room, Math.sqrt(2 * this.manners.autobahnBrake * room)));
    }
    return limit;
  }

  private pedestrianLimit(self: RoadUser, around: Surroundings): number {
    const me = self.vehicle;
    const { path } = this;
    const reach = me.params.width / 2 + 0.9;
    let limit = Infinity;
    for (const p of around.pedestrians) {
      if (p.state !== 'cross' || Math.abs(p.x - me.x) > 40 || Math.abs(p.y - me.y) > 40) continue;
      // Человек прямо у бампера или обходит стоящую машину: ждём.
      const rx = p.x - me.x;
      const ry = p.y - me.y;
      const along = rx * Math.cos(me.heading) + ry * Math.sin(me.heading);
      const side = Math.abs(ry * Math.cos(me.heading) - rx * Math.sin(me.heading));
      if (along > -me.params.length / 2 - 0.5 && along < me.params.length / 2 + 1.5 && side < me.params.width / 2 + 0.7) return 0;
      for (let i = 0; i < MAX_SAMPLES; i++) {
        const ahead = 2.5 + i * this.sampleStep;
        // Где пешеход окажется к моменту, когда мы доедем до этой точки.
        const time = Math.min(ahead / Math.max(me.speed, 3) + 1, 4);
        const mx = p.vx * time;
        const my = p.vy * time;
        const dx = path[i * 2] - p.x;
        const dy = path[i * 2 + 1] - p.y;
        const len2 = mx * mx + my * my;
        const t = len2 > 0 ? clamp((dx * mx + dy * my) / len2, 0, 1) : 0;
        if (Math.hypot(dx - mx * t, dy - my * t) > reach) continue;
        limit = Math.min(limit, this.stopSpeed(ahead - me.params.length / 2 - 2));
        break;
      }
    }
    return limit;
  }
}

/** Машины, которые попадают в дальнюю сетку сети, достаточно крупны на кадрах и не закрыты другими. */
function seenBy({ vehicle: me, id }: RoadUser, { users }: Surroundings): Set<RoadUser> {
  const cos = Math.cos(me.heading);
  const sin = Math.sin(me.heading);
  const eyeX = me.x + cos * EYE;
  const eyeY = me.y + sin * EYE;
  const near = users.filter((o) => {
    if (o.id === id) return false;
    const dx = o.vehicle.x - me.x;
    const dy = o.vehicle.y - me.y;
    const forward = dx * cos + dy * sin;
    const right = dy * cos - dx * sin;
    return forward < FAR.ahead && forward > FAR.ahead - FAR.rows * FAR.cell && Math.abs(right) < FAR.side && sizable(forward, right);
  });
  const boxes = near.map((user) => {
    const { x, y, heading, params } = user.vehicle;
    return { user, x, y, cos: Math.cos(heading), sin: Math.sin(heading), halfLength: params.length / 2, halfWidth: params.width / 2 };
  });
  const open = boxes.filter((b) => [-0.9, 0.9].some((s) => [-0.9, 0.9].some((a) => {
    const x = b.x + b.cos * b.halfLength * a - b.sin * b.halfWidth * s;
    const y = b.y + b.sin * b.halfLength * a + b.cos * b.halfWidth * s;
    return !boxes.some((o) => o !== b && crosses(o, eyeX, eyeY, x, y));
  })));
  return new Set(open.map((b) => b.user));
}

/** Полоса автобана, на которой машина сейчас: 0 правая, между полосами дробная. Кто разгоняется на въезде, скоро будет в правой. */
export function rowOf({ route }: RoadUser): number {
  return route.strand!.kind === 'ramp' ? 0 : -route.lateral / AUTOBAHN.laneWidth;
}

/** Где машина на автобане, м по ходу движения. Въезд меряем от места, где он вливается; до полосы разгона он ещё не на автобане. */
function placeInFlow({ route }: RoadUser, { kind, flow, merge, line }: Strand): number | null {
  if (kind === 'autobahn') return flow!.at + route.along;
  return route.along > merge - 40 ? flow!.at - (line.length - route.along) : null;
}

/** Сколько метров по автобану до другой машины, + впереди. null, если она не на нашей стороне. */
export function aheadOnAutobahn(self: RoadUser, other: RoadUser, length: number): number | null {
  const mine = self.route.strand;
  const theirs = other.route.strand;
  if (!mine?.flow || !theirs?.flow || mine.flow.way !== theirs.flow.way) return null;
  const a = placeInFlow(self, mine);
  const b = placeInFlow(other, theirs);
  if (a === null || b === null) return null;
  const gap = (((b - a) % length) + length) % length;
  return gap > length / 2 ? gap - length : gap;
}
