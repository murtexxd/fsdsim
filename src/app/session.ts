import { Autopilot } from '../control/autopilot.ts';
import type { Controller } from '../control/controller.ts';
import type { KeyboardController } from '../control/keyboard.ts';
import type { DrivingStyle } from '../control/style.ts';
import { clamp, lerp, lerpAngle, type Vec2 } from '../core/math.ts';
import { DECISION_STEPS, DT, Simulation } from '../core/simulation.ts';
import type { Action, Pose } from '../core/vehicle.ts';
import type { Helm } from '../neural/assistants.ts';
import type { Profile } from '../neural/api.ts';
import type { NeuralDriver, Thought } from '../neural/neuralDriver.ts';
import { readScene, type Blob } from '../neural/perception.ts';
import { Recorder } from '../neural/recorder.ts';
import type { SeenSlot } from '../neural/slotFinder.ts';
import { ParkingAssist, type Spot } from '../parking/parkingAssist.ts';
import { Trip } from '../parking/trip.ts';
import type { ParkingOverlay, WeaveOverlay } from '../render2d/perceptionView.ts';
import { DEFAULT_TRAFFIC, SLALOM, type SlalomFlow, type TrafficOptions } from '../traffic/types.ts';
import { generateCity } from '../world/city.ts';
import type { Settings } from './settings.ts';

/** Сколько миллисекунд кадра можно тратить на физику, прежде чем отстать от заданной скорости. */
const PHYSICS_BUDGET_MS = 10;
/** Сколько шагов физики можно проехать, пока сеть думает; дольше ждём её ответа. */
const MAX_NEURAL_LAG = 2;

export type DriverId = 'autopilot' | 'keyboard' | 'parking' | Profile;

export interface SessionHost {
  /** Кадры камер машины для нейросети. */
  capture(sim: Simulation): Uint8Array;
  /** То же, но не заставляет страницу ждать видеокарту. */
  captureSoon(sim: Simulation): Promise<Uint8Array>;
  /** Сообщение человеку. */
  say(message: string): void;
  /** Машину переставили: камере и карте надо вернуться к ней. */
  placed(heading: number): void;
  recordingStopped(): void;
}

/** Поездка: симуляция, водители, метка на карте и парковка. Про страницу и кнопки ничего не знает. */
export class Session {
  sim: Simulation;
  driver: DriverId = 'autopilot';
  /** Обычную симуляцию остановили сбор данных или экзамен. */
  busy = false;
  paused = false;
  action: Action = { steer: 0, throttle: 0 };
  readonly parking = new ParkingAssist();
  readonly models: Record<Profile, NeuralDriver | null> = { rules: null, mine: null };
  readonly recorder: Recorder;
  /** Поездка к метке на карте. */
  readonly trip = new Trip(this.parking, {
    drive: () => this.setDriver(this.home),
    park: (slot) => {
      this.setDriver('parking');
      this.parallel = slot.kind === 'parallel';
      this.exact = true;
      this.parking.park({ x: slot.x, y: slot.y, angle: (slot.dir * Math.PI) / 2 }, this.settings.get('entry'));
    },
  });

  private readonly settings: Settings;
  private readonly host: SessionHost;
  private readonly keyboard: KeyboardController;
  private readonly autopilot = new Autopilot();
  /** Новый водитель добавляется сюда, в DriverId и в список DRIVERS в src/ui/topBar.ts. Нейросеть живёт отдельно: она отвечает не сразу. */
  private readonly drivers: Partial<Record<DriverId, Controller>>;
  /** Кто ведёт до парковки и после неё. */
  private home: DriverId = 'autopilot';
  /** Место взято с карты города, уточнять его по камерам незачем. */
  private exact = false;
  private parallel = false;
  /** Ответ сети, по которому место уже уточнено. */
  private refinedBy: Thought | null = null;
  /** Поток для шашек; ползунки меняют его на ходу. */
  private readonly flow: SlalomFlow = { ...SLALOM };
  /** Трафик этой поездки; ползунки тоже меняют его на ходу. */
  private readonly crowd: TrafficOptions = { ...DEFAULT_TRAFFIC };
  private needDecision = true;
  /** Шаг, на котором сеть получила кадры, или null, если она свободна. */
  private askedAt: number | null = null;
  private watchedAt = -1;
  private watching = false;
  private accumulator = 0;
  private seed = 1;
  private readonly before: Pose = { x: 0, y: 0, heading: 0, steer: 0 };
  private readonly now: Pose = { ...this.before };

