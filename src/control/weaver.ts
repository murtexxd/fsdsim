import { clamp, wrapAngle } from '../core/math.ts';
import type { RoadUser, Surroundings } from '../traffic/types.ts';
import { HIGHWAY, type Highway } from '../world/highway.ts';
import { ROAD } from '../world/roadNetwork.ts';

/** Машина в координатах потока: x вдоль дороги от нашей, y вбок от правой полосы, + вправо. */
export interface FlowCar {
  x: number;
  y: number;
  speed: number;
  /** Скорость вбок, м/с. */
  drift: number;
  /** Ускорение, м/с². */
  accel?: number;
  id?: number;
}

export interface FlowTask {
  me: FlowCar;
  others: readonly FlowCar[];
  wanted: number;
  /** Едем ли сейчас к левой полосе. */
  left: boolean;
  /** Перестроение, которое уже идёт. */
  move?: Move | null;
  /** Сколько метров ещё можно ехать по левой полосе: дальше съезд. */
  room: number;
  /** Скорость перестроения вбок, м/с: на дуге меньше. */
  rate: number;
  /** Запас до передней и задней машины, м. */
  gap: number;
  /** Ближайшая дуга: перед ней тормозят все. */
  arc?: Arc | null;
}

export interface Arc {
  /** Где начинается и кончается, м от нас. */
  from: number;
  to: number;
  curvature: number;
}

/** Настройки шашек, их меняет игрок. */
export interface WeaveSettings {
  /** До какой скорости разгоняться, м/с. */
  speed: number;
  /** Запас до передней и задней машины при нырке, м. */
  gap: number;
  /** Скорость перестроения вбок, м/с. */
  rate: number;
}

export const WEAVE_DEFAULTS: WeaveSettings = { speed: 33, gap: 0.8, rate: 4 };

/** go: ныряет прямо сейчас; wait: ждёт просвета; tight: хочет обойти, но сбоку кто-то едет; cruise: и так хорошо. */
export type WeaveState = 'go' | 'wait' | 'tight' | 'cruise';

/** Начатое перестроение: плавная кривая от того места и движения вбок, где машина была в начале. */
export interface Move {
  toLeft: boolean;
  /** Положение, скорость и ускорение вбок в начале. */
  y: number;
  drift: number;
  push: number;
  /** Сколько длится и сколько уже прошло, с. */
  time: number;
  passed: number;
}

export interface Weave {
  state: WeaveState;
  /** Полоса, к которой рулить сейчас. */
  left: boolean;
  /** Перестроение, которое идёт сейчас. */
  move: Move | null;
  /** С каким ускорением ехать, м/с². */
  accel: number;
  /** Пролезает ли машина по выбранному пути. */
  safe: boolean;
  /** Сколько перестроений в найденной цепочке. */
  chain: number;
  /** Путь относительно потока, поэтому на экране он проходит между машинами. */
  path: { x: number; y: number }[];
}

const STEP = 0.2;
const STEPS = 45;
const LEFT = -ROAD.laneWidth;
const LENGTH = 4.4;
const WIDTH = 1.9;
/** Запас вбок, м. */
const SIDE_MARGIN = 0.3;
const SPEED_UP = 1.8;
/** Обычное торможение и крайнее, м/с². */
const EASE_OFF = 1.8;
export const WEAVE_BRAKE = 6;
/** Боковое ускорение в дуге: у нас и у машин потока, м/с². */
const OUR_ARC = 5.4;
const CALM_ARC = 4;
/** Перестроение занимает столько секунд при скорости вбок 1 м/с. Чем длиннее, тем плавнее, поэтому короткие стоят дороже. */
const MOVES = [
  { time: 11.2, cost: 0 },
  { time: 9, cost: 0.8 },
  { time: 7.2, cost: 2.5 },
];
/** В дуге часть сцепления занята поворотом, поэтому быстрее не перестраивается, с. */
const ARC_MOVE = 2.8;
/** Быстрее не удержат шины, с. */
const FASTEST = 1.9;
/** Цена перестроения в метрах: ради мелочи не дёргается. */
const CHANGE_COST = 1.5;
/** Цена секунды за медленной машиной: из-за неё летит в просвет сразу, как увидел. */
const BEHIND_COST = 2;
/** Цена торможения за каждые (м/с²)² в секунду. */
const BRAKE_COST = 0.8;

