import { manners } from '../control/style.ts';
import { clamp, wrapAngle } from '../core/math.ts';
import type { Highway } from '../world/highway.ts';
import { ROAD } from '../world/roadNetwork.ts';
import { TURN, type Route } from '../world/route.ts';
import type { Gps } from './gps.ts';

/** Числовые входы нейросети по порядку. Кроме них она получает только картинки с камер. */
export const NAV_INPUTS = [
  'gps_speed',
  'turn_straight',
  'turn_right',
  'turn_left',
  'distance_to_turn',
  'course_vs_road_sin',
  'course_vs_road_cos',
  'course_vs_next_sin',
  'course_vs_next_cos',
  'gps_fix',
] as const;

/** Предупреждение об изгибе: на сколько метров вперёд смотреть и какие ускорения считать спокойными, м/с². */
const BEND = { look: 26, lateral: 2.4, brake: 2 };

/** То же для дуг шоссе: столько закладывает и автопилот. */
const ARC = { lateral: 4, brake: 2.5 };

/** Какая дорога под нами, судя по GPS и маршруту. */
export type RoadKind = 'city' | 'land' | 'highway' | 'autobahn';

const OFF_ROUTE = 15;
/** На дугах шоссе путь далеко отходит от линий сетки. */
const OFF_HIGHWAY = 30;
const OFF_AUTOBAHN = 26;
/** За сколько метров до развилки за городом говорит, куда свернуть. В городе следующий перекрёсток всегда не дальше квартала. */
const NOTICE = 72;

/**
 * Обычный навигатор: знает сетку дорог, маршрут и неточный GPS.
 * Не знает полос, разметки, зданий, машин и точного положения.
 */
export class Navigator {
  /** Номер участка маршрута, на котором мы, судя по GPS. */
  leg = 0;
  turn: number = TURN.straight;
  /** До центра следующего перекрёстка, м. */
  distance = 0;
  offRoute = false;
  /** Направление дороги там, где мы, судя по GPS, рад. */
  heading = 0;
  private along = 0;
  private x = 0;
  private y = 0;
  private route: Route | null = null;
  /** Куда дорога пойдёт за развилкой, рад; null в городе: там по сетке. */
  private after: number | null = null;

  update(gps: Gps, route: Route): void {
    this.x = gps.x;
    this.y = gps.y;
    if (route !== this.route) {
      this.route = route;
      this.leg = 0;
    }
    const { lanes, roads } = route;
    if (roads.country) while (this.leg < lanes.length - 1 && this.passed(gps, route)) this.leg++;
    if (roads.country && (roads.strand(lanes[this.leg]) || roads.strand(lanes[this.leg + 1]))) {
      this.guideFar(gps, route);
      return;
    }
    this.after = null;
    const next = lanes[this.leg + 1];
    if (next !== undefined && !roads.country) {
      const p = locate(gps, route, next);
      if (p.along > 10 && Math.abs(p.side) < 12) this.leg++;
    }
    const here = locate(gps, route, lanes[this.leg]);
    const after = lanes[this.leg + 1];
    // Плавный угол это не поворот, а изгиб: подсказка сразу про следующий перекрёсток.
    let last = this.leg;
    let distance = roads.pitch - here.along;
    while (lanes[last + 1] !== undefined && roads.isCorner(lanes[last + 1] >> 2)) distance += roads.pitch - roads.cornerCut(lanes[++last] >> 2);
    this.distance = distance;
    this.heading = here.heading;
    this.along = here.along;
    this.turn = lanes[last + 1] === undefined ? TURN.straight : ((lanes[last + 1] & 3) - (lanes[last] & 3) + 4) % 4;
    const limit = roads.isHighway(lanes[this.leg]) ? OFF_HIGHWAY : OFF_ROUTE;
    this.offRoute = here.off > limit && (after === undefined || locate(gps, route, after).off > limit);
  }

  /** Проехали ли текущий участок. */
  private passed(gps: Gps, route: Route): boolean {
    const { lanes, roads } = route;
    const next = lanes[this.leg + 1];
    const p = locate(gps, route, next);
    const strand = roads.strand(next);
    const near = strand?.kind === 'autobahn' ? 18 : 12;
    return p.along > (strand ? 1 : 10) && Math.abs(p.side) < near;
  }

