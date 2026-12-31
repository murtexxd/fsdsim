import { wrapAngle } from '../core/math.ts';
import type { Simulation } from '../core/simulation.ts';
import type { ParkingState } from './parkingAssist.ts';

/** Сколько секунд постоять на месте, чтобы камера показала машину. */
const REST = 2.5;
/** Под каким углом от носа камера прощается, рад. */
const FACE = 0.6;
/** Вручную паркуются медленно, рядом с местом и с повёрнутым рулём. */
const MANUAL = { near: 8, speed: 3.5, steer: 0.25, leave: 5 };

/** Откуда показать машину: angle это угол от носа вправо, рад; clear: сколько там свободно, м. */
export interface Farewell {
  angle: number;
  clear: number;
}

/** Замечает, что машина паркуется или уже стоит на месте. Нужно только камерам экрана и 3D. */
export class ParkingWatch {
  /** Маневрируем у места: автопарковка или человек. */
  active = false;
  farewell: Farewell | null = null;
  private rest = 0;

  /** state: что делает автопарковка, или null, если ведёт не она. manual: за рулём человек. dt: с. */
  update(sim: Simulation, state: ParkingState | null, manual: boolean, dt: number): void {
    const v = sim.vehicle;
    let parked = state === 'parked';
    if (state) this.active = state !== 'idle' && state !== 'left';
    else if (manual) {
      const speed = Math.abs(v.speed);
      let near = Infinity;
      for (const bay of sim.city.parking.near(v.x, v.y, MANUAL.near)) {
        for (const slot of bay.slots) {
          if (slot.car) continue;
          const dx = slot.x - v.x;
          const dy = slot.y - v.y;
          near = Math.min(near, Math.hypot(dx, dy));
          const dir = (slot.dir * Math.PI) / 2;
          const along = Math.abs(dx * Math.cos(dir) + dy * Math.sin(dir));
          const across = Math.abs(dy * Math.cos(dir) - dx * Math.sin(dir));
          if (along < 1.1 && across < 0.7 && Math.abs(Math.sin(wrapAngle(v.heading - dir))) < 0.25) parked = true;
        }
      }
      if (parked) this.active = true;
      else if (speed > MANUAL.leave || near > MANUAL.near) this.active = false;
      else if (speed > 0.2 && speed < MANUAL.speed && Math.abs(v.steer) > MANUAL.steer) this.active = true;
    } else this.active = false;

    this.rest = parked && Math.abs(v.speed) < 0.05 ? this.rest + dt : 0;
    if (this.rest < REST) this.farewell = null;
    else this.farewell ??= bestSide(sim);
  }
}

/** Камера встаёт с той стороны от носа, где просторнее: соседняя машина не должна заслонять нашу. */
function bestSide({ vehicle: v, city }: Simulation): Farewell {
  const free = (angle: number) => city.grid.raycast(v.x, v.y, Math.cos(v.heading + angle), Math.sin(v.heading + angle), 12);
  const [left, right] = [-1, 1].map((side) => ({ angle: side * FACE, clear: free(side * FACE), room: free(side * FACE) + free(side * 1) + free(side * 1.4) }));
  const { angle, clear } = left.room >= right.room ? left : right;
  return { angle, clear };
}
