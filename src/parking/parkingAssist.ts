import type { Controller } from '../control/controller.ts';
import { clamp, wrapAngle } from '../core/math.ts';
import { DT, type Simulation } from '../core/simulation.ts';
import { DEFAULT_VEHICLE, type Action, type Vehicle } from '../core/vehicle.ts';
import { planPath, reversePath, type PathPoint } from './planner.ts';
import { REAR_TO_CENTER, Space, type Rear } from './space.ts';

/** Место, куда нужно встать: центр и направление длинной стороны (в любую сторону). */
export interface Spot {
  x: number;
  y: number;
  angle: number;
}

/** nose: передом, tail: задом. Для мест вдоль дороги не важно. */
export type Entry = 'nose' | 'tail';

export type ParkingState = 'idle' | 'stopping' | 'moving' | 'parked' | 'left' | 'failed';

const WHEELBASE = DEFAULT_VEHICLE.wheelbase;
const CREEP = 1.3;
const CRUISE = 3.5;
/** Дальше этого от места автопарковка не ищет путь, м. */
const RANGE = 45;
/** Если за это время путь не освободился, парковка отменяется, с. */
const PATIENCE = 40;

/**
 * Автопарковка по жёстким правилам. Место ей указывают снаружи (в приложении его находит нейросеть),
 * а путь она строит сама и ведёт машину по нему. Неподвижные препятствия рядом знает точно, как парктроники.
 */
export class ParkingAssist implements Controller {
  readonly everySteps = 1;
  state: ParkingState = 'idle';
  message = '';
  path: PathPoint[] = [];
  /** Сколько миллисекунд искался последний путь. */
  planTime = 0;
  spot: Spot | null = null;
  private entry: Entry = 'tail';
  private leaving = false;
  private index = 0;
  private waiting = 0;
  private replans = 0;

  /** Начинает парковку: машина остановится, найдёт путь и заедет. */
  park(spot: Spot, entry: Entry): void {
    this.begin(false);
    this.spot = spot;
    this.entry = entry;
  }

  /** Выезжает с парковки на полосу. */
  leave(): void {
    this.begin(true);
  }

  /** Уточняет место по ходу дела: чем ближе машина, тем точнее его видно. Путь перестроится на ближайшей остановке. */
  refine(spot: Spot): void {
    this.spot = spot;
  }

  reset(): void {
    this.state = 'idle';
    this.path = [];
    this.spot = null;
    this.message = '';
  }

  get busy(): boolean {
    return this.state === 'stopping' || this.state === 'moving';
  }

  act(sim: Simulation): Action {
    const v = sim.vehicle;
    sim.traffic.yieldZone = this.busy ? { x: this.spot?.x ?? v.x, y: this.spot?.y ?? v.y, radius: 13 } : null;
    if (this.state === 'stopping') {
      if (Math.abs(v.speed) > 0.05) return { steer: v.steer / v.params.maxSteer, throttle: brake(v) };
      this.plan(sim);
    }
    if (this.state !== 'moving') return { steer: 0, throttle: brake(v) };
    return this.follow(sim);
  }

  private begin(leaving: boolean): void {
    this.state = 'stopping';
    this.message = leaving ? 'Выезжаю' : 'Останавливаюсь';
    this.leaving = leaving;
    this.path = [];
    this.waiting = 0;
    this.replans = 0;
    this.spot = null;
  }

  private fail(message: string): void {
    this.state = 'failed';
    this.message = message;
    this.path = [];
  }

  private plan(sim: Simulation): void {
    const started = performance.now();
    const me = rearOf(sim.vehicle);
    let path: PathPoint[] | null = null;
    if (this.leaving) {
      const space = new Space(sim.city, me.x, me.y, RANGE);
      for (const ahead of [6, 9, 12, 3]) path ??= planPath(space, me, laneAhead(sim, ahead));
      if (!path) return this.fail('Не получается выехать: мешают препятствия');
    } else {
      const spot = this.spot!;
      if (Math.hypot(spot.x - me.x, spot.y - me.y) > RANGE) return this.fail('Место слишком далеко, подъедь ближе');
      const space = new Space(sim.city, spot.x, spot.y, RANGE);
      const goal = this.goal(space, spot, me);
      if (!goal) return this.fail('Сюда не встать: места не хватает или оно занято');
      const out = planPath(space, goal, me);
      if (!out) return this.fail('Не нашёл пути к этому месту');
      path = reversePath(out);
    }
    this.planTime = performance.now() - started;
    this.path = path!;
    this.index = 0;
    this.state = 'moving';
    this.message = this.leaving ? 'Выезжаю' : 'Паркуюсь';
  }

