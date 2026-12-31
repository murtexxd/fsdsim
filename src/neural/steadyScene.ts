import { clamp, lerp, wrapAngle } from '../core/math.ts';
import type { Pose } from '../core/vehicle.ts';
import { FAR, VIEW } from '../sensors/viewGrid.ts';
import { Assistants } from './assistants.ts';
import { EyeCamera, NO_MANOEUVRE, type Manoeuvre } from './eyeCamera.ts';
import { MotionFilter, type Trust } from './motionFilter.ts';
import type { Thought } from './neuralDriver.ts';
import type { SeenObject } from './objects.ts';
import { PathGuess, type PathPoint } from './pathGuess.ts';
import { readScene, type Blob, type SeenLight } from './perception.ts';
import type { SeenSlot } from './slotFinder.ts';

const CELLS = VIEW.rows * VIEW.cols;
const FAR_CELLS = FAR.rows * FAR.cols;
type Grid = typeof VIEW | typeof FAR;
/** Сколько первых слоёв ответа накапливается: дорога и разметка. */
const LAYERS = 2;
/** Доля нового ответа в накопленной дороге. Меньше: спокойнее, но новое появляется позже. */
const GROUND_GAIN = 0.35;
/** Сколько секунд ещё рисовать после последнего изменения, чтобы всё успело доехать до места. */
const SETTLE = 1;
/** Линию пути считаем не короче этого: конец обрезается плавно, м. */
const PATH_REACH = 18;
/** Позади смотрим только за теми, кто на нашей стороне дороги, м. */
const OUR_SIDE = 11;
const LIGHT_COLORS = ['red', 'yellow', 'green'] as const;

export type Kind = 'cars' | 'people' | 'slots' | 'lights';

interface Rules {
  /** Обычная ошибка места на этом расстоянии, м, и подвижность предмета. */
  trust(distance: number): Trust;
  /** Во сколько обычных ошибок может быть промах, чтобы это был ещё тот же предмет, и предел в метрах. */
  gate: number;
  reach: number;
  /** Сколько ответов подряд предмет может не находиться, прежде чем начнёт таять: новый и давно знакомый. */
  patience: [number, number];
  /** Как заметен предмет, пока его видели один раз: чаще всего это случайная вспышка. */
  first: number;
}

/** Скольких ответов хватает, чтобы считать предмет давно знакомым. */
const KNOWN = 8;
/** Обычная ошибка скорости, которую называет сама сеть, м/с. */
const SPEED_ERROR = { cars: 4, people: 0.8 };
/** Ответы подряд ошибаются в одну сторону, поэтому скорость новой машины берём у сети, а дальше верим в основном её перемещению. */
const REPEAT = 4;

const RULES: Record<Kind, Rules> = {
  cars: { trust: (d) => ({ along: 0.35 + (d / 35) ** 2, across: 0.25 + d / 150, agility: 3 }), gate: 3.6, reach: 6, patience: [2, 4], first: 0.15 },
  // Человека показываем сразу: пропустить его хуже, чем показать лишнего.
  people: { trust: (d) => ({ along: 0.3 + (d / 26) ** 2, across: 0.2 + d / 100, agility: 1 }), gate: 3.6, reach: 3, patience: [3, 5], first: 1 },
  slots: { trust: () => ({ along: 0.5, across: 0.4, agility: 0 }), gate: 3.6, reach: 1.6, patience: [4, 4], first: 0.3 },
  lights: { trust: () => ({ along: 0.8, across: 0.6, agility: 0 }), gate: 3.6, reach: 2.5, patience: [4, 4], first: 1 },
};

/** Предмет, за которым экран следит от ответа к ответу. Поля Blob: где он сейчас относительно машины. */
export interface Track extends Blob {
  /** Насколько он уже проявился, от 0 до 1. */
  alpha: number;
  parallel: boolean;
  /** Яркость красного, жёлтого и зелёного у светофора. */
  lamps: [number, number, number];
  /** Последний необработанный ответ сети про этот предмет. */
  seen: Blob;
  thought: Thought;
  /** Место и скорость в городе. */
  motion: MotionFilter;
  /** Недоигранная поправка: её мы показываем не рывком, а постепенно. */
  shiftX: number;
  shiftY: number;
  /** Направление в городе: показанное и то, к которому поворачиваем. */
  turn: number;
  wantedTurn: number;
  hits: number;
  missed: number;
}

/** Показания сети, у которых сглажены скачки. */
export interface Readings {
  targetSpeed: number;
  speed: number;
  light: [number, number, number];
  lane: number | null;
  row: number;
}

