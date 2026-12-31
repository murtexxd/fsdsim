import { clamp, lerp } from '../core/math.ts';
import { DEFAULT_VEHICLE, type Pose } from '../core/vehicle.ts';
import { VIEW } from '../sensors/viewGrid.ts';
import { findLaneLines, lineAt, type LaneLine } from './laneLines.ts';
import { SECTORS, SONAR_REACH, sonar } from './sonar.ts';
import type { SteadyScene, Track } from './steadyScene.ts';

/** О чём предупреждает экран, от самого важного к менее важному. */
export const DANGERS = ['person', 'crash', 'cross', 'red', 'cut', 'side', 'lane', 'behind', 'gap', 'haste'] as const;
export type Danger = (typeof DANGERS)[number];

export interface Alert {
  kind: Danger;
  /** Насколько предупреждение проявилось, от 0 до 1. */
  level: number;
  /** 0: спокойное напоминание, 1: опасно прямо сейчас. */
  urgent: number;
  /** С какой стороны: -1 слева, 1 справа, 0 впереди. */
  side: number;
  /** Сколько секунд горит без перерыва. */
  age: number;
  /** О ком речь. */
  track: Track | null;
  /** Число для подписи: метры, секунды или м/с. */
  value: number;
}

type Finding = Partial<Pick<Alert, 'urgent' | 'side' | 'track' | 'value'>>;

/** Кто ведёт машину. Перестроение по своей воле это как включённый поворотник: на линию тогда не ругаемся. */
export interface Helm {
  /** За рулём сама сеть. */
  net: boolean;
  /** Полоса, в которой водитель хочет ехать. Сменилась: перестраиваемся. У человека null. */
  row: number | null;
  /** Едет шашками: перестраивается всё время. */
  weaving: boolean;
}

/** Сколько секунд опасность должна продержаться, чтобы мы ей поверили, и сколько ещё показывать, когда она прошла. */
const TIMING: Record<Danger, { wait: number; hold: number }> = {
  person: { wait: 0.15, hold: 0.7 },
  crash: { wait: 0.2, hold: 0.8 },
  cross: { wait: 0.25, hold: 0.7 },
  red: { wait: 0.3, hold: 0.3 },
  cut: { wait: 0.3, hold: 0.9 },
  side: { wait: 0.2, hold: 0.8 },
  lane: { wait: 0.15, hold: 0.5 },
  behind: { wait: 0.4, hold: 0.8 },
  gap: { wait: 0.8, hold: 0.8 },
  haste: { wait: 1, hold: 0.8 },
};

const NOSE = DEFAULT_VEHICLE.length / 2;
const HALF = DEFAULT_VEHICLE.width / 2;
/** Предмету верим, когда сеть нашла его столько раз. */
const SURE = 4;