/** Где будет каждая машина на каждом шаге. */
interface Flow {
  x: Float64Array;
  y: Float64Array;
  v: Float64Array;
}

/** Положение, скорость и ускорение вбок через t секунд от начала перестроения. */
export function moveAt(move: Move, t: number): { y: number; drift: number; push: number } {
  const { y, drift, push, time: T } = move;
  const goal = move.toLeft ? LEFT : 0;
  if (t >= T) return { y: goal, drift: 0, push: 0 };
  // Многочлен пятой степени: в конце машина ровно в полосе и вбок не движется.
  const d = goal - y - drift * T - (push * T * T) / 2;
  const v = -drift - push * T;
  const a = -push;
  const c3 = (10 * d - 4 * v * T + (a * T * T) / 2) / T ** 3;
  const c4 = (-15 * d + 7 * v * T - a * T * T) / T ** 4;
  const c5 = (6 * d - 3 * v * T + (a * T * T) / 2) / T ** 5;
  return {
    y: y + drift * t + (push * t * t) / 2 + c3 * t ** 3 + c4 * t ** 4 + c5 * t ** 5,
    drift: drift + push * t + 3 * c3 * t * t + 4 * c4 * t ** 3 + 5 * c5 * t ** 4,
    push: push + 6 * c3 * t + 12 * c4 * t * t + 20 * c5 * t ** 3,
  };
}

/** Доля пути вбок в плавном перестроении из полосы в полосу. */
const smooth = (t: number) => t * t * t * (10 - 15 * t + 6 * t * t);

interface Option {
  score: number;
  x: Float64Array;
  y: Float64Array;
  accel: number;
  move: Move | null;
  /** Шаг, на котором начнётся следующее перестроение, и сколько их всего. */
  first: number;
  chain: number;
}

/**
 * Ищет цепочку шашек. Перебирает, как менять скорость, и для каждого варианта находит с конца к началу
 * лучшую последовательность перестроений: где машина будет через 9 секунд, сколько придётся тормозить
 * и насколько резко рулить.
 */
