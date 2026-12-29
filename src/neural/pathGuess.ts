import { DEFAULT_VEHICLE, understeer } from '../core/vehicle.ts';
import { VIEW } from '../sensors/viewGrid.ts';

export interface PathPoint {
  forward: number;
  right: number;
  heading: number;
}

/** Как дорога идёт дальше: направление относительно машины, рад, и её изгиб, 1/м. */
interface Course {
  heading: number;
  bend: number;
}

const CELLS = VIEW.rows * VIEW.cols;
const ROAD = 0;
const MARKING = 1;
const STEP = 0.7;
const BENDS = [-0.065, -0.034, -0.017, 0, 0.017, 0.034, 0.065];

/**
 * Линия «куда поедет сеть» для экрана.
 * Сеть отвечает только углом руля, и этот угол целит в точку в нескольких метрах впереди. До неё линия идёт точно по рулю.
 * Дальше руль уже будет другим, поэтому продолжение подбирается по дороге и разметке, которые видит сама сеть.
 */
export class PathGuess {
  private last: Course | null = null;

  reset(): void {
    this.last = null;
  }

  /** steer от -1 до 1, speed и reach: м/с и м. */
  find(view: Float32Array, steer: number, speed: number, reach: number): PathPoint[] {
    const curvature = Math.tan(steer * DEFAULT_VEHICLE.maxSteer) / DEFAULT_VEHICLE.wheelbase / understeer(speed);
    // То же расстояние до точки прицеливания, что у автопилота, у которого сеть училась рулить.
    const aim = 3.5 + Math.abs(speed) * (speed > 15 ? 0.55 : 0.35);
    const length = Math.min(reach, VIEW.ahead - 3);
    const turned = curvature * aim;

    let best: Course = { heading: turned, bend: 0 };
    let least = Infinity;
    for (let i = -14; i <= 14; i++) {
      const heading = turned + i * 0.06;
      for (const bend of BENDS) {
        const course = { heading, bend };
        // Без явной причины линия не отклоняется от руля и не прыгает между кадрами.
        let cost = Math.abs(i) * 0.004 + Math.abs(bend) * 1.5;
        if (this.last) cost += Math.min(Math.abs(heading - this.last.heading), 0.5) * 0.06 + Math.abs(bend - this.last.bend) * 0.8;
        // Оцениваем всегда дальше, чем рисуем: по короткому куску направление дороги не понять.
        cost += offRoad(view, rollout(curvature, aim, course, Math.max(length, 18)));
        if (cost < least) {
          least = cost;
          best = course;
        }
      }
    }
    this.last = best;
    return rollout(curvature, aim, best, length);
  }
}

function rollout(curvature: number, aim: number, { heading, bend }: Course, length: number): PathPoint[] {
  const out: PathPoint[] = [];
  const settle = aim * 0.6;
  let forward = 0;
  let right = 0;
  let angle = 0;
  for (let s = 0; s <= length + 2.2; s += STEP) {
    if (s >= 2.1) out.push({ forward, right, heading: angle });
    const wanted = heading + bend * (s - aim);
    angle += s < aim ? curvature * STEP : (wanted - angle) * (1 - Math.exp(-STEP / settle)) + bend * STEP;
    forward += Math.cos(angle) * STEP;
    right += Math.sin(angle) * STEP;
  }
  return out;
}

/** Насколько линия вылезает с дороги и едет по разметке, от 0 до 1 с небольшим. */
function offRoad(view: Float32Array, path: PathPoint[]): number {
  let sum = 0;
  let count = 0;
  for (const { forward, right, heading } of path) {
    for (const side of [-1.3, 0, 1.3]) {
      const row = Math.floor((VIEW.ahead - forward + Math.sin(heading) * side) / VIEW.cell);
      const col = Math.floor((right + Math.cos(heading) * side + VIEW.side) / VIEW.cell);
      count++;
      if (row < 0 || col < 0 || row >= VIEW.rows || col >= VIEW.cols) {
        sum += 0.3; // за краем картинки сеть ничего не видит
        continue;
      }
      const cell = row * VIEW.cols + col;
      sum += 1 - view[ROAD * CELLS + cell] + 0.5 * view[MARKING * CELLS + cell];
    }
  }
  return sum / Math.max(count, 1);
}
