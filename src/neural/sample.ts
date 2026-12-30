import type { Plan } from '../control/autopilot.ts';
import { CALM, type DrivingStyle } from '../control/style.ts';
import type { Action } from '../core/vehicle.ts';
import type { Simulation } from '../core/simulation.ts';
import { DatasetWriter } from '../env/dataset.ts';
import { SENSOR_BYTES, SENSOR_CAMERAS, SENSOR_FRAMES } from '../render3d/cameraRig.ts';
import { drawFarTruth, drawTruth, lightAhead } from '../sensors/birdsEye.ts';
import { CAR_FIELDS, CAR_SLOTS, listObjects, PERSON_FIELDS, PERSON_SLOTS } from '../sensors/objects.ts';
import { FAR, LAYER, VIEW } from '../sensors/viewGrid.ts';
import { NAV_INPUTS } from '../sensors/navigator.ts';

/** Кто был за рулём во время записи. */
export type Source = 'human' | 'autopilot' | 'model';

const VIEW_FRAME = { name: 'birds_eye', width: VIEW.cols, height: VIEW.rows, channels: 1 };
const FAR_FRAME = { name: 'far_eye', width: FAR.cols, height: FAR.rows, channels: 1 };

/**
 * Файл с примерами. Вход сети: только nav и кадры. Остальные столбцы нужны, чтобы
 * посчитать правильный ответ и отбросить аварии; сеть их не получает.
 */
export function createWriter(source: Source): DatasetWriter {
  return new DatasetWriter(
    [
      { name: 'nav', size: NAV_INPUTS.length },
      { name: 'action', size: 2 },
      // Ответ учителя: руль, скорость, причины торможения (светофор, машина, пешеход).
      { name: 'expert', size: 5 },
      // Настоящие угол руля и скорость: из них получается ответ для записей человека.
      { name: 'motion', size: 2 },
      { name: 'mistakes', size: 1 },
      { name: 'episode', size: 1 },
      { name: 'light', size: 1 },
      { name: 'drives', size: 1 },
      // Стиль езды и полоса шоссе или автобана, по которой сейчас едем: 0 правая, дальше левее. Это вход сети.
      { name: 'style', size: 3 },
      // Куда перестроился бы учитель, глядя только на те машины, которые видно сети: 1 влево, 0 вправо, 0.5 никуда, -1 неизвестно.
      { name: 'shift', size: 1 },
      // Правильный ответ: машины и люди вокруг (src/sensors/objects.ts).
      { name: 'cars', size: CAR_SLOTS * CAR_FIELDS },
      { name: 'people', size: PERSON_SLOTS * PERSON_FIELDS },
    ],
    { source, navNames: NAV_INPUTS, cameras: SENSOR_CAMERAS, layers: Object.keys(LAYER) },
    // Модель «как я» берёт готовое зрение, поэтому в записи человека правильный вид сверху не нужен.
    source === 'human' ? SENSOR_FRAMES : [...SENSOR_FRAMES, VIEW_FRAME, FAR_FRAME],
  );
}

const nav = new Float32Array(NAV_INPUTS.length);

export function addSample(
  writer: DatasetWriter,
  sim: Simulation,
  frames: Uint8Array,
  action: Action,
  plan: Plan | null,
  episode: number,
  parking = false,
  style: DrivingStyle = CALM,
  row = 0,
): void {
  const v = sim.vehicle;
  const objects = listObjects(sim);
  let images = frames;
  if (writer.frameSpecs.length > SENSOR_FRAMES.length) {
    const near = VIEW.rows * VIEW.cols;
    images = new Uint8Array(SENSOR_BYTES + near + FAR.rows * FAR.cols);
    images.set(frames);
    drawTruth(sim, images.subarray(SENSOR_BYTES, SENSOR_BYTES + near), objects);
    drawFarTruth(sim, images.subarray(SENSOR_BYTES + near));
  }
  writer.add(
    [
      sim.navigator.inputs(sim.gps, nav),
      [action.steer, action.throttle],
      plan ? [plan.steer, plan.targetSpeed, +plan.light, +plan.car, +plan.pedestrian] : [0, 0, 0, 0, 0],
      [v.steer / v.params.maxSteer, v.speed],
      // Проезд на красный сюда не входит: это стиль езды, и модель «как я» должна его перенять.
      [sim.collisions + sim.pedestriansHit],
      [episode],
      // Без маршрута неизвестно, какой светофор наш.
      [parking ? -1 : lightAhead(sim)],
      // 0: манёвр парковки, он учит только зрение.
      [parking ? 0 : 1],
      [style.aggression, style.violations, row],
      [plan && !parking ? plan.lane : -1],
      objects.cars,
      objects.people,
    ],
    images,
  );
}
