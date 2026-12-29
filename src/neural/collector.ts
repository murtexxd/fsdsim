import { Autopilot } from '../control/autopilot.ts';
import { CALM, STYLES, type DrivingStyle } from '../control/style.ts';
import { clamp, Rng } from '../core/math.ts';
import { DECISION_STEPS, Simulation } from '../core/simulation.ts';
import { DrivingEnv } from '../env/drivingEnv.ts';
import type { Outcome } from '../env/reward.ts';
import type { SceneView } from '../render3d/sceneView.ts';
import type { TrafficOptions } from '../traffic/types.ts';
import { generateCity, type City } from '../world/city.ts';
import type { NeuralDriver } from './neuralDriver.ts';
import { ParkingAssist } from '../parking/parkingAssist.ts';
import { placeAnywhere, sendPeopleOnRoad } from './snapshots.ts';
import { addSample, createWriter } from './sample.ts';

const TRIPS_PER_CITY = 4;
/** Строк в одном файле: около 165 МБ. */
const ROWS_PER_FILE = 1000;
/** На отдельных снимках машин и людей больше обычного: каждый кадр учит зрение сразу на многих. */
const CROWD = { cars: 1.6, pedestrians: 2 };
/** Стоя на светофоре, машина видит одно и то же, поэтому такие кадры почти все пропускаем. */
const KEEP_STANDING = 0.2;
/** В каждой такой по счёту поездке автопилот по дороге паркуется: сеть учится видеть места вблизи и под углом. */
const PARK_EVERY = 3;
/** Снимков из одного города и с одной обстановкой на дороге. */
const SHOTS_PER_CITY = 48;
const SHOTS_PER_SCENE = 8;
/** Номера городов для сбора и экзамена не пересекаются: экзамен проходит в незнакомых городах. */
const COLLECT_CITY = 1000;
const EXAM_CITY = 900_000;

/** В половине городов для примеров есть шоссе: сеть должна узнавать и его. */
function withHighway(seed: number): boolean {
  return seed % 2 === 0;
}

export interface Progress {
  done: number;
  total: number;
  sim: Simulation;
}

export interface JobOptions {
  scene: SceneView;
  traffic: TrafficOptions;
  onProgress: (p: Progress) => void;
  signal: AbortSignal;
}

export interface ExamResult {
  trips: number;
  outcomes: Partial<Record<Outcome, number>>;
  redLights: number;
  kilometers: number;
}

/**
 * Собирает примеры быстрее реального времени. Без модели едет автопилот с помехами в руле;
 * с моделью едет она, а автопилот на каждом кадре подсказывает правильный ответ (DAgger):
 * так сеть учится исправлять именно свои ошибки.
 */