  constructor(settings: Settings, keyboard: KeyboardController, host: SessionHost) {
    this.settings = settings;
    this.keyboard = keyboard;
    this.host = host;
    this.recorder = new Recorder((message) => host.say(message));
    this.drivers = { autopilot: this.autopilot, keyboard, parking: this.parking };
    this.applyFlow();
    this.applyCrowd();
    this.sim = this.createSimulation();
    settings.bind(['aggression', 'ruleBreaking'], () => this.applyStyle());
    settings.bind(['weaveSpeed', 'weaveGap', 'weaveRate'], () =>
      this.autopilot.setWeave({ speed: settings.get('weaveSpeed') / 3.6, gap: settings.get('weaveGap'), rate: settings.get('weaveRate') }),
    );
    settings.on(['flowRow', 'flowSpeed'], () => this.applyFlow());
    settings.on(['weaving'], () => {
      this.autopilot.weaving = settings.get('weaving');
      // Шашки умеет только автопилот, поэтому руль сразу переходит к нему.
      if (this.autopilot.weaving && this.driver !== 'autopilot') this.setDriver('autopilot');
    });
    settings.on(['crowdCity', 'crowdFar', 'crowdPeople', 'pace', 'bold', 'jolts', 'violations'], () => this.applyCrowd());
    settings.on(['citySeed', 'citySize', 'streets', 'highway', 'country', 'traffic'], () => {
      this.applyCrowd();
      this.rebuildCity();
    });
  }

  get style(): DrivingStyle {
    return { aggression: this.settings.get('aggression'), violations: this.settings.get('ruleBreaking') };
  }

  /** Чьими глазами смотреть: сеть за рулём, а если ведёт не сеть, то модель по правилам. */
  get eyes(): NeuralDriver | null {
    return this.neural ?? this.models.rules;
  }

  /** Нейросеть, которая сейчас за рулём. */
  get neural(): NeuralDriver | null {
    return this.models[this.driver as Profile] ?? null;
  }

  get canLeave(): boolean {
    return this.driver === 'parking' && this.parking.state === 'parked';
  }

  trafficOptions(): TrafficOptions {
    const { settings: s } = this;
    const violations = s.get('violations');
    if (s.get('traffic') === 'slalom') return { ...DEFAULT_TRAFFIC, far: DEFAULT_TRAFFIC.cars, pace: 1, bold: 0, jolts: 0, violations, slalom: this.flow };
    return {
      cars: s.get('crowdCity'),
      far: s.get('crowdFar'),
      pedestrians: s.get('crowdPeople'),
      pace: s.get('pace') / 100,
      bold: s.get('bold') / 100,
      jolts: s.get('jolts'),
      violations,
      slalom: null,
    };
  }

  setModel(profile: Profile, model: NeuralDriver | null): void {
    this.models[profile] = model;
    this.applyStyle();
    if (!model && this.driver === profile) this.setDriver('autopilot');
  }

  applyStyle(): void {
    this.autopilot.setStyle(this.style);
    if (this.models.rules) this.models.rules.style = this.style;
  }

  rebuildCity(): void {
    this.sim = this.createSimulation();
    this.reset();
  }

  /** place: поставить машину сразу на шоссе (true) или на дорогу за городом. */
  reset(place: boolean | 'autobahn' | 'land' = false): void {
    this.trip.cancel(this.sim);
    if (this.driver === 'parking') this.setDriver(this.home);
    // С внешней стороны шоссе съездов нет: оттуда к метке не доехать.
    do this.sim.reset(this.seed++, place || Boolean(this.crowd.slalom));
    while (this.sim.city.roads.isTrapped(this.sim.route.lanes[0]));
    this.recorder.nextEpisode();
    this.drivers[this.driver]?.reset();
    this.needDecision = true;
    this.askedAt = null;
    this.action = { steer: 0, throttle: 0 };
    this.accumulator = 0;
    this.sim.vehicle.copyPose(this.before);
    this.sim.vehicle.copyPose(this.now);
    this.host.placed(this.now.heading);
  }

  toHighway(): void {
    this.settings.set({ highway: true });
    this.reset(true);
  }

  toCountry(place: 'autobahn' | 'land'): void {
    this.settings.set({ country: true });
    this.reset(place);
  }

  /** Выбор человека. Пока идёт манёвр парковки, новый водитель ждёт его конца. */
  chooseDriver(id: DriverId): void {
    if ((id === 'rules' || id === 'mine') && !this.models[id]) return;
    const parks = this.driver === 'parking' && (this.trip.phase === 'leaving' || this.trip.phase === 'parking');
    if (parks && id !== 'keyboard' && id !== 'parking') this.home = id;
    else this.setDriver(id);
  }