/** Человек: за сколько секунд и метров до него предупреждать, как далеко от нашего пути он ещё мешает, м (ahead: если просто стоит), и как быстро должен к нему идти, м/с. */
const PERSON = { seconds: 3.4, least: 11, most: 45, near: 1.8, ahead: 1.1, walk: 0.45 };
/** Наименьшая скорость, с которой мы кому-то опасны, м/с. */
const MOVING = 1.5;
/** Столкновение: с каким торможением, м/с², ещё можно успеть: обычно тормозят мягче early, а от late уже надо кричать. closing: наименьшая разница скоростей, м/с; room: сколько оставить до бампера, м; near: насколько сбоку от пути машина ещё наша, м. */
const CRASH = { early: 3.6, late: 5.5, closing: 2.5, room: 1.5, near: 1.45 };
/** Дистанция в секундах: меньше from предупреждаем, меньше to это уже опасно. Медленнее speed, м/с, не считаем. */
const GAP = { from: 0.75, to: 0.4, speed: 15 };
/** Наперерез: на сколько секунд вперёд смотрим, запас вокруг машин, м, и с каким торможением, м/с², ещё спокойно успеем её пропустить. */
const CROSS = { seconds: 2.6, room: 0.4, moving: 2, speed: 3, calm: 3.2, hard: 6 };
/** Подрезает: где едет, м сбоку от нашего пути, как быстро смещается к нам, м/с, и за сколько секунд будет перед нами. */
const CUT = { from: 1.7, to: 4.8, drift: 0.6, seconds: 1.8, speed: 9 };
/** Сосед сбоку: от середины нашей машины, м. */
const SIDE = { behind: -8, ahead: 3, from: 1.9, to: 4.7 };
/** Догоняют: разница скоростей, м/с, за сколько секунд доедут, и насколько далеко сбоку, м. */
const BEHIND = { closing: 7, seconds: 4.5, wide: 5.6, speed: 15 };
/** Линия: при каком просвете до колёс предупреждать и когда успокоиться, м; медленнее speed, м/с, молчим. */
const LANE = { on: 0.25, off: 0.42, speed: 7.5, change: 5 };
/** Красный: насколько сеть уверена, и с каким торможением, м/с², ещё можно успеть спокойно. */
const RED = { sure: 0.6, reach: 48, speed: 3, calm: 1.5, hard: 4 };
/** Сеть ехала бы медленнее человека: разница, м/с, и во сколько раз. */
const HASTE = { off: 4, times: 1.25 };
/** Датчики парковки: ниже этой скорости, м/с, включаются сами, если кто-то ближе near, м; сколько секунд стоя гаснут. */
const PARKING = { speed: 2.4, near: 0.9, rest: 3 };

/** Место на нашем пути: сколько до него ехать и насколько оно правее пути, м. */
interface OnPath {
  ahead: number;
  aside: number;
}

/**
 * Ассистенты экрана «Глазами сети»: замечают опасность и говорят, насколько она велика. Знают только то, что ответила сеть
 * и что показано на этом экране, плюс скорость и повороты своей машины. На езду не влияют.
 */
export class Assistants {
  on = true;
  helm: Helm = { net: true, row: null, weaving: false };
  readonly alerts: Record<Danger, Alert & { since: number; seen: number }>;
  /** Линия, на которую наезжаем, относительно машины сейчас. */
  line: LaneLine | null = null;
  /** Расстояния датчиков парковки и насколько они проявились. */
  readonly sonar: number[] = new Array<number>(SECTORS).fill(SONAR_REACH);
  sonarLevel = 0;
  /** Насколько сеть сейчас хочет замедлиться, от 0 до 1. */
  braking = 0;
  /** Часы анимаций, с. */
  clock = 0;
  /** Мигание: от 0 до 1 и обратно, чем опаснее, тем чаще. */
  private phase = 0;
  private lines: LaneLine[] = [];
  /** Где машина была, когда посчитали line. */
  private readonly lastPose: Pose = { x: 0, y: 0, heading: 0, steer: 0 };
  private answers = -1;
  private changed = Infinity;
  private row: number | null = null;
  private still = 0;
  /** Докуда впереди путь показан, а не продолжен прямо, м. */
  private end = 0;
  private path: { forward: number; right: number; s: number }[] = [];

  constructor() {
    this.alerts = Object.fromEntries(DANGERS.map((kind) => [kind, { kind, level: 0, urgent: 0, side: 0, age: 0, track: null, value: 0, since: 0, seen: Infinity }])) as unknown as Assistants['alerts'];
  }

  reset(): void {
    for (const a of Object.values(this.alerts)) Object.assign(a, { level: 0, urgent: 0, age: 0, track: null, since: 0, seen: Infinity });
    this.line = null;
    this.lines = [];
    this.sonarLevel = this.braking = 0;
    this.changed = Infinity;
  }

  /** Есть ли что показывать. */
  get busy(): boolean {
    return this.sonarLevel > 0.01 || DANGERS.some((k) => this.alerts[k].level > 0.01);
  }