export function planWeave({ me, others, wanted, left, move: current = null, room, rate, gap: margin, arc = null }: FlowTask): Weave {
  const flow = predict(others, arc);
  const row = STEPS + 1;
  const lanes = [0, LEFT];
  const times = MOVES.map((m) => ({ steps: Math.round(Math.max(m.time / rate, FASTEST) / STEP), cost: m.cost }));

  /** Помещается ли машина в точке (x, y) на шаге i. */
  const fits = (x: number, y: number, i: number) => {
    // Чем дальше заглядывает, тем меньше уверен, где будут остальные. А начатое из-за мелочи не бросает.
    const need = LENGTH + margin * Math.min(0.4 + i * 0.1, 1) + Math.min(i * STEP * 0.12, 0.6);
    // В дуге машину сносит, там нужно больше места сбоку.
    const side = WIDTH + SIDE_MARGIN + (arc && x > arc.from - 10 && x < arc.to ? 0.1 : 0);
    for (let k = 0; k < others.length; k++) {
      if (Math.abs(flow.x[k * row + i] - x) < need && Math.abs(flow.y[k * row + i] - y) < side) return false;
    }
    return x <= room || y > LEFT / 2;
  };

  // Начатое продолжает, а если там стало занято, плавно возвращается.
  const starts: (Move | null)[] = [current];
  if (current) {
    const now = moveAt(current, current.passed);
    for (const time of [Math.max(9 / rate, 2.2), 3, 3.8]) starts.push({ ...now, toLeft: !current.toLeft, time, passed: 0 });
  } else if (Math.abs(me.y - lanes[+left]) > 1) {
    starts[0] = { toLeft: left, y: me.y, drift: me.drift, push: 0, time: 2.4, passed: 0 };
  }

  // Развернуться посреди перестроения резко. Чем сильнее бросает вбок, тем дороже.
  const jolt = starts.map((start, n) => {
    if (!start || n === 0) return 0;
    let peak = 0;
    for (let t = 0; t < start.time; t += STEP) peak = Math.max(peak, Math.abs(moveAt(start, t).push));
    return peak;
  });

  let best: Option | null = null;
  for (const { x, v, accel, cost } of profiles(me, others, flow, wanted, arc)) {
    const inArc = (i: number) => arc !== null && x[i] > arc.from - 5 && x[i] < arc.to;
    // rest[lane][i]: можно ли ехать по полосе на шаге i и чего это стоит.
    const rest = lanes.map((y, lane) => {
      const out = new Float64Array(row);
      for (let i = 0; i < row; i++) {
        if (!fits(x[i], y, i)) {
          out[i] = Infinity;
          continue;
        }
        let near = Infinity;
        for (let k = 0; k < others.length; k++) {
          const gap = flow.x[k * row + i] - x[i];
          if (gap > 0 && gap < near && Math.abs(flow.y[k * row + i] - y) < 2 && flow.v[k * row + i] < wanted - 2) near = gap;
        }
        out[i] = near < 70 ? BEHIND_COST * STEP * (1 - near / 70) : 0;
        if (lane === 1) out[i] += 0.02 * STEP;
      }
      return out;
    });
    const total = [new Float64Array(row), new Float64Array(row)];
    const choice = [new Int16Array(row), new Int16Array(row)];
    for (let i = STEPS - 1; i >= 0; i--) {
      for (const lane of [0, 1]) {
        const other = 1 - lane;
        let value = rest[lane][i + 1] + total[lane][i + 1];
        let pick = 0;
        for (let n = 0; n < times.length; n++) {
          const { steps, cost: price } = times[n];
          const end = Math.min(i + steps, STEPS);
          // При торможении зад разгружается, и на резком перестроении его сносит.
          const braking = v[i] - v[end] > 1.2 * (end - i) * STEP;
          if (steps * STEP < ARC_MOVE && (braking || inArc(i) || inArc(end))) continue;
          let sum = CHANGE_COST + price + total[other][end];
          for (let m = i + 1; m <= end && sum < value; m++) {
            const y = lanes[lane] + (lanes[other] - lanes[lane]) * smooth((m - i) / steps);
            if (!fits(x[m], y, m)) sum = Infinity;
            else sum += Number.isFinite(rest[other][m]) ? rest[other][m] : BEHIND_COST * STEP;
          }
          if (sum < value) {
            value = sum;
            pick = n + 1;
          }
        }
        total[lane][i] = value;
        choice[lane][i] = pick;
      }
    }

    const progress = x[STEPS] + v[STEPS] * 1.5 - cost;
    const slowing = v[0] - v[10] > 2 || inArc(0) || inArc(10);
    for (const [n, start] of starts.entries()) {
      let lane = +(start ? start.toLeft : left);
      let i = 0;
      let spent = n === 0 ? 0 : 12 + 2 * Math.max(jolt[n] + (slowing ? 2 : 0) - 4, 0) ** 2;
      if (start) {
        const end = Math.min(Math.max(Math.ceil((start.time - start.passed) / STEP), 0), STEPS);
        // Машина едет не точно по кривой, и отставание уходит не сразу.
        const off = me.y - moveAt(start, start.passed).y;
        for (; i < end; i++) {
          const at = moveAt(start, start.passed + i * STEP).y;
          // Плавная кривая не должна заносить за край дороги или за разделитель.
          if (at > 0.6 || at < LEFT - 0.6 || !fits(x[i], at + off * Math.exp(-i * STEP), i)) break;
        }
        if (i < end) continue;
      }
      spent += total[lane][i];
      if (!Number.isFinite(spent) || (best && progress - spent <= best.score)) continue;
      // Восстанавливает цепочку, которую выбрал.
      const y = new Float64Array(row);
      for (let m = 0; m <= i; m++) y[m] = start ? moveAt(start, start.passed + m * STEP).y : me.y;
      let first = -1;
      let chain = start ? 1 : 0;
      let move = start;
      while (i < STEPS) {
        const pick = choice[lane][i];
        if (!pick) {
          y[++i] = lanes[lane];
          continue;
        }
        const { steps } = times[pick - 1];
        if (first < 0) {
          first = i;
          if (i === 0) move = { toLeft: lane === 0, y: me.y, drift: me.drift, push: 0, time: steps * STEP, passed: 0 };
        }
        chain++;
        const from = i;
        while (i < Math.min(from + steps, STEPS)) y[++i] = lanes[lane] + (lanes[1 - lane] - lanes[lane]) * smooth((i - from) / steps);
        lane = 1 - lane;
      }
      best = { score: progress - spent, x, y, accel, move, first, chain };
    }
  }

  if (!best) {
    // Ни один вариант не проходит: держится полосы и осторожно тормозит за машиной впереди.
    const x = Float64Array.from({ length: row }, (_, i) => i * STEP * me.speed);
    const y = new Float64Array(row).fill(me.y);
    // Если в новой полосе кто-то рядом, возвращается в прежнюю.
    const taken = others.some((o) => Math.abs(o.x) < LENGTH + 1.5 && Math.abs(o.y - lanes[+left]) < 2);
    const back = Boolean(current && taken);
    // Тормозит столько, сколько нужно, чтобы не догнать того, кто впереди в любой из двух нужных полос.
    let brake = 0;
    for (const o of others) {
      const gap = o.x - LENGTH - 1.5;
      if (o.x < 0 || o.x > 60 || (Math.abs(o.y - me.y) > 2.2 && Math.abs(o.y - lanes[+(back ? !left : left)]) > 2)) continue;
      const closing = Math.max(me.speed - o.speed, 0);
      brake = Math.max(brake, closing ** 2 / (2 * Math.max(gap, 0.5)) + (gap < me.speed ? Math.max(-(o.accel ?? 0), 0) : 0));
    }
    return { state: 'tight', left: back ? !left : left, move: back ? starts[1] : current, accel: -Math.min(brake, WEAVE_BRAKE), safe: false, chain: 0, path: relative({ x, y }, me, others, flow) };
  }
  let state: WeaveState = best.move ? 'go' : best.first >= 0 ? 'wait' : 'cruise';
  if (state === 'cruise') {
    const blocked = others.some((o) => o.x > 0 && o.x < 45 && Math.abs(o.y - me.y) < 2 && o.speed < wanted - 3);
    const beside = others.some((o) => Math.abs(o.x) < LENGTH + margin + 1 && Math.abs(o.y - me.y) > 2);
    if (blocked && beside) state = 'tight';
  }
  return { state, left: best.move ? best.move.toLeft : left, move: best.move, accel: best.accel, safe: true, chain: best.chain, path: relative(best, me, others, flow) };
}