  setDriver(id: DriverId): void {
    if (id !== 'keyboard') this.stopRecording(); // записываем только человека
    this.driver = id;
    if (id === 'keyboard' || (id !== 'parking' && !this.trip.active)) this.trip.cancel(this.sim);
    if (id !== 'keyboard' && id !== 'parking') this.home = id;
    if (id !== 'parking') this.sim.traffic.yieldZone = null;
    // После парковки или ручной езды машина может смотреть в другую сторону.
    if (id !== 'parking' && id !== 'keyboard') this.sim.rerouteIfNeeded();
    this.drivers[id]?.reset();
    this.needDecision = true;
    this.askedAt = null;
  }

  stopRecording(): void {
    if (this.recorder.active) void this.recorder.stop().then(() => this.host.recordingStopped());
  }

  /** Щелчок по месту, которое нашла сеть: дальше ведёт автопарковка. */
  park(slot: SeenSlot, thought: Thought): void {
    if (this.busy) return;
    this.trip.cancel(this.sim);
    this.exact = false;
    this.setDriver('parking');
    this.parallel = slot.parallel;
    this.refinedBy = thought;
    this.parking.park(toCity(slot, thought.pose), this.settings.get('entry'));
  }

  /** Щелчок по карте: метка, поездка туда и парковка рядом. */
  goTo(point: Vec2): void {
    if (this.busy) return;
    const { minX, minY, maxX, maxY } = this.sim.city.world;
    const target = { x: clamp(point.x, minX, maxX), y: clamp(point.y, minY, maxY) };
    const parked = this.driver === 'parking' && this.parking.state !== 'idle' && this.parking.state !== 'left';
    this.trip.start(this.sim, target, parked);
  }

  cancelTrip(): void {
    this.trip.cancel(this.sim);
    if (this.driver === 'parking') this.parking.leave(); // на дороге руль вернётся тому, кто вёл
  }

  /** Проезжает столько секунд, сколько успевает. */
  advance(seconds: number): void {
    this.accumulator += seconds;
    const started = performance.now();
    while (this.accumulator >= DT) {
      if (!this.decide()) {
        this.accumulator = Math.min(this.accumulator, DT * 3); // ждём нейросеть
        return;
      }
      this.accumulator -= DT;
      this.stepOnce();
      if (performance.now() - started > PHYSICS_BUDGET_MS) {
        this.accumulator %= DT; // не успеваем: замедляемся, а не копим долг
        return;
      }
    }
  }

  /** Между шагами физики положение сглаживается, поэтому 120 Гц тоже выглядит плавно. Возвращает долю шага. */
  interpolate(out: Pose): number {
    const t = this.accumulator / DT;
    const { before: a, now: b } = this;
    out.x = lerp(a.x, b.x, t);
    out.y = lerp(a.y, b.y, t);
    out.heading = lerpAngle(a.heading, b.heading, t);
    out.steer = lerp(a.steer, b.steer, t);
    out.z = lerp(a.z ?? 0, b.z ?? 0, t);
    out.slope = lerp(a.slope ?? 0, b.slope ?? 0, t);
    return t;
  }

  /** Когда ведёт не сеть, всё равно показываем ей дорогу: видно, что она замечает и как бы поехала. */
  watch(): void {
    const { sim, models } = this;
    if (!models.rules || this.neural || this.watching) return;
    if (sim.steps >= this.watchedAt && sim.steps - this.watchedAt < DECISION_STEPS) return;
    this.watchedAt = sim.steps;
    this.watching = true;
    models.rules
      .decide(sim, this.host.captureSoon(sim))
      .catch((e: Error) => this.host.say(`Нейросеть не ответила: ${e.message}`))
      .finally(() => (this.watching = false));
  }

  /** Пока машина подъезжает, сеть видит место всё лучше, и цель уточняется. */
  trackSpot(): void {
    const thought = this.eyes?.thought ?? null;
    const { spot } = this.parking;
    if (this.driver === 'parking' && this.parking.state === 'left' && !this.trip.active) {
      this.setDriver(this.home);
      return;
    }
    if (this.driver !== 'parking' || !this.parking.busy || this.exact || !spot || !thought?.view || thought === this.refinedBy) return;
    this.refinedBy = thought;
    // Издалека и когда машина уже заезжает, сеть видит место хуже, такие ответы пропускаем.
    const { x, y, heading } = thought.pose;
    const distance = Math.hypot(spot.x - x, spot.y - y);
    if (distance > 14 || distance < 4 || Math.abs(Math.sin((spot.angle - heading) * 2)) > 0.35) return;
    let best: Spot | null = null;
    let bestDist = 1.3;
    for (const slot of readScene(thought.view, thought.objects, thought.farObjects).slots) {
      const seen = toCity(slot, thought.pose);
      const d = Math.hypot(seen.x - spot.x, seen.y - spot.y);
      if (d < bestDist && slot.parallel === this.parallel) {
        bestDist = d;
        best = seen;
      }
    }
    if (best) this.parking.refine({ x: lerp(spot.x, best.x, 0.15), y: lerp(spot.y, best.y, 0.15), angle: spot.angle });
  }

