import { clamp } from '../core/math.ts';
import { DT, type Simulation } from '../core/simulation.ts';
import { understeer, type Action } from '../core/vehicle.ts';
import type { Controller } from './controller.ts';

/** WASD или стрелки, пробел тормозит, Shift это ручник. Коды клавиш не зависят от раскладки. */
export class KeyboardController implements Controller {
  readonly everySteps = 1;
  private readonly down = new Set<string>();
  private wheel = 0;

  constructor(target: Window) {
    target.addEventListener('keydown', (e) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.code.startsWith('Arrow') || e.code === 'Space') e.preventDefault();
      this.down.add(e.code);
    });
    target.addEventListener('keyup', (e) => this.down.delete(e.code));
    target.addEventListener('blur', () => this.down.clear());
  }

  /** Человек нажал педаль или руль (для перехвата управления у автопилота). */
  get active(): boolean {
    const a = this.act();
    return a.steer !== 0 || a.throttle !== 0;
  }

  reset(): void {
    this.wheel = 0;
  }

  act(sim?: Simulation): Action {
    const k = this.down;
    const steer = +(k.has('KeyD') || k.has('ArrowRight')) - +(k.has('KeyA') || k.has('ArrowLeft'));
    let throttle = +(k.has('KeyW') || k.has('ArrowUp')) - +(k.has('KeyS') || k.has('ArrowDown'));
    // Пробел только тормозит и не включает задний ход.
    if (k.has('Space')) throttle = sim ? -Math.sign(Math.round(sim.vehicle.speed * 5)) : -1;
    const handbrake = k.has('ShiftLeft') || k.has('ShiftRight');
    if (!sim) return { steer, throttle, handbrake };
    // Клавиша это не руль: на скорости полный поворот сорвал бы машину в снос. Крутит плавно и не дальше предела шин.
    const { speed, params } = sim.vehicle;
    const most = Math.min((Math.atan((params.wheelbase * 9) / Math.max(speed * speed, 1)) * understeer(speed) * 1.15) / params.maxSteer, 1);
    const wanted = steer * (handbrake ? 1 : most);
    const pace = (steer === 0 ? 6 : 3.5) * DT * Math.max(most, 0.12);
    this.wheel += clamp(wanted - this.wheel, -pace, pace);
    return { steer: this.wheel, throttle, handbrake };
  }
}
