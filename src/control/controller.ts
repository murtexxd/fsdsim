import type { Simulation } from '../core/simulation.ts';
import { clamp } from '../core/math.ts';
import type { Action } from '../core/vehicle.ts';

/** Водитель, который отвечает сразу. Нейросеть устроена иначе, см. src/neural/neuralDriver.ts. */
export interface Controller {
  /** Раз в сколько шагов физики спрашивать новое решение. */
  readonly everySteps: number;
  /** Вызывается при сбросе симуляции и смене водителя. */
  reset(): void;
  act(sim: Simulation): Action;
}

/** Газ или тормоз, чтобы держать нужную скорость, без случайного заднего хода. */
export function throttleFor(target: number, speed: number): number {
  if (target < 0.4 && Math.abs(speed) < 0.4) return 0;
  return clamp((target - speed) * 0.5, -1, 1);
}