export async function collect(
  options: JobOptions & { rows: number; shots: number; seed: number; model: NeuralDriver | null; highway?: boolean; save: (parts: Uint8Array[], source: string) => Promise<void> },
): Promise<number> {
  const { scene, model, shots, signal } = options;
  /** Только шоссе: для короткого доучивания. */
  const onlyHighway = options.highway ?? false;
  const highwayCity = (seed: number) => onlyHighway || withHighway(seed);
  const rows = options.rows + shots;
  const source = model ? 'model' : 'autopilot';
  const pilot = new Autopilot();
  const curved = (seed: number) => seed % 4 < 2;
  const assist = new ParkingAssist();
  let writer = createWriter(source);
  let total = 0;
  let city: City | null = null;
  const keepSmall = async () => {
    if (writer.rows < ROWS_PER_FILE) return;
    await options.save(writer.encode(), source);
    writer = createWriter(source);
  };

  // Сначала отдельные снимки: они учат только зрение.
  const crowd = { ...options.traffic, cars: Math.round(options.traffic.cars * CROWD.cars), pedestrians: Math.round(options.traffic.pedestrians * CROWD.pedestrians) };
  let sim: Simulation | null = null;
  const start = { x: 0, y: 0 };
  for (let i = 0; total < shots && !signal.aborted; i++) {
    const seed = options.seed * 10_007 + i;
    if (!sim || i % SHOTS_PER_CITY === 0) sim = new Simulation(generateCity({ seed: COLLECT_CITY + seed, highway: highwayCity(seed), curves: curved(seed) }), { traffic: crowd });
    if (i % SHOTS_PER_SCENE === 0) {
      sim.reset(seed, onlyHighway || (i / SHOTS_PER_SCENE) % 3 === 0);
      start.x = sim.vehicle.x;
      start.y = sim.vehicle.y;
    }
    // У каждого снимка свой номер поездки, поэтому прошлым кадром для него служит он сам.
    const rng = new Rng(seed);
    if (placeAnywhere(sim, rng, start.x, start.y)) {
      const putBack = sendPeopleOnRoad(sim, rng);
      addSample(writer, sim, scene.captureSensors(sim), { steer: 0, throttle: 0 }, pilot.plan, -1 - i, true);
      putBack();
      total++;
      await keepSmall();
    }
    if (i % 20 === 0) {
      options.onProgress({ done: total, total: rows, sim });
      await breathe();
    }
  }

  for (let trip = 0; total < rows && !signal.aborted; trip++) {
    const seed = options.seed * 10_007 + trip;
    if (!city || trip % TRIPS_PER_CITY === 0) city = generateCity({ seed: COLLECT_CITY + seed, highway: highwayCity(seed), curves: curved(seed) });
    const rng = new Rng(seed);
    // Обгонов за короткую поездку почти не бывает, поэтому по шоссе едем дальше.
    const env = new DrivingEnv([city], { traffic: options.traffic, routeLength: onlyHighway ? 1600 : 500 });
    const style = randomStyle(rng);
    pilot.setStyle(style);
    if (model) model.style = style;
    // Только для шоссе две трети поездок начинаются на нём, остальные въезжают из города.
    env.reset(seed, city.roads.highway !== null && (onlyHighway ? trip % 3 !== 0 : trip % 3 === 0));
    pilot.reset();
    let left = false;
    let patience = 0;
    let disturbance = 0;
    let noisy = true;
    let wantsToPark = !model && !onlyHighway && trip % PARK_EVERY === 0;
    for (;;) {
      const { sim } = env;
      const spot = wantsToPark ? freeSpotBeside(sim) : null;
      if (spot) {
        wantsToPark = false;
        assist.park(spot, rng.chance(0.5) ? 'nose' : 'tail');
        for (const leave of [false, true]) {
          if (leave && assist.state !== 'parked') break;
          if (leave) assist.leave();
          for (let i = 0; assist.busy && i < 900 && total < rows && !signal.aborted; i++) {
            const frames = scene.captureSensors(sim);
            let action = assist.act(sim);
            if (Math.abs(sim.vehicle.speed) > 0.1 || rng.chance(KEEP_STANDING)) {
              addSample(writer, sim, frames, action, pilot.plan, trip, true, style);
              total++;
            }
            for (let k = 0; k < DECISION_STEPS; k++) {
              sim.step(action);
              action = assist.act(sim);
            }
            if (i % 20 === 0) {
              options.onProgress({ done: total, total: rows, sim });
              await breathe();
            }
          }
        }
        // Дальше едет автопилот, только если машина снова на полосе.
        if (assist.state !== 'left') break;
        sim.traffic.yieldZone = null;
        pilot.reset();
      }
      pilot.command = model ? model.onLeft : left;
      const expert = pilot.act(sim);
      const standing = sim.vehicle.speed < 0.2 && pilot.plan.targetSpeed < 0.5;
      const keep = !standing || rng.chance(KEEP_STANDING);
      const frames = keep || model ? scene.captureSensors(sim) : null;
      let action = expert;
      if (model) {
        action = await model.decide(sim, frames!);
      } else {
        // Помеха включается отрезками: сеть видит и ровную езду, и возврат в полосу.
        if (rng.chance(0.02)) noisy = !noisy;
        disturbance = disturbance * 0.9 + (noisy ? (rng.range(-1, 1) * 0.14) / (1 + sim.vehicle.speed / 15) : 0);
        action = { steer: clamp(expert.steer + disturbance, -1, 1), throttle: expert.throttle };
      }
      if (keep && frames) {
        addSample(writer, sim, frames, action, pilot.plan, trip, false, style, pilot.command);
        total++;
      }
      // Перестраивается не сразу: так в примерах есть и моменты, когда полосу пора менять. Изредка меняет зря, чтобы учиться возвращаться.
      const wanted = pilot.plan.lane > 0;
      if (wanted === left) patience = rng.range(0, 1.2);
      else if ((patience -= 0.1) <= 0) left = wanted;
      const result = env.step(action);
      if (total % 20 === 0) {
        options.onProgress({ done: total, total: rows, sim });
        await breathe();
      }
      await keepSmall();
      if (result.terminated || result.truncated || total >= rows || signal.aborted) break;
    }
  }
  if (writer.rows > 0) await options.save(writer.encode(), source);
  return total;
}

/** Стили для примеров: чаще всего крайние, между ними любые. */
function randomStyle(rng: Rng): DrivingStyle {
  const kind = rng.range(0, 1);
  if (kind < 0.25) return CALM;
  if (kind < 0.55) return STYLES.hurry;
  return { aggression: rng.range(0, 1), violations: rng.chance(0.5) ? rng.range(0, 1) : 0 };
}

/** Свободное место рядом с машиной, если она едет мимо парковки. */
function freeSpotBeside({ vehicle: v, city }: Simulation): { x: number; y: number; angle: number } | null {
  for (const bay of city.parking.near(v.x, v.y, 12)) {
    for (const { x, y, dir, car } of bay.slots) {
      const ahead = (x - v.x) * Math.cos(v.heading) + (y - v.y) * Math.sin(v.heading);
      if (!car && ahead > 0 && ahead < 5) return { x, y, angle: (dir * Math.PI) / 2 };
    }
  }
  return null;
}

/** Экзамен: модель едет сама в незнакомых городах, без подсказок и поправок. */
export async function exam(options: JobOptions & { trips: number; model: NeuralDriver | null; style: DrivingStyle }): Promise<ExamResult> {
  const { scene, model, trips, signal } = options;
  const result: ExamResult = { trips: 0, outcomes: {}, redLights: 0, kilometers: 0 };
  for (let trip = 0; trip < trips && !signal.aborted; trip++) {
    const city = generateCity({ seed: EXAM_CITY + trip });
    const env = new DrivingEnv([city], { traffic: options.traffic });
    const pilot = new Autopilot(options.style);
    if (model) model.style = options.style;
    env.reset(trip);
    for (let i = 0; !signal.aborted; i++) {
      const action = model ? await model.decide(env.sim, scene.captureSensors(env.sim)) : pilot.act(env.sim);
      const r = env.step(action);
      if (i % 20 === 0) {
        options.onProgress({ done: trip, total: trips, sim: env.sim });
        await breathe();
      }
      if (!r.terminated && !r.truncated) continue;
      result.trips++;
      result.outcomes[r.outcome] = (result.outcomes[r.outcome] ?? 0) + 1;
      result.redLights += env.sim.redLights;
      result.kilometers += env.sim.route.s / 1000;
      break;
    }
  }
  return result;
}

/** Отдаёт управление браузеру. В отличие от setTimeout, не тормозится в фоновой вкладке. */
function breathe(): Promise<void> {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      port1.close();
      resolve();
    };
    port2.postMessage(null);
  });
}