  /** То же, что в городе, но по дорогам любой длины и формы: повороты только там, где правда надо свернуть. */
  private guideFar(gps: Gps, route: Route): void {
    const { lanes, roads } = route;
    const here = locate(gps, route, lanes[this.leg]);
    this.along = here.along;
    this.heading = here.heading;
    this.turn = TURN.straight;
    this.distance = roads.laneLength(lanes[this.leg]) - here.along;
    this.after = null;
    // Поворот считается от середины перекрёстка, поэтому первые метры на нём он ещё впереди.
    let start = -here.along;
    for (let i = this.leg; i < lanes.length; start += roads.laneLength(lanes[i++])) {
      const strand = roads.strand(lanes[i]);
      const gate = i > this.leg && roads.laneStart(lanes[i]) >= 0 && (!strand || !roads.strand(lanes[i - 1]));
      const middle = strand?.kind === 'turn' ? strand.line.length / 2 : strand ? 25 : 0;
      if (!gate && (!strand || (strand.kind !== 'turn' && !strand.turn))) continue;
      if (start + middle < -8) continue;
      if (start > NOTICE) {
        this.distance = start + middle;
        return this.checkRoute(gps, route, here.off);
      }
      this.distance = start + (gate && strand ? -10 : middle);
      this.turn = gate ? (roads.laneDir(lanes[i]) - roads.laneDir(lanes[i - 1]) + 4) % 4 : strand!.turn;
      if (i === this.leg && strand && strand.kind === 'turn') this.heading = strand.line.at(0).heading;
      this.after = strand?.kind === 'turn' ? strand.line.at(strand.line.length).heading : strand && !gate ? strand.line.at(Math.min(190, strand.line.length)).heading : null;
      break;
    }
    this.checkRoute(gps, route, here.off);
  }

  private checkRoute(gps: Gps, { lanes, roads }: Route, off: number): void {
    const limit = roads.strand(lanes[this.leg])?.kind === 'autobahn' ? OFF_AUTOBAHN : OFF_ROUTE;
    const next = lanes[this.leg + 1];
    this.offRoute = off > limit && (next === undefined || locate(gps, this.route!, next).off > limit);
  }

  /** С какой скоростью можно ехать, чтобы вписаться в изгибы дороги впереди, м/с. На прямых не ограничивает. */
  bendSpeed(aggression = 0): number {
    if (!this.route) return Infinity;
    const { lanes, roads } = this.route;
    if (this.onHighway && roads.highway) return this.arcSpeed(roads.highway, aggression);
    if (roads.strand(lanes[this.leg])) return this.farSpeed(aggression);
    let limit = Infinity;
    let leg = this.leg;
    let along = this.along;
    for (let d = 0; d <= BEND.look; d += 2, along += 2) {
      if (along > roads.pitch) {
        if (lanes[++leg] === undefined) break;
        along -= roads.pitch;
      }
      const curvature = roads.curvatureAt(lanes[leg], along);
      if (curvature > 0.005) limit = Math.min(limit, Math.sqrt((BEND.lateral + 1.2 * aggression) / curvature + 2 * BEND.brake * d));
    }
    return limit;
  }

  /** За городом дороги быстрее, поэтому смотрит дальше. Изгибы проходит так же, как автопилот, у которого сеть учится. */
  private farSpeed(aggression: number): number {
    const { lanes, roads } = this.route!;
    const { autobahnLateral, autobahnBrake, landLateral, lateralAccel, brakeAccel } = manners({ aggression, violations: 0 });
    const autobahn = this.onAutobahn;
    const brake = autobahn ? autobahnBrake : brakeAccel + 0.5;
    let limit = Infinity;
    let { leg, along } = this;
    for (let d = 0; d <= (autobahn ? 420 : 180); d += 4, along += 4) {
      while (along > roads.laneLength(lanes[leg])) {
        along -= roads.laneLength(lanes[leg]);
        if (lanes[++leg] === undefined) return limit;
      }
      const curvature = roads.curvatureAt(lanes[leg], along);
      if (curvature < 0.002) continue;
      const kind = roads.strand(lanes[leg])?.kind;
      const lateral = curvature < 1 / 200 ? autobahnLateral : kind === 'land' ? landLateral : kind === 'ramp' ? lateralAccel + 1 : BEND.lateral + 1.2 * aggression;
      limit = Math.min(limit, Math.sqrt(lateral / curvature + 2 * brake * Math.max(d - 6, 0)));
    }
    return limit;
  }

