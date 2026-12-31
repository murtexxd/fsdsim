import { clamp, lerp, wrapAngle } from '../core/math.ts';
import type { RoadKind } from '../sensors/navigator.ts';

/** По чему камера решает, как смотреть: дорога и поворот по навигатору, своя машина и то, что видит сеть. */
export interface Surroundings {
  road: RoadKind;
  /** Куда поворачиваем на следующем перекрёстке: 1 вправо, -1 влево, 0 прямо. И сколько до его середины, м. */
  turn: number;
  distance: number;
  speed: number;
  steer: number;
  /** Самая дальняя машина, которую сеть уверенно видит впереди, и самая дальняя позади, м. */
  farthest: number;
  rear: number;
  /** На сколько метров вправо уходит путь впереди. */
  drift: number;
  /** Докуда сеть вообще видит, м. */
  limit: number;
  manoeuvre: Manoeuvre;
  /** Кто-то в опасности: резко приблизиться и показать его и нашу машину, м от неё. */
  focus: { forward: number; right: number } | null;
}

/** Что происходит с парковкой. */
export interface Manoeuvre {
  parking: boolean;
  /** Куда встаём, м от машины. */
  spot: { forward: number; right: number } | null;
  /** Припарковались и стоим: с какой стороны от носа показать машину, рад. */
  farewell: number | null;
}

export const NO_MANOEUVRE: Manoeuvre = { parking: false, spot: null, farewell: null };

/**
 * Как смотреть на каждой дороге. ahead: сколько метров дороги видно впереди, не меньше и не больше, и секунд пути.
 * behind: то же позади. low: под каким углом к земле виден дальний край, рад: чем меньше, тем ниже камера.
 */
const LOOK: Record<RoadKind, { ahead: [number, number, number]; behind: [number, number]; low: number }> = {
  city: { ahead: [40, 75, 2.6], behind: [8, 13], low: 0.16 },
  land: { ahead: [52, 95, 2.4], behind: [7, 7], low: 0.09 },
  highway: { ahead: [65, 105, 2.8], behind: [9, 16], low: 0.13 },
  autobahn: { ahead: [85, 120, 2.6], behind: [10, 24], low: 0.13 },
};
/** Вид сверху: сколько видно впереди и позади, м, и насколько камера уходит в сторону поворота. */
const TOP = { ahead: 25, behind: 14, side: 6 };
/** Едем задом: камера смотрит назад. ahead тут это сколько видно за машиной, м. */
const BACK = { ahead: [18, 34], behind: 7, tilt: 0.12, low: 0.26 } as const;
/** С какой скорости назад камера разворачивается и с какой вперёд возвращается, м/с; сколько ждёт на месте, с. */
const TURN = { back: -0.4, forward: 0.5, wait: 2.5 };
/** Паркуемся: сверху и близко. least: сколько видно в каждую сторону хотя бы, room: запас за местом, most: предел, м. */
const PARK = { least: 7.5, room: 4, most: 20 };
/** Прощальный вид: низко и рядом, камера чуть покачивается вокруг машины. */
const BYE = { ahead: 40, behind: 4.4, low: 0.05, time: 2.2, sway: 0.17, pace: 0.35 };
/** Опасность впереди: ближе и ниже, но сверху видно, сколько до неё. room: запас за ней, м; time: за сколько секунд долетаем. */
const DANGER = { least: 14, most: 50, room: 8, behind: 4.5, tilt: 0.12, low: 0.2, time: 0.42 };
/** На каком расстоянии до середины перекрёстка камера начинает подниматься и где она уже сверху, м. */
const RISE = { turn: [38, 20], straight: [30, 15] } as const;
/** Проезжая перекрёсток прямо, смотрим почти сверху, но не совсем. */
const STRAIGHT = 0.8;
/** Запас, чтобы дальняя машина не липла к краю, м. */
const MARGIN = 10;
/** За сколько секунд камера доезжает: поднимается, отдаляется и приближается. */
const TIME = { tilt: 0.75, out: 0.8, in: 1.6, side: 0.9, yaw: 1.3 };

/** Камера экрана «Глазами сети». Меняется плавно, с разгоном и торможением, поэтому не дёргается. */
export class EyeCamera {
  /** Сколько метров дороги показать впереди и позади. */
  readonly ahead = new Glide(45);
  readonly behind = new Glide(8);
  /** 0: сзади и чуть сверху, 1: ровно сверху, как карта. */
  readonly tilt = new Glide(0);
  /** На сколько метров вправо от машины смотреть. */
  readonly side = new Glide(0);
  readonly low = new Glide(LOOK.city.low);
  /** Куда повёрнут взгляд относительно носа машины, рад вправо: 0 вперёд, пи назад. */
  readonly yaw = new Glide(0);
  /** 1, когда камера показывает припаркованную машину. */
  readonly bye = new Glide(0);
  /** Едем задом и смотрим назад. */
  reversing = false;
  private still = 0;
  private clock = 0;
  private fresh = true;

  /** Со следующего кадра начать с нужного вида сразу, без перелёта. */
  reset(): void {
    this.fresh = true;
    this.reversing = false;
  }

  /** Ещё едет к своему месту. */
  get moving(): boolean {
    return [this.ahead, this.behind, this.side].some((g) => Math.abs(g.speed) > 0.02) || [this.tilt, this.yaw, this.bye].some((g) => Math.abs(g.speed) > 0.002) || this.bye.value > 0.5;
  }

