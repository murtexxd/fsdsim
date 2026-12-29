import type { Simulation } from '../core/simulation.ts';
import type { Action } from '../core/vehicle.ts';
import { byId, setText } from './dom.ts';

/** Приборы внизу экрана. */
export class Hud {
  private readonly speed = byId('speed');
  private readonly gear = byId('gear');
  private readonly steer = byId('steer');
  private readonly throttle = byId('throttle');
  private readonly lateral = byId('lateral');
  private readonly surface = byId('surface');
  private readonly collisions = byId('collisions');
  private readonly pedestrians = byId('pedestrians');
  private readonly reds = byId('reds');
  private readonly time = byId('time');
  private readonly fps = byId('fps');
  private smoothFps = 60;

  countFrame(seconds: number): void {
    if (seconds > 0) this.smoothFps += (1 / seconds - this.smoothFps) * 0.05;
    setText(this.fps, String(Math.round(this.smoothFps)));
  }

  update(sim: Simulation, action: Action): void {
    const { vehicle: v, route } = sim;
    setText(this.speed, String(Math.round(Math.abs(v.speed) * 3.6)));
    setText(this.gear, `${v.gear === 0 ? 'R' : v.gear}, ${(v.rpm / 1000).toFixed(1).replace('.', ',')} тыс. об`);
    setBar(this.steer, v.steer / v.params.maxSteer);
    setBar(this.throttle, action.throttle);
    this.throttle.classList.toggle('negative', action.throttle < 0);
    setText(this.lateral, `${route.lateral.toFixed(1)} м`);
    setText(this.surface, sim.onRoad ? 'дорога' : 'вне дороги');
    this.surface.classList.toggle('warn', !sim.onRoad);
    setText(this.collisions, String(sim.collisions));
    setText(this.pedestrians, String(sim.pedestriansHit));
    setText(this.reds, String(sim.redLights));
    const t = Math.floor(sim.time);
    setText(this.time, `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`);
  }
}

/** Полоска от центра: value в [-1, 1]. */
function setBar(el: HTMLElement, value: number): void {
  el.style.transform = `scaleX(${value.toFixed(3)})`;
}