interface Profile {
  x: Float64Array;
  v: Float64Array;
  accel: number;
  cost: number;
}

/** Варианты, как менять скорость: разогнаться, держать, чуть сбросить и снова разогнаться, а в крайнем случае тормозить. */
function* profiles(me: FlowCar, others: readonly FlowCar[], flow: Flow, wanted: number, arc: Arc | null): Generator<Profile> {
  const make = (goal: number, brake: number, resume: number): Profile => {
    const x = new Float64Array(STEPS + 1);
    const v = new Float64Array(STEPS + 1);
    v[0] = me.speed;
    let cost = 0;
    for (let i = 0; i < STEPS; i++) {
      const aim = i * STEP < resume ? goal : wanted;
      const road = arcLimit(arc, x[i], OUR_ARC, 2.8);
      // Перед дугой тормозят все, но кто не разгонялся зря, тормозит меньше.
      const next = Math.min(v[i] + clamp(aim - v[i], -brake * STEP, SPEED_UP * STEP), Math.max(road, v[i] - 4.5 * STEP));
      const slow = Math.max(v[i] - next, 0) / STEP;
      cost += (aim < v[i] ? 1 : 0.4) * BRAKE_COST * (slow + slow * slow) * STEP;
      v[i + 1] = Math.max(next, 0);
      x[i + 1] = x[i] + ((v[i] + v[i + 1]) / 2) * STEP;
    }
    return { x, v, cost, accel: (v[2] - v[0]) / (2 * STEP) };
  };
  yield make(wanted, EASE_OFF, Infinity);
  const goals = [me.speed, me.speed - 1.5, me.speed - 3, me.speed - 5];
  const lead = others.filter((o) => o.x > 0 && o.x < 60).sort((a, b) => a.x - b.x);
  for (const o of lead.slice(0, 2)) goals.push(o.speed - 0.3);
  for (const goal of goals) {
    if (goal > wanted || goal < 0) continue;
    for (const resume of [1, 2, 3.5, Infinity]) yield make(goal, EASE_OFF, resume);
    // Издалека хватает сбросить газ.
    if (goal < me.speed) for (const resume of [2, 3.5, Infinity]) yield make(goal, 0.8, resume);
  }
  for (const o of lead.slice(0, 2)) {
    // Передний может и сам тормозить: сбрасывает до скорости, которая у него будет.
    const slowest = flow.v[others.indexOf(o) * (STEPS + 1) + 15];
    if (slowest < me.speed) for (const brake of [3, 4.5, WEAVE_BRAKE]) yield make(Math.max(slowest - 1, 0), brake, Infinity);
  }
}