  /** Конечное положение: сеть ошибается на десятки сантиметров, поэтому машина встаёт там, где вокруг свободнее. */
  private goal(space: Space, spot: Spot, me: Rear): Rear | null {
    let heading = spot.angle;
    const across = Math.abs(Math.sin(wrapAngle(spot.angle - me.heading))) > 0.7;
    if (across) {
      // Вглубь кармана это от машины к месту.
      const inward = Math.cos(heading) * (spot.x - me.x) + Math.sin(heading) * (spot.y - me.y) > 0;
      if (inward !== (this.entry === 'nose')) heading += Math.PI;
    } else if (Math.cos(wrapAngle(heading - me.heading)) < 0) heading += Math.PI;

    const cos = Math.cos(heading);
    const sin = Math.sin(heading);
    let best: Rear | null = null;
    let bestScore = Infinity;
    for (let a = -0.8; a <= 0.81; a += 0.1) {
      for (let s = -0.7; s <= 0.71; s += 0.1) {
        const x = spot.x + cos * a - sin * s;
        const y = spot.y + sin * a + cos * s;
        const rear = { x: x - cos * REAR_TO_CENTER, y: y - sin * REAR_TO_CENTER, heading };
        const shift = Math.hypot(a, s);
        if (shift >= bestScore) continue;
        const margin = [0.45, 0.3, 0.17].find((m) => space.fits(rear, m));
        if (margin === undefined) continue;
        const score = shift + (0.45 - margin) * 3;
        if (score < bestScore) {
          bestScore = score;
          best = rear;
        }
      }
    }
    return best;
  }

  private follow(sim: Simulation): Action {
    const v = sim.vehicle;
    const me = rearOf(v);
    const { path } = this;
    const last = path.length - 1;

    // Ближайшая точка впереди, но не дальше смены передачи: до неё нужно доехать и остановиться.
    let end = this.index;
    while (end < last && path[end + 1].gear === path[Math.min(this.index + 1, last)].gear) end++;
    let bestDist = Infinity;
    for (let i = this.index; i <= Math.min(end, this.index + 15); i++) {
      const d = Math.hypot(path[i].x - me.x, path[i].y - me.y);
      if (d < bestDist) {
        bestDist = d;
        this.index = i;
      }
    }
    const gear = path[Math.min(this.index + 1, last)].gear;
    const stop = path[end];
    const left = ((stop.x - me.x) * Math.cos(me.heading) + (stop.y - me.y) * Math.sin(me.heading)) * gear;
    const close = this.index >= end - 3;

    if (close && left < 0.04) {
      if (Math.abs(v.speed) > 0.05) return { steer: this.steer(me, end, gear), throttle: brake(v) };
      if (end === last) return this.finish(v);
      if (!this.leaving && this.replans < 2 && this.drifted(me)) {
        this.replans++;
        this.plan(sim);
        if (this.state !== 'moving') return { steer: 0, throttle: brake(v) };
        return this.follow(sim);
      }
      this.index = end + 1;
      return { steer: this.steer(me, this.index, path[this.index].gear), throttle: 0 };
    }

    const steer = this.steer(me, this.index, gear);
    // С места трогается, только когда колёса уже повёрнуты.
    const turning = Math.abs(steer * v.params.maxSteer - v.steer) > 0.12;
    const blocked = this.blocked(sim, this.index, end);
    this.waiting = blocked ? this.waiting + DT : 0;
    if (this.waiting > PATIENCE) this.fail('Путь занят, парковка отменена');
    if (blocked || (turning && Math.abs(v.speed) < 0.2)) return { steer, throttle: brake(v) };

    const remaining = close ? Math.max(left, 0) : (end - this.index) * 0.1;
    let bend = 0;
    for (let i = this.index; i <= Math.min(end, this.index + 25); i++) bend = Math.max(bend, Math.abs(path[i].curvature));
    const limit = Math.min(bend > 0 || gear < 0 ? CREEP : CRUISE, Math.sqrt(1.4 * remaining) + 0.12);
    return { steer, throttle: clamp((limit * gear - v.speed) * 1.6, -1, 1) };
  }