/**
 * Сеть отвечает 10 раз в секунду, и каждый ответ немного отличается от прошлого. Здесь ответы складываются в спокойную картину:
 * предметы и дорога закреплены в городе, между ответами едут вместе с машиной, а поправки доигрываются плавно.
 * Нужно только экрану. Сеть за рулём работает со своими ответами напрямую.
 */
export class SteadyScene {
  /** false: показывать каждый ответ как есть, со всеми скачками. */
  soft = true;
  readonly things: Record<Kind, Track[]> = { cars: [], people: [], slots: [], lights: [] };
  /** Накопленные дорога и разметка и поза, в которой стояла машина. */
  ground: Float32Array = new Float32Array(CELLS * LAYERS);
  readonly groundPose: Pose = { x: 0, y: 0, heading: 0, steer: 0 };
  /** То же по дальней сетке, в той же позе; null, если модель её не знает. */
  farGround: Float32Array | null = null;
  /** Откуда экран смотрит на дорогу. Идёт за дорогой, поворотами и тем, как далеко сеть видит машины. */
  readonly camera = new EyeCamera();
  /** Предупреждения об опасностях. */
  readonly assistants = new Assistants();
  /** Паркуемся ли мы: по этому камера опускается ближе. */
  manoeuvre: Manoeuvre = NO_MANOEUVRE;
  /** Растёт с каждым новым ответом. */
  answers = 0;
  /** Насколько новая дорога сменила прежнюю, от 0 до 1. */
  groundBlend = 1;
  /** Откуда мы смотрим на картину. */
  readonly pose: Pose = { x: 0, y: 0, heading: 0, steer: 0 };
  /** Машины и люди из последнего ответа: они закрывают от камер дорогу. */
  blockers: Blob[] = [];
  /** Сколько раз картина начиналась заново. */
  trips = 0;
  readonly path = new SteadyPath();
  readonly readings: Readings = { targetSpeed: 0, speed: 0, light: [0, 0, 0], lane: null, row: 0 };
  thought: Thought | null = null;
  /** Изменилось ли что-то с прошлого кадра. */
  changed = true;
  private readonly guess = new PathGuess();
  private time = 0;
  private sinceChange = 0;
  private sinceAnswer = 0;
  private gap = 0.1;
  /** Угол колёс, рад, без дрожи. */
  steer = 0;

  reset(): void {
    this.thought = null;
    for (const list of Object.values(this.things)) list.length = 0;
    this.path.clear();
    this.trips++;
    this.guess.reset();
    this.camera.reset();
    this.assistants.reset();
    this.groundBlend = 1;
    this.changed = true;
    this.sinceChange = 0;
  }

  /** pose и time: где машина нарисована в этом кадре и когда это, с. dt: настоящее время кадра, с. */
  update(thought: Thought | null, pose: Pose, time: number, dt: number): void {
    if (!thought?.view) {
      if (this.thought) this.reset();
      return;
    }
    const { soft } = this;
    const passed = time - this.time;
    // Начали заново или машину переставили: прошлая картина больше не подходит.
    if (this.thought && (passed < -0.05 || passed > 2 || Math.hypot(pose.x - this.pose.x, pose.y - this.pose.y) > 20)) this.reset();
    this.time = time;
    const fresh = thought !== this.thought;
    const at = soft ? pose : thought.pose;
    this.sinceChange += dt;
    if (fresh || Math.hypot(at.x - this.pose.x, at.y - this.pose.y) > 1e-4 || Math.abs(at.heading - this.pose.heading) > 1e-5) this.sinceChange = 0;
    Object.assign(this.pose, at);
    this.changed = this.sinceChange < SETTLE || this.camera.moving || this.assistants.busy;
    // На ускоренном времени всё должно успевать за машиной.
    const ease = soft ? Math.max(dt, passed) : Infinity;
    if (!this.changed) {
      this.moveCamera(thought, ease); // машина стоит, но камера может тронуться
      return;
    }
    this.sinceAnswer += dt;
    this.groundBlend = soft ? Math.min(this.groundBlend + dt / this.gap, 1) : 1;
    if (soft) for (const kind of Object.keys(RULES) as Kind[]) for (const t of this.things[kind]) advance(t, Math.max(passed, 0), RULES[kind].trust(0).agility);
    if (fresh) this.take(thought, thought.view);
    for (const kind of Object.keys(RULES) as Kind[]) this.settle(kind, ease);
    this.path.move(ease);
    this.settleReadings(thought, ease);
    this.assistants.update(this, dt);
    this.moveCamera(thought, ease);
  }

