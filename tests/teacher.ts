import assert from 'node:assert/strict';
import { Autopilot } from '../src/control/autopilot.ts';
import { DrivingEnv } from '../src/env/drivingEnv.ts';
import { DEFAULT_TRAFFIC } from '../src/traffic/types.ts';
import { generateCity } from '../src/world/city.ts';

/** 60 поездок учителя в трафике. Два теста лежат в разных файлах, чтобы идти параллельно. */
export function checkTeacher(violations: number, mustFinish: number): void {
  const env = new DrivingEnv([1, 2, 3, 4].map((seed) => generateCity({ seed })), { traffic: { ...DEFAULT_TRAFFIC, violations } });
  const outcomes: Record<string, number> = {};
  let reds = 0;
  for (let seed = 0; seed < 60; seed++) {
    const pilot = new Autopilot();
    env.reset(seed);
    let r = env.step(pilot.act(env.sim));
    while (!r.terminated && !r.truncated) r = env.step(pilot.act(env.sim));
    outcomes[r.outcome] = (outcomes[r.outcome] ?? 0) + 1;
    reds += env.sim.redLights;
  }
  assert.ok((outcomes.finish ?? 0) >= mustFinish, JSON.stringify(outcomes));
  assert.equal(reds, 0);
}
