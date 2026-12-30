import { Rng } from '../core/math.ts';
import { DECISION_STEPS, DT, Simulation, type Place } from '../core/simulation.ts';
import type { Action } from '../core/vehicle.ts';
import { NAV_INPUTS } from '../sensors/navigator.ts';
import { NO_TRAFFIC, type TrafficOptions } from '../traffic/types.ts';
import type { City } from '../world/city.ts';
import { AUTOBAHN } from '../world/country.ts';
import { computeReward, type Outcome } from './reward.ts';

export interface EnvOptions {
  routeLength: number;
  /** Предел решений за эпизод. */
  maxDecisions: number;
  traffic: TrafficOptions;
}

export interface StepResult {
  /** Числовые входы NAV_INPUTS. Общий буфер: скопируй, если нужно сохранить. */
  nav: Float32Array;
  reward: number;
  /** Эпизод закончился сам: авария, съезд, застревание или финиш. */
  terminated: boolean;
  /** Эпизод прерван по лимиту времени. */
  truncated: boolean;
  outcome: Outcome;
}

const OFF_ROUTE = 7;
/** Дольше самого долгого ожидания на светофоре. */
const STUCK_SECONDS = 60;

/** Среда в стиле Gymnasium: reset(seed) и step(action). Кадры камер к ней добавляет браузер. */
export class DrivingEnv {
  readonly options: EnvOptions;
  sim: Simulation;
  private readonly sims: Simulation[];
  private readonly nav = new Float32Array(NAV_INPUTS.length);
  private decisions = 0;
  private slowTime = 0;
  private lastSteer = 0;

  /** Несколько городов нужны, чтобы модель не выучила один наизусть. */
  constructor(cities: City[], options: Partial<EnvOptions> = {}) {
    this.options = { routeLength: 400, maxDecisions: 3000, traffic: NO_TRAFFIC, ...options };
    const { routeLength, traffic } = this.options;
    this.sims = cities.map((c) => new Simulation(c, { endless: false, routeLength, traffic }));
    this.sim = this.sims[0];
  }

  reset(seed: number, place: Place = false): Float32Array {
    this.sim = this.sims[new Rng(seed).int(this.sims.length)];
    this.sim.reset(seed, place);
    this.decisions = 0;
    this.slowTime = 0;
    this.lastSteer = 0;
    return this.sim.navigator.inputs(this.sim.gps, this.nav);
  }

  step(action: Action): StepResult {
    const { sim } = this;
    const startS = sim.route.s;
    const startReds = sim.redLights;
    for (let i = 0; i < DECISION_STEPS && sim.collisions + sim.pedestriansHit === 0; i++) sim.step(action);
    this.decisions++;
    this.slowTime = Math.abs(sim.vehicle.speed) < 0.5 ? this.slowTime + DT * DECISION_STEPS : 0;

    const outcome = this.outcome();
    const reward = computeReward(sim, {
      progress: sim.route.s - startS,
      steerChange: action.steer - this.lastSteer,
      redLights: sim.redLights - startReds,
      outcome,
    });
    this.lastSteer = action.steer;
    return {
      nav: sim.navigator.inputs(sim.gps, this.nav),
      reward,
      terminated: outcome !== 'running' && outcome !== 'timeout',
      truncated: outcome === 'timeout',
      outcome,
    };
  }

  private outcome(): Outcome {
    const { route, collisions, pedestriansHit } = this.sim;
    if (pedestriansHit > 0) return 'pedestrian';
    if (collisions > 0) return 'crash';
    if (route.remaining < 3) return 'finish';
    // На автобане маршрут идёт по правой полосе, а ехать можно по любой.
    const spare = route.strand?.kind === 'autobahn' && route.lateral < 0 ? (AUTOBAHN.lanes - 1) * AUTOBAHN.laneWidth : 0;
    if (route.distance > OFF_ROUTE + spare) return 'off_route';
    if (this.slowTime >= STUCK_SECONDS) return 'stuck';
    return this.decisions >= this.options.maxDecisions ? 'timeout' : 'running';
  }
}