  /** О чём написать на экране: самое важное из того, что видно сейчас. */
  get main(): Alert | null {
    const seen = DANGERS.map((k) => this.alerts[k]).filter((a) => a.level > 0.05 && (a.urgent > 0.5 || a.age < REMIND));
    return seen.find((a) => a.urgent > 0.5) ?? seen[0] ?? null;
  }

  /** Куда камере резко приблизиться: к человеку или машине, с которыми можем столкнуться. */
  get focus(): { forward: number; right: number } | null {
    for (const kind of ['person', 'cross', 'crash'] as const) {
      const { track, level, urgent, seen } = this.alerts[kind];
      if (track && level > 0.05 && urgent > 0.55 && seen < TIMING[kind].hold && track.forward > 0) return track;
    }
    return null;
  }

  /** 0..1, для миганий. */
  get blink(): number {
    return 0.5 - 0.5 * Math.cos(this.phase * Math.PI * 2);
  }

  update(scene: SteadyScene, dt: number): void {
    const time = Math.min(dt, 0.1);
    this.clock += time;
    const { thought } = scene;
    if (!this.on || !thought) {
      this.reset();
      return;
    }
    const speed = thought.speed;
    this.path = follow(scene.path.points);
    this.end = scene.path.points.at(-1)?.forward ?? 0;
    const parking = scene.manoeuvre.parking || scene.camera.reversing;
    const found: Partial<Record<Danger, Finding>> = {};
    if (!parking && speed > 0.3) {
      this.people(scene, speed, found);
      this.cars(scene, speed, found);
      this.redLight(scene, speed, found);
      this.lane(scene, speed, found, time);
      this.side(scene, speed, found);
      const { targetSpeed } = scene.readings;
      if (!this.helm.net && speed > targetSpeed + HASTE.off && speed > targetSpeed * HASTE.times) found.haste = { value: targetSpeed, urgent: 0.2 };
    }
    for (const kind of DANGERS) this.settle(kind, found[kind], scene, time);
    this.phase += time * lerp(1.4, 2.6, this.main?.urgent ?? 0);
    this.braking += ((parking ? 0 : ramp(1.5, 7, speed - scene.readings.targetSpeed)) - this.braking) * (1 - Math.exp(-time / 0.25));
    this.feel(scene, speed, parking, time);
  }

  /** Плавно проявляет найденное и гасит то, что прошло. */
  private settle(kind: Danger, finding: Finding | undefined, scene: SteadyScene, dt: number): void {
    const a = this.alerts[kind];
    const { wait, hold } = TIMING[kind];
    a.since = finding ? a.since + dt : Math.max(a.since - dt * 2, 0);
    a.seen += dt;
    if (finding && (a.since >= wait || a.level > 0.3)) {
      a.seen = 0;
      a.since = Math.max(a.since, wait);
    }
    if (finding) {
      const { urgent = 0, side = a.side, track = null, value = a.value } = finding;
      // Новое предупреждение сразу говорит правду, а дальше числа перетекают.
      const k = a.level < 0.05 ? 1 : 1 - Math.exp(-dt / 0.2);
      Object.assign(a, { side, track, urgent: lerp(a.urgent, urgent, k), value: lerp(a.value, value, k) });
    }
    const gone = a.track && !scene.things.cars.includes(a.track) && !scene.things.people.includes(a.track) && !scene.things.lights.includes(a.track);
    // Разъехались: предупреждать уже поздно.
    const passed = a.track !== null && a.track.forward < -1 && (kind === 'person' || kind === 'crash' || kind === 'cross');
    const visible = a.seen < hold && !gone && !passed;
    a.age = visible ? a.age + dt : a.level < 0.05 ? 0 : a.age;
    a.level += (+visible - a.level) * (1 - Math.exp(-dt / (visible ? 0.09 : 0.25)));
    if (a.level < 0.01 && !visible) Object.assign(a, { level: 0, track: null });
  }