  move(s: Surroundings, dt: number): void {
    const { ahead: [near, far, seconds], behind: [little, much], low } = LOOK[s.road];
    const { parking, spot, farewell } = s.manoeuvre;
    const focus = parking || farewell !== null ? null : s.focus;
    this.noticeReverse(s.speed, dt);
    const back = this.reversing && !parking;
    const bye = farewell !== null;
    const tilt = bye ? 0 : focus ? DANGER.tilt : parking ? 1 : back ? BACK.tilt : overhead(s);
    const reach = Math.min(clamp(Math.max(s.speed * seconds, s.farthest + MARGIN), near, far), s.limit);
    const trail = clamp(s.rear + 4, little, much);
    const step = this.fresh ? Infinity : dt;
    this.fresh = false;
    this.clock = bye ? this.clock + dt : 0;
    this.bye.to(bye ? 1 : 0, BYE.time, step);
    this.look(bye ? Math.PI + farewell - Math.sign(farewell) * BYE.sway * (1 - Math.cos(this.clock * BYE.pace)) : back ? Math.PI : 0, bye ? BYE.time : TIME.yaw, step);
    let ahead = lerp(reach, TOP.ahead, tilt);
    let behind = lerp(trail, TOP.behind, tilt);
    let side = lerp(clamp(s.drift * 0.25, -4, 4), s.turn * TOP.side, tilt);
    if (bye) [ahead, behind, side] = [BYE.ahead, BYE.behind, 0];
    else if (focus) [ahead, behind, side] = [clamp(focus.forward + DANGER.room, DANGER.least, DANGER.most), DANGER.behind, clamp(focus.right / 2, -4, 4)];
    else if (parking) {
      // Машина и место всегда целиком на экране.
      ahead = clamp((spot?.forward ?? 0) + PARK.room, PARK.least, PARK.most);
      behind = clamp(PARK.room - (spot?.forward ?? 0), PARK.least, PARK.most);
      side = clamp((spot?.right ?? 0) / 2, -5, 5);
    } else if (back) [ahead, behind, side] = [clamp(s.rear + 6, ...BACK.ahead), BACK.behind, 0];
    // К опасности летим резко, обратно возвращаемся как обычно.
    const snap = focus ? DANGER.time : null;
    this.tilt.to(tilt, snap ?? (bye ? BYE.time : TIME.tilt), step);
    this.ahead.to(ahead, snap ?? (bye ? BYE.time : ahead > this.ahead.value ? TIME.out : TIME.in * (1 - tilt / 2)), step);
    this.behind.to(behind, snap ?? (bye ? BYE.time : TIME.out), step);
    this.side.to(side, snap ?? TIME.side, step);
    this.low.to(bye ? BYE.low : focus ? DANGER.low : back ? BACK.low : low, snap ?? (bye ? BYE.time : TIME.in), step);
  }

  /** Поворачивает взгляд к goal короткой дорогой. */
  private look(goal: number, time: number, dt: number): void {
    const { yaw } = this;
    yaw.to(yaw.value + wrapAngle(goal - yaw.value), time, dt);
    yaw.value = wrapAngle(yaw.value);
  }

  /** На остановке взгляд не мечется: ждёт, поедем ли дальше назад. */
  private noticeReverse(speed: number, dt: number): void {
    this.still = Math.abs(speed) < 0.1 ? this.still + dt : 0;
    if (speed < TURN.back) this.reversing = true;
    else if (speed > TURN.forward || this.still > TURN.wait) this.reversing = false;
  }
}

/** Насколько сейчас нужен вид сверху: на перекрёстках и в крутых поворотах, где важно не задеть тротуар. */
export function overhead({ road, turn, distance, speed, steer }: Surroundings): number {
  if (road === 'highway' || road === 'autobahn') return 0;
  const [from, to] = turn ? RISE.turn : RISE.straight;
  const crossing = (1 - smooth(to, from, Math.abs(distance))) * (turn ? 1 : STRAIGHT);
  // На скорости руль поворачивают чуть-чуть, а большой угол это всегда тесный поворот.
  const tight = smooth(0.14, 0.32, Math.abs(steer)) * (1 - smooth(9, 14, Math.abs(speed)));
  // Перекрёсток без поворота на Landstraße пролетаем быстро, там камера остаётся сзади.
  const calm = road === 'land' ? 1 - smooth(13, 18, speed) : 1;
  return Math.max(crossing * calm, tight);
}

/** Число, которое плавно трогается к цели и плавно останавливается. */
export class Glide {
  value: number;
  speed = 0;

  constructor(value: number) {
    this.value = value;
  }

  /** time: примерно за сколько секунд доехать. */
  to(goal: number, time: number, dt: number): void {
    if (dt <= 0) return;
    if (!Number.isFinite(dt)) {
      this.value = goal;
      this.speed = 0;
      return;
    }
    // Пружина с критическим затуханием: точное решение, поэтому не раскачивается при любой частоте кадров.
    const w = 2 / time;
    const off = this.value - goal;
    const push = this.speed + w * off;
    const fade = Math.exp(-w * dt);
    this.value = goal + (off + push * dt) * fade;
    this.speed = (this.speed - w * push * dt) * fade;
  }
}

function smooth(lo: number, hi: number, v: number): number {
  const t = clamp((v - lo) / (hi - lo), 0, 1);
  return t * t * (3 - 2 * t);
}