  private moveCamera({ guide, steer }: Thought, dt: number): void {
    let farthest = 0;
    let rear = 0;
    for (const c of this.farGround ? this.things.cars : []) {
      if (c.missed > 2 || c.hits < 3) continue;
      farthest = Math.max(farthest, c.forward);
      if (Math.abs(c.right) < OUR_SIDE) rear = Math.max(rear, -c.forward);
    }
    const { points } = this.path;
    const drift = (points.find((p) => p.forward > 30) ?? points.at(-1))?.right ?? 0;
    this.steer += (steer - this.steer) * toward(dt, 0.25);
    this.camera.move({ ...guide, speed: this.readings.speed, steer: this.steer, farthest, rear, drift, limit: this.farGround ? FAR.ahead : VIEW.ahead - 6, manoeuvre: this.manoeuvre, focus: this.assistants.focus }, dt);
  }

  /** Новый ответ сети. */
  private take(thought: Thought, view: Float32Array): void {
    const first = !this.thought;
    this.gap = clamp(this.sinceAnswer, 0.05, 0.25);
    this.sinceAnswer = 0;
    this.answers++;
    const blend = this.soft && !first;
    const { farView } = thought;
    this.farGround = !farView ? null : blend && this.farGround ? accumulate(this.farGround, this.groundPose, farView, thought.pose, FAR) : farView.slice(0, FAR_CELLS * LAYERS);
    this.ground = blend ? accumulate(this.ground, this.groundPose, view, thought.pose, VIEW) : view.slice(0, CELLS * LAYERS);
    Object.assign(this.groundPose, thought.pose);
    this.groundBlend = this.soft && !first ? 0 : 1;

    const scene = readScene(view, thought.objects, thought.farObjects);
    this.blockers = [...scene.cars, ...scene.people];
    for (const kind of Object.keys(RULES) as Kind[]) {
      if (!this.soft) this.things[kind].length = 0;
      this.match(kind, scene[kind], thought);
    }
    const reach = thought.targetSpeed * 2;
    this.path.aim(reach < 1 ? [] : this.guess.find(view, thought.steer, thought.speed, Math.max(reach, PATH_REACH), thought.farView), reach < 1 ? 0 : reach + 2.2);
    this.thought = thought;
  }

  /** Находит, какой предмет из ответа какому прежнему соответствует: сначала самые похожие пары. */
  private match(kind: Kind, seen: readonly Blob[], thought: Thought): void {
    const { pose, at } = thought;
    const { trust, gate, reach } = RULES[kind];
    const list = this.things[kind];
    const lag = Math.max(this.time - at, 0);
    const spots = seen.map((b) => ({
      ...toWorld(b, pose),
      bearing: Math.atan2(b.right, b.forward) + pose.heading,
      trust: trust(Math.hypot(b.forward, b.right)),
      speed: speedOf(b, pose),
    }));
    /** Где предмет должен быть сейчас, если тогда он был здесь. */
    const now = (t: Track, i: number) => {
      const k = drift(t) * lag;
      return { x: spots[i].x + t.motion.vx * k, y: spots[i].y + t.motion.vy * k };
    };
    const pairs: { t: Track; i: number; odds: number }[] = [];
    for (const t of list) {
      spots.forEach((spot, i) => {
        const p = now(t, i);
        if (Math.hypot(p.x - t.motion.x, p.y - t.motion.y) > reach) return;
        const odds = t.motion.surprise(p.x, p.y, spot.bearing, spot.trust);
        if (odds < gate) pairs.push({ t, i, odds });
      });
    }
    pairs.sort((a, b) => a.odds - b.odds);
    const matched = new Set<Track>();
    const used = new Set<number>();
    for (const { t, i } of pairs) {
      if (matched.has(t) || used.has(i)) continue;
      matched.add(t);
      used.add(i);
      const { bearing, trust: sure, speed } = spots[i];
      const { motion } = t;
      const { x, y } = motion;
      const p = now(t, i);
      motion.measure(p.x, p.y, bearing, sure);
      if (speed && (kind === 'cars' || kind === 'people')) motion.measureSpeed(speed.x, speed.y, SPEED_ERROR[kind] * REPEAT);
      if (sure.agility === 0) motion.vx = motion.vy = 0;
      t.shiftX -= motion.x - x;
      t.shiftY -= motion.y - y;
      const b = seen[i];
      const turned = b.angle + pose.heading - t.wantedTurn;
      // Пятно не знает, где у машины перёд, а у почти квадратного и направление случайное, поэтому его слушаем слабее.
      if (speed) t.wantedTurn += wrapAngle(turned) * 0.3;
      else t.wantedTurn += halfTurn(turned) * 0.5 * clamp((b.length / b.width - 1.1) / 0.7, 0, 1);
      t.seen = b;
      t.thought = thought;
      t.hits++;
      t.missed = 0;
    }
    for (const t of list) if (!matched.has(t)) t.missed++;
    seen.forEach((b, i) => {
      if (used.has(i)) return;
      const { x, y, trust: sure, speed } = spots[i];
      const turn = b.angle + pose.heading;
      const motion = new MotionFilter(x, y, sure, sure.agility === 0 ? 0 : kind === 'cars' ? 12 : 1.5);
      if (speed && (kind === 'cars' || kind === 'people')) motion.measureSpeed(speed.x, speed.y, SPEED_ERROR[kind]);
      list.push({
        ...b, motion, seen: b, thought, turn, wantedTurn: turn, shiftX: 0, shiftY: 0,
        alpha: 0, hits: 1, missed: 0, parallel: (b as SeenSlot).parallel ?? false, lamps: [...lampsOf(b)],
      });
    });
  }