  /** Руль: кривизна пути чуть впереди плюс поправка на отклонение. */
  private steer(me: Rear, index: number, gear: 1 | -1): number {
    const { path } = this;
    const p = path[index];
    const ahead = path[Math.min(index + 3, path.length - 1)];
    const side = (me.y - p.y) * Math.cos(p.heading) - (me.x - p.x) * Math.sin(p.heading);
    const turn = wrapAngle(me.heading - p.heading);
    const curvature = (ahead.gear === gear ? ahead : p).curvature - gear * 1.3 * turn - 0.7 * side;
    return clamp(Math.atan(curvature * WHEELBASE) / DEFAULT_VEHICLE.maxSteer, -1, 1);
  }

  private finish(v: Vehicle): Action {
    this.state = this.leaving ? 'left' : 'parked';
    this.message = this.leaving ? 'Выехал' : 'Припаркован';
    this.path = [];
    return { steer: 0, throttle: brake(v) };
  }

  /** Уточнилось ли место настолько, что путь стоит перестроить. */
  private drifted(me: Rear): boolean {
    const goal = this.path[this.path.length - 1];
    const spot = this.spot!;
    const dx = goal.x + Math.cos(goal.heading) * REAR_TO_CENTER - spot.x;
    const dy = goal.y + Math.sin(goal.heading) * REAR_TO_CENTER - spot.y;
    return Math.hypot(dx, dy) > 0.45 && Math.hypot(spot.x - me.x, spot.y - me.y) > 3;
  }

  /** Есть ли на ближайших метрах пути человек или едущая машина. */
  private blocked(sim: Simulation, from: number, end: number): boolean {
    const { path } = this;
    const { pedestrians, cars } = sim.traffic;
    for (let i = from; i <= Math.min(end, from + 25); i += 5) {
      const p = path[i];
      const cos = Math.cos(p.heading);
      const sin = Math.sin(p.heading);
      const cx = p.x + cos * REAR_TO_CENTER;
      const cy = p.y + sin * REAR_TO_CENTER;
      const near = (x: number, y: number, pad: number) => {
        const dx = x - cx;
        const dy = y - cy;
        return Math.abs(dx * cos + dy * sin) < DEFAULT_VEHICLE.length / 2 + pad && Math.abs(dy * cos - dx * sin) < DEFAULT_VEHICLE.width / 2 + pad;
      };
      for (const q of pedestrians) for (const t of [0, 0.7, 1.4]) if (near(q.x + q.vx * t, q.y + q.vy * t, 0.7)) return true;
      for (const { vehicle: c } of cars) {
        for (const t of [0, 0.8, 1.6]) {
          for (const f of [-1.6, 0, 1.6]) {
            const d = f + c.speed * t;
            if (near(c.x + Math.cos(c.heading) * d, c.y + Math.sin(c.heading) * d, 1.05)) return true;
          }
        }
      }
    }
    return false;
  }
}

function rearOf(v: Vehicle): Rear {
  return { x: v.x - Math.cos(v.heading) * REAR_TO_CENTER, y: v.y - Math.sin(v.heading) * REAR_TO_CENTER, heading: v.heading };
}

/** Тормоз до полной остановки в любую сторону. */
function brake(v: Vehicle): number {
  return Math.abs(v.speed) < 0.02 ? 0 : -Math.sign(v.speed) * Math.min(1, Math.abs(v.speed) * 2 + 0.1);
}

/** Точка на ближайшей полосе впереди машины. */
function laneAhead({ vehicle: v, city: { roads } }: Simulation, ahead: number): Rear {
  const { lane, offset } = roads.nearestLane(v.x, v.y, v.heading);
  // Поперёк дороги курс не говорит о стороне: берём полосу, которая ближе к месту.
  const back = roads.laneEnd(lane) * 4 + ((lane + 2) % 4);
  const mid = roads.lanePoint(lane, offset);
  const other = roads.lanePoint(back, roads.pitch - offset);
  const swap = Math.hypot(other.x - v.x, other.y - v.y) < Math.hypot(mid.x - v.x, mid.y - v.y);
  const [id, at] = swap ? [back, roads.pitch - offset] : [lane, offset];
  const to = Math.min(at + ahead, roads.pitch - 12);
  const p = roads.lanePoint(id, to);
  return { x: p.x, y: p.y, heading: roads.laneHeading(id, to) };
}