  private arcSpeed(highway: Highway, aggression: number): number {
    const { s, d } = highway.locate(this.x, this.y);
    const step = 10;
    let limit = Infinity;
    let before = highway.pointAt(s, d).heading;
    // Направление берём из маршрута: GPS ошибается на ширину полосы и больше.
    const way = Math.cos(this.heading - before) > 0 ? 1 : -1;
    // Внутри дуги поворот круче.
    const tighter = way > 0 ? 1.06 : 1;
    for (let ahead = step; ahead <= 160; ahead += step) {
      const { heading } = highway.pointAt(s + way * ahead, d);
      const curvature = (Math.abs(wrapAngle(heading - before)) / step) * tighter;
      before = heading;
      if (curvature > 0.008) limit = Math.min(limit, Math.sqrt((ARC.lateral + 1.2 * aggression) / curvature + 2 * (ARC.brake + 2 * aggression) * Math.max(ahead - step - 4, 0)));
    }
    return limit;
  }

  /** Едем ли по шоссе, судя по маршруту. */
  get onHighway(): boolean {
    return this.route?.roads.isHighway(this.route.lanes[this.leg]) ?? false;
  }

  /** Едем ли по автобану, судя по маршруту. */
  get onAutobahn(): boolean {
    return this.route?.roads.strand(this.route.lanes[this.leg])?.kind === 'autobahn';
  }

  /** Какая дорога под нами, судя по маршруту. Съезды с автобана считаются Landstraße. */
  get road(): RoadKind {
    if (this.onHighway) return 'highway';
    const strand = this.route?.roads.strand(this.route.lanes[this.leg]);
    return !strand ? 'city' : strand.kind === 'autobahn' ? 'autobahn' : 'land';
  }

  /** Метров до съезда с шоссе или автобана по маршруту. */
  exitDistance(): number {
    if (!this.route) return Infinity;
    const { lanes, roads } = this.route;
    if (this.onAutobahn) {
      let left = roads.laneLength(lanes[this.leg]) - this.along;
      for (let i = this.leg + 1; i < lanes.length; left += roads.laneLength(lanes[i++])) if (roads.strand(lanes[i])?.kind !== 'autobahn') return left;
      return Infinity;
    }
    if (!this.onHighway) return Infinity;
    let distance = roads.pitch - this.along;
    for (let i = this.leg + 1; i < lanes.length; i++, distance += roads.pitch) if (!roads.isHighway(lanes[i])) return distance;
    return Infinity;
  }

  /** Насколько правее нас пройдёт наша полоса через столько метров, судя по карте и курсу GPS. Вдали машину по рулю к полосе не отнести. */
  laneAhead(gps: Gps, forward: number): number {
    if (!this.route) return 0;
    const { lanes, roads } = this.route;
    const start = roads.lanePoint(lanes[this.leg], this.along);
    let { leg } = this;
    let along = this.along + forward;
    while (along > roads.laneLength(lanes[leg]) && lanes[leg + 1] !== undefined) along -= roads.laneLength(lanes[leg++]);
    const p = roads.lanePoint(lanes[leg], Math.max(along, 0));
    return (p.y - start.y) * Math.cos(gps.course) - (p.x - start.x) * Math.sin(gps.course);
  }

  /** Заполняет входы в порядке NAV_INPUTS. */
  inputs(gps: Gps, out: Float32Array): Float32Array {
    const current = this.heading;
    const next = this.after ?? current + (this.turn * Math.PI) / 2;
    out[0] = gps.speed / 15;
    out[1] = +(this.turn === TURN.straight);
    out[2] = +(this.turn === TURN.right);
    out[3] = +(this.turn === TURN.left);
    out[4] = clamp(this.distance / 60, -0.3, 1.2);
    out[5] = Math.sin(gps.course - current);
    out[6] = Math.cos(gps.course - current);
    out[7] = Math.sin(gps.course - next);
    out[8] = Math.cos(gps.course - next);
    out[9] = +gps.hasFix;
    return out;
  }
}

/** Положение GPS относительно оси дороги: вдоль, вбок и расстояние до самого участка. */
function locate(gps: Gps, { roads }: Route, lane: number): { along: number; side: number; off: number; heading: number } {
  const p = roads.locate(lane, gps.x, gps.y);
  // На внешней стороне шоссе полоса далеко от линии сетки, на остальных дорогах поправка нулевая.
  if (roads.strand(lane)) {
    const at = roads.strand(lane)!.line.locate(gps.x, gps.y);
    return { along: at.s, side: at.side, off: at.off, heading: at.heading };
  }
  const side = p.side - (roads.laneSide(lane) - ROAD.laneWidth / 2);
  return { along: p.along, side, off: Math.hypot(side, p.along - clamp(p.along, 0, roads.pitch)), heading: p.heading };
}