/** С какой скоростью в точке x ещё можно успеть затормозить к дуге. */
function arcLimit(arc: Arc | null, x: number, grip: number, brake: number): number {
  if (!arc || x > arc.to) return Infinity;
  return Math.sqrt(grip / arc.curvature + 2 * brake * Math.max(arc.from - x - 2, 0));
}

/** Куда поедут остальные: держат скорость, не въезжают в переднюю машину и заканчивают начатое перестроение. */
function predict(others: readonly FlowCar[], arc: Arc | null): Flow {
  const row = STEPS + 1;
  const x = new Float64Array(others.length * row);
  const y = new Float64Array(others.length * row);
  const v = new Float64Array(others.length * row);
  others.forEach((o, k) => {
    x[k * row] = o.x;
    y[k * row] = o.y;
    v[k * row] = o.speed;
  });
  for (let i = 0; i < STEPS; i++) {
    for (let k = 0; k < others.length; k++) {
      const at = k * row + i;
      const { drift } = others[k];
      const goal = Math.abs(drift) > 0.5 ? (drift < 0 ? LEFT : 0) : others[k].y;
      let limit = Math.min(others[k].speed, arcLimit(arc, x[at], CALM_ARC, 2.5));
      for (let n = 0; n < others.length; n++) {
        const gap = x[n * row + i] - x[at] - LENGTH;
        if (n !== k && gap > -LENGTH / 2 && gap < 8 && Math.abs(y[n * row + i] - y[at]) < 2) limit = Math.min(limit, v[n * row + i]);
      }
      // Кто уже тормозит, будет тормозить и дальше.
      const slowing = i * STEP < 3 ? Math.min(others[k].accel ?? 0, 0) : 0;
      v[at + 1] = Math.max(v[at] + Math.min(clamp(limit - v[at], -5 * STEP, 0), slowing * STEP), 0);
      x[at + 1] = x[at] + v[at + 1] * STEP;
      y[at + 1] = y[at] + clamp(goal - y[at], -2 * STEP, 2 * STEP);
    }
  }
  return { x, y, v };
}

/**
 * Путь между машинами, какими они видны сейчас. Через три секунды все уедут вперёд, поэтому каждая точка
 * привязывается к тем, кто в этот миг будет впереди и сзади в той же полосе: обгоняет он их и на экране.
 */