  private settle(kind: Kind, dt: number): void {
    const { patience: [fresh, known], first } = RULES[kind];
    const { pose, soft } = this;
    const list = this.things[kind];
    const cos = Math.cos(pose.heading);
    const sin = Math.sin(pose.heading);
    const quick = toward(dt, 0.12);
    const calm = toward(dt, 0.25);
    const slow = toward(dt, 0.18);
    for (const t of list) {
      t.shiftX *= 1 - calm;
      t.shiftY *= 1 - calm;
      t.turn += wrapAngle(t.wantedTurn - t.turn) * slow;
      t.length += (t.seen.length - t.length) * slow;
      t.width += (t.seen.width - t.width) * slow;
      const dx = t.motion.x + t.shiftX - pose.x;
      const dy = t.motion.y + t.shiftY - pose.y;
      t.forward = dx * cos + dy * sin;
      t.right = dy * cos - dx * sin;
      t.angle = t.turn - pose.heading;
      if (kind === 'lights') lampsOf(t.seen).forEach((v, k) => (t.lamps[k] += (v - t.lamps[k]) * quick));
      if (kind === 'slots') t.parallel = (t.seen as SeenSlot).parallel;
      const { ahead, rows, cell, side } = kind === 'cars' && this.farGround ? FAR : VIEW;
      const inView = t.forward < ahead && t.forward > ahead - rows * cell && Math.abs(t.right) < side;
      const patience = t.hits < KNOWN ? fresh : known;
      const visible = t.missed < patience && inView ? (t.hits > 1 || !soft ? 1 : first) : 0;
      t.alpha += (visible - t.alpha) * (visible > t.alpha ? quick : slow);
    }
    this.things[kind] = list.filter((t) => t.alpha > 0.02 || t.missed < (t.hits < KNOWN ? fresh : known));
  }

  private settleReadings({ targetSpeed, speed, light, lane, row }: Thought, dt: number): void {
    const { readings: r } = this;
    const k = toward(dt, 0.2);
    r.targetSpeed += (targetSpeed - r.targetSpeed) * k;
    r.speed += (speed - r.speed) * k;
    for (let i = 0; i < 3; i++) r.light[i] += (clamp(light?.[i + 1] ?? 0, 0, 1) - r.light[i]) * k;
    r.lane = lane === null ? null : r.lane === null ? lane : r.lane + (lane - r.lane) * k;
    r.row = row;
  }
}

/** Линия на дороге, которая перетекает из одного положения в другое. */
export class SteadyPath {
  points: PathPoint[] = [];
  private wanted: readonly PathPoint[] = [];
  private reach = 0;
  private wantedReach = 0;

  clear(): void {
    this.points = [];
    this.wanted = [];
    this.reach = this.wantedReach = 0;
  }

  /** reach: докуда рисовать, м вдоль линии. */
  aim(points: readonly PathPoint[], reach: number): void {
    if (points.length) this.wanted = points;
    this.wantedReach = reach;
    if (!this.points.length) this.points = points.map((p) => ({ ...p }));
  }

  move(dt: number): void {
    const k = toward(dt, 0.18);
    this.reach += (this.wantedReach - this.reach) * k;
    this.wanted.forEach((w, i) => {
      const p = this.points[i];
      if (!p) return this.points.push({ ...w });
      p.forward += (w.forward - p.forward) * k;
      p.right += (w.right - p.right) * k;
      p.heading += wrapAngle(w.heading - p.heading) * k;
    });
    this.points.length = Math.min(this.points.length, this.wanted.length);
  }

