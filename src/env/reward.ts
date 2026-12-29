import type { Simulation } from '../core/simulation.ts';

/** Веса награды. Меняй их здесь, не трогая среду. */
export const REWARD = {
  progress: 0.1,
  lateral: 0.02,
  offRoad: 0.1,
  overspeed: 0.05,
  steerChange: 0.05,
  redLight: 5,
  crash: 10,
  /** Наезд на человека хуже любой другой аварии. */
  pedestrian: 50,
  finish: 10,
  speedLimit: 12,
};

export type Outcome = 'running' | 'crash' | 'pedestrian' | 'off_route' | 'stuck' | 'finish' | 'timeout';

export interface StepFacts {
  /** Сколько метров маршрута пройдено. */
  progress: number;
  steerChange: number;
  redLights: number;
  outcome: Outcome;
}

/** Награда за одно решение. */
export function computeReward(sim: Simulation, facts: StepFacts): number {
  const { outcome } = facts;
  let r = REWARD.progress * facts.progress;
  r -= REWARD.lateral * Math.abs(sim.route.lateral);
  r -= REWARD.offRoad * sim.cornersOffRoad();
  r -= REWARD.overspeed * Math.max(sim.vehicle.speed - REWARD.speedLimit, 0);
  r -= REWARD.steerChange * Math.abs(facts.steerChange);
  r -= REWARD.redLight * facts.redLights;
  if (outcome === 'crash' || outcome === 'off_route' || outcome === 'stuck') r -= REWARD.crash;
  if (outcome === 'pedestrian') r -= REWARD.pedestrian;
  if (outcome === 'finish') r += REWARD.finish;
  return r;
}