  /** Человек на дороге: стоит на нашем пути или успеет на него выйти. */
  private people(scene: SteadyScene, speed: number, found: Partial<Record<Danger, Finding>>): void {
    const was = this.alerts.person;
    // Уже предупредили и притормозили: ведём его, пока не уйдёт с пути.
    if (speed < (was.level > 0.3 ? 0.5 : MOVING)) return;
    const reach = clamp(speed * PERSON.seconds, PERSON.least, PERSON.most);
    let nearest = Infinity;
    const { guide } = scene.thought!;
    const turning = guide.turn !== 0 && Math.abs(guide.distance) < 25;
    for (const p of scene.things.people) {
      if (p.alpha < 0.4 || p.hits < 3 || p.forward < 1) continue;
      // В повороте путь известен только до своего конца.
      if (turning && p.forward > this.end + 2) continue;
      const { ahead, aside } = this.locate(p.forward, p.right);
      const left = ahead - NOSE;
      if (left < 0 || left > reach || left > nearest || !onRoad(scene, p)) continue;
      const walk = velocity(p, scene).right;
      const later = Math.abs(walk) > PERSON.walk && aside * walk < 0 ? Math.abs(aside) - Math.abs(walk) * (left / Math.max(speed, 3) + 0.8) : Infinity;
      // Кто идёт вдоль дороги у края, тот на путь не выходит.
      const inWay = Math.abs(aside) < (Math.abs(walk) > PERSON.walk || was.track === p ? PERSON.near : PERSON.ahead);
      if (!inWay && later > PERSON.near) continue;
      nearest = left;
      found.person = { track: p, value: left, side: Math.sign(aside), urgent: 1 };
    }
  }

  private cars(scene: SteadyScene, speed: number, found: Partial<Record<Danger, Finding>>): void {
    let nearest = Infinity;
    for (const c of scene.things.cars) {
      if (c.alpha < 0.5 || c.hits < SURE || c.missed > 1) continue;
      const v = velocity(c, scene);
      const pace = Math.hypot(v.forward, v.right);
      const { ahead, aside } = this.locate(c.forward, c.right);
      const gap = ahead - NOSE - c.length / 2;
      const along = Math.cos(c.angle);

      // Впереди в нашей полосе.
      if (c.forward > NOSE && Math.abs(aside) < CRASH.near && gap < nearest && along > 0.5) {
        nearest = gap;
        delete found.crash;
        delete found.gap;
        const closing = speed - v.forward;
        const need = closing ** 2 / 2 / Math.max(gap - CRASH.room, 0.3);
        if (closing > CRASH.closing && speed > 3 && need > CRASH.early) found.crash = { track: c, value: gap, urgent: 0.45 + 0.55 * ramp(CRASH.early, CRASH.late, need) };
        const far = Math.max(gap, 0) / speed;
        if (speed > GAP.speed && far < GAP.from && closing > -2) found.gap = { track: c, value: far, urgent: 0.7 * (1 - ramp(GAP.to, GAP.from, far)) };
      }

      // Едет наперерез: и стоит, и движется поперёк нашего пути.
      if (Math.abs(Math.sin(c.angle)) > 0.4 && Math.abs(v.right) > Math.max(CROSS.moving, pace * 0.4) && speed > CROSS.speed && c.forward > 0) {
        const hit = this.meet(c, v, speed);
        const need = hit === null ? 0 : speed ** 2 / 2 / Math.max(speed * hit - 1, 0.5);
        if (hit !== null && need > CROSS.calm) found.cross = { track: c, side: Math.sign(c.right), value: hit, urgent: 0.6 + 0.4 * ramp(CROSS.calm, CROSS.hard, need) };
      }

      // Сосед впереди смещается в нашу полосу.
      const drift = v.right * -Math.sign(aside);
      if (speed > CUT.speed && along > 0.85 && gap > -3 && gap < Math.max(12, speed * 1.2) && Math.abs(aside) > CUT.from && Math.abs(aside) < CUT.to && drift > CUT.drift && (Math.abs(aside) - CRASH.near) / drift < CUT.seconds && this.changed > LANE.change) {
        found.cut = { track: c, side: Math.sign(aside), value: gap, urgent: 1 - ramp(0.5, 1.3, Math.max(gap, 0) / speed) };
      }

      // Быстро догоняют.
      const closing = v.forward - speed;
      const back = -c.forward - NOSE - c.length / 2;
      if (speed > BEHIND.speed && back > 1 && along > 0.8 && closing > BEHIND.closing && back / closing < BEHIND.seconds && Math.abs(c.right) < BEHIND.wide) {
        found.behind = { track: c, side: Math.abs(c.right) < 1.8 ? 0 : Math.sign(c.right), value: closing, urgent: Math.abs(c.right) < 1.8 ? 0.7 : 0.25 };
      }
    }
  }

