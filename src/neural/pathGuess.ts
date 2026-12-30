import { DEFAULT_VEHICLE, understeer } from '../core/vehicle.ts';
import { FAR, VIEW } from '../sensors/viewGrid.ts';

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
/** На скорости дорога изгибается плавно, поэтому перебираем в столько раз более пологие варианты, а сверяемся с дорогой намного дальше. */
const FAST = { speed: 20, gentler: 1 / 16, turn: 0.012, look: 75 };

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
  find(view: Float32Array, steer: number, speed: number, reach: number, far: Float32Array | null = null): PathPoint[] {
    const curvature = Math.tan(steer * DEFAULT_VEHICLE.maxSteer) / DEFAULT_VEHICLE.wheelbase / understeer(speed);
    // То же расстояние до точки прицеливания, что у автопилота, у которого сеть училась рулить.
    const aim = 3.5 + Math.abs(speed) * (speed > 15 ? 0.55 : 0.35);
    const fast = far !== null && speed > FAST.speed;
    const length = Math.min(reach, (fast ? FAR.ahead : VIEW.ahead) - 3);
    const turned = curvature * aim;

    let best: Course = { heading: turned, bend: 0 };
    let least = Infinity;
    for (let i = -14; i <= 14; i++) {
      const heading = turned + i * (fast ? FAST.turn : 0.06);
      for (const sharp of BENDS) {
        const bend = sharp * (fast ? FAST.gentler : 1);
        const course = { heading, bend };
        // Без явной причины линия не отклоняется от руля и не прыгает между кадрами.
        let cost = Math.abs(i) * 0.004 + Math.abs(bend) * 1.5;
        if (this.last) cost += Math.min(Math.abs(heading - this.last.heading), 0.5) * 0.06 + Math.abs(bend - this.last.bend) * 0.8;
        // Оцениваем всегда дальше, чем рисуем: по короткому куску направление дороги не понять.
        cost += offRoad(view, rollout(curvature, aim, course, Math.max(length, fast ? FAST.look : 18), fast ? STEP * 3 : STEP), fast ? far : null);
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

function rollout(curvature: number, aim: number, { heading, bend }: Course, length: number, step = STEP): PathPoint[] {
  const out: PathPoint[] = [];
  const settle = aim * 0.6;
  let forward = 0;
  let right = 0;
  let angle = 0;
  for (let s = 0; s <= length + 2.2; s += step) {
    if (s >= 2.1) out.push({ forward, right, heading: angle });
    const wanted = heading + bend * (s - aim);
    angle += s < aim ? curvature * step : (wanted - angle) * (1 - Math.exp(-step / settle)) + bend * step;
    forward += Math.cos(angle) * step;
    right += Math.sin(angle) * step;
  }
  return out;
}

/** Насколько линия вылезает с дороги и едет по разметке, от 0 до 1 с небольшим. */
function offRoad(view: Float32Array, path: PathPoint[], far: Float32Array | null): number {
  let sum = 0;
  let count = 0;
  for (const { forward, right, heading } of path) {
    for (const side of [-1.3, 0, 1.3]) {
      const row = Math.floor((VIEW.ahead - forward + Math.sin(heading) * side) / VIEW.cell);
      const col = Math.floor((right + Math.cos(heading) * side + VIEW.side) / VIEW.cell);
      count++;
      if (row < 0 || col < 0 || row >= VIEW.rows || col >= VIEW.cols) {
        const y = Math.floor((FAR.ahead - forward + Math.sin(heading) * side) / FAR.cell);
        const x = Math.floor((right + Math.cos(heading) * side + FAR.side) / FAR.cell);
        if (far && y >= 0 && x >= 0 && y < FAR.rows && x < FAR.cols) {
          const i = y * FAR.cols + x;
          sum += 1 - far[i] + 0.5 * far[FAR.rows * FAR.cols + i];
          continue;
        }
        sum += 0.3; // за краем картинки сеть ничего не видит
        continue;
      }
      const cell = row * VIEW.cols + col;
      sum += 1 - view[ROAD * CELLS + cell] + 0.5 * view[MARKING * CELLS + cell];
    }
  }
  return sum / Math.max(count, 1);
}
