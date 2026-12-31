import { clamp, lerp } from '../core/math.ts';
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
}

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
/** На каком расстоянии до середины перекрёстка камера начинает подниматься и где она уже сверху, м. */
const RISE = { turn: [38, 20], straight: [30, 15] } as const;
/** Проезжая перекрёсток прямо, смотрим почти сверху, но не совсем. */
const STRAIGHT = 0.8;
/** Запас, чтобы дальняя машина не липла к краю, м. */
const MARGIN = 10;
/** За сколько секунд камера доезжает: поднимается, отдаляется и приближается. */
const TIME = { tilt: 0.75, out: 0.8, in: 1.6, side: 0.9 };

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
  private fresh = true;

  /** Со следующего кадра начать с нужного вида сразу, без перелёта. */
  reset(): void {
    this.fresh = true;
  }

  /** Ещё едет к своему месту. */
  get moving(): boolean {
    return [this.ahead, this.behind, this.side].some((g) => Math.abs(g.speed) > 0.02) || Math.abs(this.tilt.speed) > 0.002;
  }

  move(s: Surroundings, dt: number): void {
    const { ahead: [near, far, seconds], behind: [little, much], low } = LOOK[s.road];
    const tilt = overhead(s);
    const reach = Math.min(clamp(Math.max(s.speed * seconds, s.farthest + MARGIN), near, far), s.limit);
    const back = clamp(s.rear + 4, little, much);
    const step = this.fresh ? Infinity : dt;
    this.fresh = false;
    this.tilt.to(tilt, TIME.tilt, step);
    const ahead = lerp(reach, TOP.ahead, tilt);
    this.ahead.to(ahead, ahead > this.ahead.value ? TIME.out : TIME.in * (1 - tilt / 2), step);
    this.behind.to(lerp(back, TOP.behind, tilt), TIME.out, step);
    this.side.to(lerp(clamp(s.drift * 0.25, -4, 4), s.turn * TOP.side, tilt), TIME.side, step);
    this.low.to(low, TIME.in, step);
  }
}

/** Насколько сейчас нужен вид сверху: на перекрёстках, в крутых поворотах и при маневрах, где важно не задеть тротуар. */
export function overhead({ road, turn, distance, speed, steer }: Surroundings): number {
  if (road === 'highway' || road === 'autobahn') return 0;
  const [from, to] = turn ? RISE.turn : RISE.straight;
  const crossing = (1 - smooth(to, from, Math.abs(distance))) * (turn ? 1 : STRAIGHT);
  // На скорости руль поворачивают чуть-чуть, а большой угол это всегда тесный поворот.
  const tight = smooth(0.14, 0.32, Math.abs(steer)) * (1 - smooth(9, 14, Math.abs(speed)));
  const reverse = smooth(0.2, 0.8, -speed);
  // Перекрёсток без поворота на Landstraße пролетаем быстро, там камера остаётся сзади.
  const calm = road === 'land' ? 1 - smooth(13, 18, speed) : 1;
  return Math.max(crossing * calm, tight, reverse);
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