  /** Горит красный, а мы едем. value: сколько до светофора, м. */
  private redLight(scene: SteadyScene, speed: number, found: Partial<Record<Danger, Finding>>): void {
    if (scene.readings.light[0] < RED.sure || speed < RED.speed) return;
    let best: Track | null = null;
    let left = RED.reach;
    for (const l of scene.things.lights) {
      const { ahead, aside } = this.locate(l.forward, l.right);
      if (l.alpha < 0.5 || l.lamps[0] < 0.5 || Math.abs(aside) > 9 || ahead - NOSE > left || ahead < NOSE) continue;
      left = ahead - NOSE;
      best = l;
    }
    if (best) found.red = { track: best, value: left, urgent: ramp(RED.calm, RED.hard, speed ** 2 / 2 / Math.max(left - 1, 0.5)) };
  }

  /** Наезжаем на линию, хотя перестраиваться не собирались. */
  private lane(scene: SteadyScene, speed: number, found: Partial<Record<Danger, Finding>>, dt: number): void {
    const { pose, groundPose, thought } = scene;
    if (scene.answers !== this.answers) {
      this.answers = scene.answers;
      this.lines = speed > LANE.speed - 2 ? findLaneLines(scene.ground) : [];
    }
    this.changed += dt;
    if (this.helm.weaving) this.changed = 0;
    if (this.helm.row !== this.row) {
      if (this.row !== null && this.helm.row !== null) this.changed = 0;
      this.row = this.helm.row;
    }
    // Линии найдены там, где машина была в момент ответа: переносим туда, где она сейчас.
    const now = this.lines.map((l) => carry(l, groundPose, pose));
    if (this.line) this.line = carry(this.line, this.lastPose, pose);
    Object.assign(this.lastPose, pose);
    const near = now.reduce<LaneLine | null>((a, b) => (a && Math.abs(a.offset) <= Math.abs(b.offset) ? a : b), null);
    const { alerts: { lane }, line } = this;
    if (line && lane.level > 0.02) {
      const same = now.reduce<LaneLine | null>((a, b) => (a && Math.abs(a.offset - line.offset) <= Math.abs(b.offset - line.offset) ? a : b), null);
      if (same && Math.abs(same.offset - line.offset) < 1) {
        const k = 1 - Math.exp(-dt / 0.15);
        this.line = { offset: lerp(line.offset, same.offset, k), slope: lerp(line.slope, same.slope, k), bend: lerp(line.bend, same.bend, k) };
      }
    } else this.line = near;
    const { guide } = thought!;
    // На перекрёстке и на съезде линии кончаются и пересекаются, там не до них.
    const calm = guide.road === 'city' ? Math.abs(guide.distance) > 20 : guide.turn === 0 || Math.abs(guide.distance) > 60;
    if (!near || !calm || speed < LANE.speed || this.changed < LANE.change || Math.abs(pose.steer) > 0.16) return;
    const gap = Math.abs(near.offset) - HALF;
    // Уже возвращаемся: линия уходит от нас, мигать незачем.
    const leaving = near.offset * -near.slope * speed;
    if (gap > (lane.level > 0.3 ? LANE.off : LANE.on) || (gap > -0.2 && leaving < -0.25)) return;
    found.lane = { side: Math.sign(near.offset), value: gap, urgent: ramp(0.1, -0.5, gap) * 0.5 };
  }

