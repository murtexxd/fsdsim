import { clamp } from '../core/math.ts';
import { throttleFor } from '../control/controller.ts';
import { DECISION_STEPS, DT, type Simulation } from '../core/simulation.ts';
import { DEFAULT_VEHICLE, understeer, type Action, type Pose } from '../core/vehicle.ts';
import { autobahnPrepare, exitPrepare } from '../control/autopilot.ts';
import { CALM, type DrivingStyle } from '../control/style.ts';
import { AUTOBAHN } from '../world/country.ts';
import { SENSOR_FRAMES } from '../render3d/cameraRig.ts';
import type { Profile } from './api.ts';
import { NAV_INPUTS } from '../sensors/navigator.ts';
import { KeepDistance, yieldToCars, yieldToPeople } from './keepDistance.ts';
import type { SeenObject } from './objects.ts';
import { readScene, type Blob } from './perception.ts';
import { CARS, PEOPLE, Watch } from './watch.ts';
import { loadModel, runModel, type Inputs } from './inference.ts';

const MODEL_FILES: Record<Profile, string> = { rules: 'driver.onnx', mine: 'mine.onnx' };

/** На сколько решений раньше снят второй кадр передней камеры; то же число в training/train.py. */
const FRAME_GAP = 3;
/** Расстояние между полосами шоссе и автобана, м. */
const LANE = 4;
/** Медленнее не перестраиваемся: сзади догоняет поток, м/с. */
const MIN_CHANGE_SPEED = 7;
/** Столько секунд подряд место рядом должно быть пустым. */
const CLEAR_SECONDS = 0.8;
const FRONT_BYTES = SENSOR_FRAMES[0].width * SENSOR_FRAMES[0].height * 3;

export interface Thought {
  /** Всё, что сеть получила на вход: кадры и числа. */
  inputs: Inputs;
  /** Где была машина, когда сняли кадры: одометрия, чтобы не терять найденное место при движении. */
  pose: Pose;
  /** Когда их сняли, с от начала поездки. */
  at: number;
  steer: number;
  /** м/с */
  targetSpeed: number;
  /** Настоящая скорость машины в этот момент, м/с. */
  speed: number;
  /** Вероятности [слой][строка][столбец] по сетке VIEW; null, если модель обучена без зрения. */
  view: Float32Array | null;
  /** Где центры машин и людей, куда они повёрнуты и едут; читает readObjects. */
  objects: Float32Array | null;
  /** Вероятности: нет светофора, красный, жёлтый, зелёный. */
  light: Float32Array | null;
  /** Куда сеть хочет перестроиться: 1 влево, 0 вправо, 0.5 остаться; null, если мы не на шоссе и не на автобане. */
  lane: number | null;
  /** По какой полосе едем: 0 правая, дальше левее. */
  row: number;
}

/**
 * Нейросеть за рулём. Получает кадры четырёх камер и показания навигатора по неточному GPS.
 * Больше ничего: ни координат, ни полос, ни списка машин.
 */
export class NeuralDriver {
  /** Последний ответ сети целиком, для экрана «Глазами сети». */
  thought: Thought | null = null;
  /** Как ехать. Модель «Как я» стиль не слушает, она повторяет человека. */
  style: DrivingStyle = CALM;
  private row = 0;
  private guard = { limit: Infinity, at: -Infinity };
  private wish = 0.5;
  /** С какого момента пусто справа и слева, с. */
  private clearSince = [-Infinity, -Infinity];
  private lastChange = -Infinity;
  private readonly profile: Profile;
  private readonly nav = new Float32Array(NAV_INPUTS.length);

  /** Последние кадры передней камеры, старые впереди. */
  private history: Uint8Array[] = [];
  private readonly distance = new KeepDistance();
  private readonly cars = new Watch(CARS);
  private readonly people = new Watch(PEOPLE);
  private lastSim: Simulation | null = null;
  private lastStep = 0;

