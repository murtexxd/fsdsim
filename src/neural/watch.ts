import type { Pose } from '../core/vehicle.ts';
import { MotionFilter, type Trust } from './motionFilter.ts';
import type { SeenObject } from './objects.ts';
import type { Blob } from './perception.ts';

interface Habits {
  trust(distance: number): Trust;
  /** Насколько быстро такой предмет вообще может двигаться, м/с. */
  speed: number;
  /** Дальше этого за один ответ он уйти не мог, м. */
  reach: number;
  /** Сколько секунд помнить предмет, который сеть перестала видеть. */
  memory: number;
}

export const CARS: Habits = { trust: (d) => ({ along: 0.3 + (d / 35) ** 2, across: 0.25 + d / 150, agility: 4 }), speed: 9, reach: 3.5, memory: 0.5 };
/** Человека вплотную сеть иногда теряет, поэтому помним его дольше. */
export const PEOPLE: Habits = { trust: (d) => ({ along: 0.3 + (d / 30) ** 2, across: 0.2 + d / 120, agility: 2 }), speed: 2.5, reach: 2, memory: 1 };

/** Дальше этого место машины сеть называет грубо, м. */
const DISTANT = 45;
/** Сколько раз надо увидеть предмет, чтобы верить его скорости и помнить его, когда он пропал. */
const SURE = 3;

/** firstSpeed: скорость вперёд, которую назвала сама сеть. Ей верим, пока по перемещению скорость ещё не посчитать. */
export type Tracked = Blob & Partial<SeenObject> & { firstSpeed?: number };

interface Watched {
  motion: MotionFilter;
  last: Blob & Partial<SeenObject>;
  /** Поворот в городе, рад. */
  heading: number;
  hits: number;
  seenAt: number;
}

/**
 * Следит за машинами или людьми, которых видит сеть, чтобы страховка знала, кто куда едет.
 * По одному кадру боковой камеры скорость не понять, поэтому она считается по тому, как предмет сместился.
 * Знает только ответы сети и одометрию своей машины.
 */
export class Watch {
  private readonly habits: Habits;
  private list: Watched[] = [];
  private at = 0;

  constructor(habits: Habits) {
    this.habits = habits;
  }

  reset(): void {
    this.list = [];
  }

  /** Все, кто сейчас вокруг, вместе с недавно пропавшими. Скорость есть только у тех, за кем следим не первый раз. */
  update(seen: readonly (Blob & Partial<SeenObject>)[], pose: Pose, now: number): Tracked[] {
    const { trust, speed, reach, memory } = this.habits;
    const cos = Math.cos(pose.heading);
    const sin = Math.sin(pose.heading);
    for (const { motion } of this.list) motion.advance(now - this.at, trust(0).agility);
    this.at = now;

    const spots = seen.map((b) => ({ b, x: pose.x + b.forward * cos - b.right * sin, y: pose.y + b.forward * sin + b.right * cos }));
    const pairs = this.list.flatMap((w) => spots.map((spot) => ({ w, spot, far: Math.hypot(spot.x - w.motion.x, spot.y - w.motion.y) })));
    const taken = new Set<unknown>();
    for (const { w, spot } of pairs.filter((p) => p.far < reach + Math.max(Math.hypot(p.spot.b.forward, p.spot.b.right) - DISTANT, 0) / 20).sort((a, b) => a.far - b.far)) {
      if (taken.has(w) || taken.has(spot)) continue;
      taken.add(w).add(spot);
      const { b } = spot;
      w.motion.measure(spot.x, spot.y, Math.atan2(b.right, b.forward) + pose.heading, trust(Math.hypot(b.forward, b.right)));
      Object.assign(w, { last: b, heading: b.angle + pose.heading, hits: w.hits + 1, seenAt: now });
    }
    for (const spot of spots) {
      if (taken.has(spot)) continue;
      const { b, x, y } = spot;
      const distance = Math.hypot(b.forward, b.right);
      const motion = new MotionFilter(x, y, trust(distance), speed);
      // Вдали место прыгает на метры, и без подсказки сети о скорости машина от ответа к ответу терялась бы.
      if (distance > DISTANT && b.speedForward !== undefined && b.speedRight !== undefined) {
        motion.measureSpeed(b.speedForward * cos - b.speedRight * sin, b.speedForward * sin + b.speedRight * cos, 4);
      }
      this.list.push({ motion, last: b, heading: b.angle + pose.heading, hits: 1, seenAt: now });
    }
    this.list = this.list.filter((w) => w.seenAt === now || (w.hits >= SURE && now - w.seenAt < memory));

    return this.list.map(({ motion: { x, y, vx, vy }, last, heading, hits }) => {
      const dx = x - pose.x;
      const dy = y - pose.y;
      const sure = hits >= SURE;
      return {
        ...last,
        forward: dx * cos + dy * sin,
        right: dy * cos - dx * sin,
        angle: heading - pose.heading,
        firstSpeed: last.speedForward,
        speedForward: sure ? vx * cos + vy * sin : undefined,
        speedRight: sure ? vy * cos - vx * sin : undefined,
      };
    });
  }
}