  /** Рядом кто-то едет, а мы двигаемся к нему или сеть хочет туда перестроиться. */
  private side(scene: SteadyScene, speed: number, found: Partial<Record<Danger, Finding>>): void {
    if (speed < LANE.speed) return;
    const wish = scene.readings.lane;
    const toLane = found.lane?.side ?? 0;
    for (const c of scene.things.cars) {
      const way = Math.sign(c.right);
      const aside = Math.abs(c.right);
      if (c.alpha < 0.5 || c.hits < SURE || Math.cos(c.angle) < 0.8 || c.forward < SIDE.behind || c.forward > SIDE.ahead || aside < SIDE.from || aside > SIDE.to) continue;
      const wanted = this.helm.net && wish !== null && ((way < 0 && wish > 0.75) || (way > 0 && wish < 0.25 && scene.readings.row > 0));
      const pressed = aside - HALF - c.width / 2 < 0.45;
      if (toLane === way || pressed) found.side = { track: c, side: way, value: aside - HALF - c.width / 2, urgent: 0.9 };
      else if (wanted && !found.side) found.side = { track: c, side: way, value: aside - HALF - c.width / 2, urgent: 0.15 };
    }
  }

  /** Датчики парковки. */
  private feel(scene: SteadyScene, speed: number, parking: boolean, dt: number): void {
    const { things, manoeuvre } = scene;
    this.still = Math.abs(speed) < 0.05 ? this.still + dt : 0;
    // Задом датчики работают на любой скорости.
    const slow = Math.abs(speed) < PARKING.speed || scene.camera.reversing;
    const now = slow || this.sonarLevel > 0.01 ? sonar([...things.cars, ...things.people].filter((t) => t.alpha > 0.4 && t.hits > 1)) : null;
    // В потоке вплотную тоже полезно видеть, сколько осталось.
    const tight = now !== null && [...now.slice(0, 3), ...now.slice(-3)].some((d) => d < PARKING.near) && speed > 0.1;
    const show = slow && (parking || tight) && manoeuvre.farewell === null && (this.still < PARKING.rest || manoeuvre.parking);
    this.sonarLevel += (+show - this.sonarLevel) * (1 - Math.exp(-dt / (show ? 0.2 : 0.35)));
    if (now) now.forEach((d, i) => (this.sonar[i] += (d - this.sonar[i]) * (1 - Math.exp(-dt / 0.12))));
  }

  /** Где это место на нашем пути. */
  private locate(forward: number, right: number): OnPath {
    const { path } = this;
    if (forward <= path[0].forward) return { ahead: forward, aside: right };
    let best: OnPath = { ahead: forward, aside: right };
    let least = Infinity;
    for (let i = 1; i < path.length; i++) {
      const [a, b] = [path[i - 1], path[i]];
      const [df, dr] = [b.forward - a.forward, b.right - a.right];
      const long = Math.hypot(df, dr);
      if (long < 1e-6) continue;
      const t = clamp(((forward - a.forward) * df + (right - a.right) * dr) / long ** 2, 0, 1);
      const [ef, er] = [forward - a.forward - df * t, right - a.right - dr * t];
      const off = Math.hypot(ef, er);
      if (off >= least) continue;
      least = off;
      best = { ahead: a.s + long * t, aside: Math.sign(er * df - ef * dr) * off };
    }
    return best;
  }