function relative({ x, y }: { x: Float64Array; y: Float64Array }, me: FlowCar, others: readonly FlowCar[], flow: Flow): Weave['path'] {
  const near = others.filter((o) => Math.abs(o.x) < 50);
  const pace = near.length ? near.reduce((sum, o) => sum + o.speed, 0) / near.length : me.speed / 2;
  const places = new Float64Array(STEPS + 1);
  const caps = new Float64Array(STEPS + 1).fill(Infinity);
  for (let i = 1; i <= STEPS; i++) {
    let lead = -1;
    let rear = -1;
    let ahead = 60;
    let behind = 60;
    for (let k = 0; k < others.length; k++) {
      const n = k * (STEPS + 1) + i;
      if (Math.abs(flow.y[n] - y[i]) > WIDTH) continue;
      const gap = flow.x[n] - x[i];
      if (gap > 0 && gap < ahead) [lead, ahead] = [k, gap];
      if (gap <= 0 && -gap < behind) [rear, behind] = [k, -gap];
    }
    // На сколько уехали соседи: чем ближе машина, тем больше она значит.
    const moved = (k: number) => (k < 0 ? pace * i * STEP : flow.x[k * (STEPS + 1) + i] - others[k].x);
    const shift = (moved(lead) * behind + moved(rear) * ahead) / Math.max(ahead + behind, 1);
    places[i] = x[i] - shift;
    if (lead >= 0) caps[i] = Math.max(others[lead].x - LENGTH / 2 - 1, 0);
  }
  // Кто нырнёт за машину, начинает поворот раньше неё, а не уже рядом с ней.
  for (let i = STEPS - 1; i > 0; i--) caps[i] = Math.min(caps[i], caps[i + 1]);
  const out = [{ x: 0, y: y[0] }];
  let at = 0;
  for (let i = 1; i <= STEPS; i++) {
    at = Math.max(Math.min(Math.max(places[i], at + 1.5 * STEP), caps[i]), at);
    // Дальше поток успеет перестроиться так, что на нынешней картинке путь прошёл бы сквозь машину.
    if (others.some((o) => Math.abs(o.x - at) < LENGTH / 2 && Math.abs(o.y - y[i]) < WIDTH * 0.7)) break;
    out.push({ x: at, y: y[i] });
  }
  return out;
}

/** Переводит машины вокруг в координаты потока. scale: на дуге метр по разделителю не равен метру по нашей полосе. */
export function readFlow(self: RoadUser, around: Surroundings, highway: Highway, scale: number): { me: FlowCar; others: FlowCar[] } {
  const { x, y } = self.vehicle;
  const mine = highway.locate(x, y);
  const inner = mine.d < 0;
  const read = ({ id, vehicle: v }: RoadUser): FlowCar | null => {
    const at = highway.locate(v.x, v.y);
    if (Math.abs(at.d) > HIGHWAY.halfWidth || at.d < 0 !== inner) return null;
    const angle = wrapAngle(v.heading - highway.pointAt(at.s, 0).heading - (inner ? 0 : Math.PI));
    return {
      id,
      accel: v.accel,
      x: highway.ahead(mine.s, at.s) * (inner ? 1 : -1) * scale,
      y: Math.abs(at.d) - HIGHWAY.rightLane,
      speed: v.speed * Math.cos(angle),
      drift: v.speed * Math.sin(angle) + v.slide * Math.cos(angle),
    };
  };
  const others: FlowCar[] = [];
  for (const other of around.users) {
    if (other.id === self.id || Math.abs(other.vehicle.x - x) > 150 || Math.abs(other.vehicle.y - y) > 150) continue;
    const car = read(other);
    if (car && car.x > -60 && car.x < 140) others.push(car);
  }
  return { me: read(self) ?? { x: 0, y: 0, speed: self.vehicle.speed, drift: 0 }, others };
}

/** Сосед спереди сбоку сползает к нам: до какой скорости притормозить, чтобы он влез перед нами. */
export function cutInLimit(me: FlowCar, others: readonly FlowCar[]): number {
  let limit = Infinity;
  for (const o of others) {
    const side = o.y - me.y;
    const closing = -Math.sign(side) * o.drift;
    if (o.x < -2.5 || o.x > LENGTH + 3 || closing < 0.4 || Math.abs(side) < WIDTH / 2) continue;
    const time = (Math.abs(side) - WIDTH) / closing;
    // Когда он уже совсем рядом, нужно отстать быстрее.
    if (time < 3) limit = Math.min(limit, Math.max(o.speed - (o.x < LENGTH + 0.5 ? 7 : 3), 0));
  }
  return limit;
}

/** Точка пути относительно потока -> точка на дороге. */
export function onRoad(highway: Highway, self: RoadUser, scale: number, p: { x: number; y: number }): { x: number; y: number } {
  const mine = highway.locate(self.vehicle.x, self.vehicle.y);
  const side = mine.d < 0 ? -1 : 1;
  return highway.pointAt(mine.s - (side * p.x) / scale, side * (HIGHWAY.rightLane + p.y));
}