  private constructor(profile: Profile) {
    this.profile = profile;
  }

  /** null, если модель ещё не обучена. */
  static async load(profile: Profile): Promise<NeuralDriver | null> {
    const response = await fetch(`${import.meta.env.BASE_URL}models/${MODEL_FILES[profile]}`, { cache: 'no-store' });
    if (!response.ok || response.headers.get('content-type')?.includes('html')) return null;
    await loadModel(profile, new Uint8Array(await response.arrayBuffer()));
    return new NeuralDriver(profile);
  }

  /** По какой полосе шоссе или автобана едет сеть: 0 правая, дальше левее. */
  get lane(): number {
    return this.row;
  }

  /** shot: кадры, снятые SceneView в тот же момент; сами байты могут прийти позже. Всё остальное запоминается сразу. */
  async decide(sim: Simulation, shot: Uint8Array | Promise<Uint8Array>): Promise<Action> {
    sim.navigator.inputs(sim.gps, this.nav);
    const speed = sim.gps.speed;
    const fresh = this.startsAnew(sim);
    const { aggression, violations } = this.profile === 'rules' ? this.style : CALM;
    const inputs: Inputs = {
      nav: { data: this.nav.slice(), dims: [1, this.nav.length] },
      style: { data: Float32Array.of(aggression, violations, this.row), dims: [1, 3] },
    };
    const pose = sim.vehicle.copyPose({ x: 0, y: 0, heading: 0, steer: 0 });
    // Изгибов улиц сеть при обучении не видела, поэтому о них предупреждает навигатор.
    const bend = this.profile === 'rules' ? sim.navigator.bendSpeed(aggression) : Infinity;
    // Перед съездом полосу задаёт маршрут, в остальное время решает сеть.
    const { onAutobahn, onHighway } = sim.navigator;
    const rows = this.profile !== 'rules' ? 1 : onAutobahn ? AUTOBAHN.lanes : onHighway ? 2 : 1;
    this.row = Math.min(this.row, rows - 1);
    inputs.style.data[2] = this.row;
    const free = rows > 1 && sim.navigator.exitDistance() > (onAutobahn ? autobahnPrepare(this.row) : exitPrepare(aggression)) + 40;
    const actual = sim.vehicle.speed;
    const now = sim.steps * DT;

    const frames = await shot;
    const frontBefore = this.remember(frames, fresh);
    let offset = 0;
    for (const { name, width, height } of SENSOR_FRAMES) {
      const size = width * height * 3;
      inputs[name] = { data: frames.slice(offset, offset + size), dims: [1, height, width, 3] };
      offset += size;
    }
    const { width, height } = SENSOR_FRAMES[0];
    inputs.front_before = { data: frontBefore, dims: [1, height, width, 3] };
    return this.run(inputs, bend, speed, pose, actual, now, free, rows, aggression);
  }

  private async run(inputs: Inputs, bend: number, speed: number, pose: Pose, actual: number, now: number, free: boolean, rows: number, aggression: number): Promise<Action> {
    const { control, birds_eye: view, light, lane, objects } = await runModel(this.profile, inputs);
    const [steer, wanted] = control;
    // Сеть «Как я» должна повторять человека вместе с ошибками, поэтому страховка только у сети по правилам.
    const scene = this.profile === 'rules' && view ? readScene(view, objects) : { cars: [], people: [] };
    const cars = this.cars.update(scene.cars, pose, now);
    const people = this.people.update(scene.people, pose, now);
    const safe = this.profile === 'rules' ? this.distance.limit(cars, speed, pose.steer, now, aggression) : Infinity;
    this.chooseLane(free ? (lane?.[0] ?? 0.5) : 0, rows, cars, speed, pose.steer, now, aggression);
    let targetSpeed = Math.min(wanted, this.remembered(Math.min(safe, yieldToPeople(people, speed, pose.steer), yieldToCars(cars, speed, pose.steer)), now), bend);
    // Стоит и хочет ползти: значит, ждёт. Иначе по чуть-чуть въехала бы в машину впереди или за стоп-линию.
    if (this.profile === 'rules' && speed < 0.6 && targetSpeed < 1.5) targetSpeed = 0;
    this.thought = {
      inputs,
      pose,
      at: now,
      steer,
      targetSpeed,
      speed: actual,
      view: view ?? null,
      objects: objects ?? null,
      light: light ?? null,
      lane: free && lane ? lane[0] : null,
      row: this.row,
    };
    return { steer, throttle: throttleFor(targetSpeed, speed) };
  }