  /** Через сколько секунд мы и эта машина окажемся в одном месте; null, если разъедемся. */
  private meet(c: Track, v: { forward: number; right: number }, speed: number): number | null {
    const [cos, sin] = [Math.cos(c.angle), Math.sin(c.angle)];
    for (let t = 0.2; t <= CROSS.seconds; t += 0.2) {
      const me = at(this.path, speed * t);
      const [df, dr] = [c.forward + v.forward * t - me.forward, c.right + v.right * t - me.right];
      // Наша машина в координатах чужой: вокруг неё прямоугольник с запасом на наши размеры.
      const along = Math.abs(df * cos + dr * sin);
      const aside = Math.abs(dr * cos - df * sin);
      if (along < c.length / 2 + HALF + CROSS.room && aside < c.width / 2 + NOSE * 0.8 + CROSS.room) return t;
    }
    return null;
  }
}

/** Спокойное напоминание написано столько секунд, дальше остаётся только рисунок на дороге. */
const REMIND = 4;

/** Скорость предмета относительно земли, вперёд и вправо от нашей машины, м/с. */
export function velocity({ motion: { vx, vy } }: Track, { pose: { heading } }: SteadyScene): { forward: number; right: number } {
  const [cos, sin] = [Math.cos(heading), Math.sin(heading)];
  return { forward: vx * cos + vy * sin, right: vy * cos - vx * sin };
}

/** Путь, который показан на экране, от середины машины; дальше его конца едем прямо. */
function follow(points: readonly { forward: number; right: number }[]): { forward: number; right: number; s: number }[] {
  const out = [{ forward: 0, right: 0, s: 0 }];
  const add = (forward: number, right: number) => {
    const last = out[out.length - 1];
    out.push({ forward, right, s: last.s + Math.hypot(forward - last.forward, right - last.right) });
  };
  for (const p of points) add(p.forward, p.right);
  const [a, b] = [out[Math.max(out.length - 4, 0)], out[out.length - 1]];
  const long = Math.hypot(b.forward - a.forward, b.right - a.right);
  const [cos, sin] = long > 0.5 ? [(b.forward - a.forward) / long, (b.right - a.right) / long] : [1, 0];
  add(b.forward + cos * 120, b.right + sin * 120);
  return out;
}

function at(path: readonly { forward: number; right: number; s: number }[], s: number): { forward: number; right: number } {
  const i = Math.max(path.findIndex((p) => p.s >= s), 1);
  const [a, b] = [path[i - 1], path[i]];
  const t = clamp((s - a.s) / Math.max(b.s - a.s, 1e-6), 0, 1);
  return { forward: lerp(a.forward, b.forward, t), right: lerp(a.right, b.right, t) };
}

/** Та же линия относительно машины, которая переехала. */
function carry({ offset, slope, bend }: LaneLine, from: Pose, to: Pose): LaneLine {
  const [cos, sin] = [Math.cos(from.heading), Math.sin(from.heading)];
  const [dx, dy] = [to.x - from.x, to.y - from.y];
  const forward = dx * cos + dy * sin;
  return { offset: lineAt({ offset, slope, bend }, forward) - (dy * cos - dx * sin), slope: slope + 2 * bend * forward - Math.sin(to.heading - from.heading), bend };
}

/** Стоит ли предмет на дороге, как её видит сеть. */
function onRoad({ ground }: SteadyScene, { forward, right }: { forward: number; right: number }): boolean {
  const row = Math.floor((VIEW.ahead - forward) / VIEW.cell);
  const col = Math.floor((right + VIEW.side) / VIEW.cell);
  return row >= 0 && col >= 0 && row < VIEW.rows && col < VIEW.cols && ground[row * VIEW.cols + col] > 0.5;
}

/** 0 у from, 1 у to, между ними плавно; from может быть больше to. */
function ramp(from: number, to: number, v: number): number {
  const t = clamp((v - from) / (to - from), 0, 1);
  return t * t * (3 - 2 * t);
}
