/** Скорость симуляции без графики в одном потоке, для городов разного размера. */
import { Autopilot } from '../src/control/autopilot.ts';
import { DECISION_STEPS, DT } from '../src/core/simulation.ts';
import { DrivingEnv } from '../src/env/drivingEnv.ts';
import { generateCity } from '../src/world/city.ts';

for (const size of [7, 20, 50]) {
  const city = generateCity({ size });
  const env = new DrivingEnv([city]);
  const pilot = new Autopilot();
  let seed = 0;
  let steps = 0;
  env.reset(seed);
  const started = performance.now();
  while (performance.now() - started < 2000) {
    const r = env.step(pilot.act(env.sim));
    steps++;
    if (r.terminated || r.truncated) {
      env.reset(++seed);
      pilot.reset();
    }
  }
  const perSecond = steps / ((performance.now() - started) / 1000);
  const speedup = Math.round(perSecond * DECISION_STEPS * DT);
  console.log(
    `город ${size}x${size} (${city.obstacles.length} объектов): ` +
      `${Math.round(perSecond).toLocaleString('ru')} решений/с, в ${speedup.toLocaleString('ru')} раз быстрее реального времени`,
  );
}