  /** Чего хочет тот, кто за рулём: ассистентам экрана, чтобы не ругались на задуманное перестроение. */
  get helm(): Helm {
    const { neural, autopilot } = this;
    const pilot = this.driver === 'autopilot';
    return { net: neural !== null, row: neural ? neural.lane : pilot ? autopilot.plan.row : null, weaving: pilot && autopilot.weaving };
  }

  /** Путь шашек поверх экрана сети. */
  weaveOverlay(pose: Pose): WeaveOverlay | null {
    const { weave } = this.autopilot;
    return this.driver === 'autopilot' && weave ? { state: weave.state, path: this.autopilot.weavePath(this.sim).map((p) => toCar(p, pose)) } : null;
  }

  /** Ход автопарковки поверх экрана сети. */
  parkingOverlay(pose: Pose): ParkingOverlay | null {
    if (this.driver !== 'parking') return null;
    const local = (p: Vec2) => toCar(p, pose);
    const { spot, path, message } = this.parking;
    return {
      target: spot && { ...local(spot), angle: spot.angle - pose.heading, parallel: this.parallel },
      path: path.map(local),
      message,
    };
  }

  /** Обновляет действие водителя. false, если нейросеть ещё не ответила. */
  private decide(): boolean {
    const { sim } = this;
    if (this.driver !== 'keyboard' && this.keyboard.active) this.setDriver('keyboard');
    const model = this.neural;
    if (model) {
      if (this.askedAt === null && (this.needDecision || sim.steps % DECISION_STEPS === 0)) this.askModel(model);
      return this.askedAt === null || (!this.needDecision && sim.steps - this.askedAt < MAX_NEURAL_LAG);
    }
    const driver = this.drivers[this.driver]!;
    if (this.needDecision || sim.steps % driver.everySteps === 0) {
      this.action = driver.act(sim);
      this.needDecision = false;
    }
    return true;
  }

  private askModel(model: NeuralDriver): void {
    const { sim, driver } = this;
    const asked = sim.steps;
    this.askedAt = asked;
    model.decide(sim, this.host.captureSoon(sim)).then(
      (action) => {
        // Пока сеть думала, машину могли сбросить или передать другому водителю.
        if (sim !== this.sim || this.askedAt !== asked || this.driver !== driver) return;
        this.action = action;
        this.askedAt = null;
        this.needDecision = false;
      },
      (e: Error) => {
        this.host.say(`Нейросеть не ответила: ${e.message}`);
        this.setDriver('autopilot');
      },
    );
  }

  private stepOnce(): void {
    const { sim } = this;
    sim.vehicle.copyPose(this.before);
    const action = this.trip.limit(sim, this.action);
    this.recorder.sample(sim, action, () => this.host.capture(sim));
    sim.step(action);
    this.trip.update(sim);
    sim.vehicle.copyPose(this.now);
  }

  private createSimulation(): Simulation {
    const { settings: s } = this;
    const city = generateCity({ seed: s.get('citySeed'), size: s.get('citySize'), highway: s.get('highway'), country: s.get('country'), curves: s.get('streets') === 'curved' });
    return new Simulation(city, { traffic: this.crowd });
  }

  private applyCrowd(): void {
    Object.assign(this.crowd, this.trafficOptions());
  }

  private applyFlow(): void {
    this.flow.row = this.settings.get('flowRow');
    this.flow.speed = this.settings.get('flowSpeed') / 3.6;
  }
}

/** Из координат машины в координаты города по одометрии. */
function toCity({ forward, right, angle }: Blob, { x, y, heading }: Pose): Spot {
  const cos = Math.cos(heading);
  const sin = Math.sin(heading);
  return { x: x + cos * forward - sin * right, y: y + sin * forward + cos * right, angle: heading + angle };
}

/** Точка города в координатах машины. */
function toCar(p: Vec2, pose: Pose): { forward: number; right: number } {
  const cos = Math.cos(pose.heading);
  const sin = Math.sin(pose.heading);
  return { forward: (p.x - pose.x) * cos + (p.y - pose.y) * sin, right: (p.y - pose.y) * cos - (p.x - pose.x) * sin };
}