  /** Вплотную сеть иногда на миг теряет машину или человека, поэтому запрет ехать действует ещё полсекунды. */
  private remembered(limit: number, now: number): number {
    if (limit <= this.guard.limit || now - this.guard.at > 0.5) this.guard = { limit, at: now };
    return this.guard.limit < 3 ? Math.min(limit, this.guard.limit) : limit;
  }

  /** Сеть говорит, куда перестроиться. Перестраиваемся на одну полосу, только если она уверена и сама видит, что там пусто. */
  private chooseLane(wish: number, rows: number, cars: readonly (Blob & Partial<SeenObject>)[], speed: number, steer: number, now: number, aggression: number): void {
    if (rows === 1) {
      this.wish = 0.5;
      return;
    }
    // Один случайный ответ ничего не решает, нужно около полсекунды уверенности.
    this.wish += (wish - this.wish) * 0.3;
    const way = this.wish > 0.7 ? 1 : this.wish < 0.3 ? -1 : 0;
    const wanted = clamp(this.row + way, 0, rows - 1);
    const bend = Math.tan(steer) / DEFAULT_VEHICLE.wheelbase / understeer(speed) / 2;
    const taken = (side: number) =>
      cars.some(({ forward, right, speedForward }) => {
        if (Math.abs(right - bend * forward ** 2 - side) > 1.9) return false;
        // Чем быстрее сближаемся, тем больше нужно места: впереди тормозить нам, а сзади догоняют нас.
        const closing = speed - (speedForward ?? speed);
        return forward > -10 + Math.min(closing, 0) * 2 && forward < 9 + Math.max(closing, 0) * 1.3;
      });
    if (taken(-LANE)) this.clearSince[1] = now;
    if (taken(LANE)) this.clearSince[0] = now;
    // Сбоку сзади у камер слепая зона, а соседа сеть иногда теряет, поэтому место должно быть пустым подряд.
    if (wanted === this.row || speed < MIN_CHANGE_SPEED) return;
    if (now - this.clearSince[+(way > 0)] < CLEAR_SECONDS || now - this.lastChange < 2.5 - 1.3 * aggression) return;
    this.row = wanted;
    this.wish = 0.5;
    this.clearSince = [now, now];
    this.lastChange = now;
  }

  /** После сброса или паузы всё, что сеть помнила о дороге, забывается. true, если так и случилось. */
  private startsAnew(sim: Simulation): boolean {
    const passed = sim.steps - this.lastStep;
    const anew = sim !== this.lastSim || passed <= 0 || passed > DECISION_STEPS * 2;
    if (anew) {
      this.distance.reset();
      this.cars.reset();
      this.people.reset();
      this.row = 0;
      this.guard = { limit: Infinity, at: -Infinity };
      this.wish = 0.5;
      this.clearSince = [-Infinity, -Infinity];
      this.lastChange = -Infinity;
    }
    this.lastSim = sim;
    this.lastStep = sim.steps;
    return anew;
  }

  /** Запоминает кадр и возвращает тот, что был FRAME_GAP решений назад (или самый старый). */
  private remember(frames: Uint8Array, anew: boolean): Uint8Array {
    if (anew) this.history = [];
    this.history.push(frames.slice(0, FRONT_BYTES));
    if (this.history.length > FRAME_GAP + 1) this.history.shift();
    return this.history[0];
  }
}