  /** Точки до текущей длины; последняя стоит ровно на конце, чтобы длина менялась не ступеньками. */
  get visible(): PathPoint[] {
    const out: PathPoint[] = [];
    let s = 2.1;
    for (const [i, p] of this.points.entries()) {
      const last = this.points[i - 1];
      const step = last ? Math.hypot(p.forward - last.forward, p.right - last.right) : 0;
      if (last && s + step > this.reach) {
        const t = clamp((this.reach - s) / Math.max(step, 1e-6), 0, 1);
        if (t > 0) out.push({ forward: lerp(last.forward, p.forward, t), right: lerp(last.right, p.right, t), heading: lerp(last.heading, p.heading, t) });
        break;
      }
      s += step;
      out.push(p);
    }
    return out;
  }
}

/** Какую долю пути до цели пройти за dt, чтобы время доводки не зависело от частоты кадров. */
export function toward(dt: number, seconds: number): number {
  return 1 - Math.exp(-dt / seconds);
}

function advance(t: Track, dt: number, agility: number): void {
  const { motion } = t;
  const { x, y } = motion;
  motion.advance(dt, agility);
  const k = drift(t);
  motion.x = lerp(x, motion.x, k);
  motion.y = lerp(y, motion.y, k);
}

/** Медленное движение неотличимо от дрожания ответа, поэтому стоящие машины не двигаем. */
function drift({ motion: { vx, vy } }: Track): number {
  const t = clamp((Math.hypot(vx, vy) - 0.3) / 0.9, 0, 1);
  return t * t * (3 - 2 * t);
}

/** Скорость предмета в городе, если сеть её назвала. */
function speedOf(b: Blob, { heading }: Pose): { x: number; y: number } | null {
  const { speedForward, speedRight } = b as Partial<SeenObject>;
  if (speedForward === undefined || speedRight === undefined) return null;
  const cos = Math.cos(heading);
  const sin = Math.sin(heading);
  return { x: speedForward * cos - speedRight * sin, y: speedForward * sin + speedRight * cos };
}

/** У пятна нет переда и зада, поэтому поворот считается по кратчайшей стороне в пределах четверти оборота. */
function halfTurn(a: number): number {
  return wrapAngle(a * 2) / 2;
}

function lampsOf(b: Blob): [number, number, number] {
  const { color } = b as SeenLight;
  return LIGHT_COLORS.map((c) => +(c === color)) as [number, number, number];
}

function toWorld({ forward, right }: Blob, { x, y, heading }: Pose): { x: number; y: number } {
  const cos = Math.cos(heading);
  const sin = Math.sin(heading);
  return { x: x + forward * cos - right * sin, y: y + forward * sin + right * cos };
}

/** Переносит накопленную дорогу в новую позу машины и подмешивает новый ответ. */
function accumulate(old: Float32Array, from: Pose, view: Float32Array, to: Pose, grid: Grid): Float32Array {
  const { rows, cols, cell, ahead, side } = grid;
  const cells = rows * cols;
  const out = new Float32Array(cells * LAYERS);
  const cos = Math.cos(to.heading - from.heading);
  const sin = Math.sin(to.heading - from.heading);
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const baseF = dx * Math.cos(from.heading) + dy * Math.sin(from.heading);
  const baseR = dy * Math.cos(from.heading) - dx * Math.sin(from.heading);
  for (let r = 0, i = 0; r < rows; r++) {
    const f = ahead - (r + 0.5) * cell;
    for (let c = 0; c < cols; c++, i++) {
      const q = (c + 0.5) * cell - side;
      const v = (ahead - (baseF + f * cos - q * sin)) / cell - 0.5;
      const u = (baseR + f * sin + q * cos + side) / cell - 0.5;
      const row = Math.floor(v);
      const col = Math.floor(u);
      if (row < 0 || col < 0 || row >= rows - 1 || col >= cols - 1) {
        for (let k = 0; k < LAYERS; k++) out[k * cells + i] = view[k * cells + i];
        continue;
      }
      const fv = v - row;
      const fu = u - col;
      for (let k = 0; k < LAYERS; k++) {
        const o = k * cells + row * cols + col;
        const before = lerp(lerp(old[o], old[o + 1], fu), lerp(old[o + cols], old[o + cols + 1], fu), fv);
        out[k * cells + i] = lerp(before, view[k * cells + i], GROUND_GAIN);
      }
    }
  }
  return out;
}
