import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DT } from '../src/core/simulation.ts';
import { DEFAULT_VEHICLE, OWN_VEHICLE, Vehicle, type Action } from '../src/core/vehicle.ts';

function run(v: Vehicle, seconds: number, action: Action | ((t: number) => Action), onRoad = true): void {
  for (let i = 0; i < seconds / DT; i++) v.step(typeof action === 'function' ? action(i * DT) : action, onRoad, DT);
}

/** Держит скорость и угол колёс. */
function cruise(v: Vehicle, speed: number, steer: number) {
  return () => ({ steer, throttle: (speed - v.speed) * 0.5 });
}

test('физика: разгон, торможение и максимальная скорость как у обычной легковой', () => {
  const v = new Vehicle();
  let time = 0;
  let gears = 0;
  while (v.speed < 100 / 3.6 && time < 30) {
    run(v, DT, { steer: 0, throttle: 1 });
    gears = Math.max(gears, v.gear);
    time += DT;
  }
  assert.ok(time > 7 && time < 13, `до сотни ${time.toFixed(1)} с`);
  assert.ok(gears >= 2);
  const from = v.x;
  while (v.speed > 0) run(v, DT, { steer: 0, throttle: -1 });
  assert.ok(v.x - from > 36 && v.x - from < 50, `тормозной путь со 100 км/ч ${(v.x - from).toFixed(0)} м`);
  run(v, 90, { steer: 0, throttle: 1 });
  assert.ok(v.speed * 3.6 > 165 && v.speed * 3.6 < 225, `максимум ${(v.speed * 3.6).toFixed(0)} км/ч`);
  console.log(`0-100 за ${time.toFixed(1)} с, максимум ${(v.speed * 3.6).toFixed(0)} км/ч`);
});

test('физика: наша машина быстрее остальных, но тормозит и поворачивает так же', () => {
  const sprint = (v: Vehicle) => {
    let time = 0;
    for (; v.speed < 100 / 3.6; time += DT) run(v, DT, { steer: 0, throttle: 1 });
    return time;
  };
  const own = new Vehicle(OWN_VEHICLE);
  const time = sprint(own);
  assert.ok(time > 6 && time < sprint(new Vehicle()) - 1.2, `до сотни ${time.toFixed(1)} с`);
  run(own, 90, { steer: 0, throttle: 1 });
  assert.ok(own.speed * 3.6 > 230 && own.speed * 3.6 < 255, `максимум ${(own.speed * 3.6).toFixed(0)} км/ч`);
  console.log(`наша: 0-100 за ${time.toFixed(1)} с, максимум ${(own.speed * 3.6).toFixed(0)} км/ч`);
  for (const key of ['length', 'width', 'wheelbase', 'gripRoad', 'mass'] as const) assert.equal(OWN_VEHICLE[key], DEFAULT_VEHICLE[key]);
});

test('физика: в повороте держит не больше предела шин и на пределе сносит наружу', () => {
  for (const steer of [0.1, 0.4, 1]) {
    const v = new Vehicle();
    v.speed = 20;
    run(v, 4, cruise(v, 20, steer));
    const lateral = Math.abs(v.speed * v.yawRate) / 9.81;
    assert.ok(lateral < 1.02, `перегрузка ${lateral.toFixed(2)}`);
    if (steer < 0.2) continue;
    // Руль до упора за пределом шин: сцепления меньше, чем при умеренном повороте.
    assert.ok(lateral > (steer < 1 ? 0.75 : 0.5), `поворачивает слишком слабо, ${lateral.toFixed(2)}`);
    assert.ok(Math.abs(Math.atan2(v.slide, v.speed)) < 0.2, 'развернуло без ручника');
  }
});

test('физика: на небольшой скорости едет точно по повёрнутым колёсам', () => {
  const v = new Vehicle();
  v.speed = 2;
  run(v, 1, cruise(v, 2, 0.5));
  const expected = (v.speed * Math.tan(v.steer)) / v.params.wheelbase;
  assert.ok(Math.abs(v.yawRate - expected) < 0.01);
  // И на обычной городской скорости почти так же.
  const c = new Vehicle();
  c.speed = 10;
  run(c, 3, cruise(c, 10, 0.12));
  const ideal = (c.speed * Math.tan(c.steer)) / c.params.wheelbase;
  assert.ok(c.yawRate / ideal > 0.85 && c.yawRate / ideal < 1.1, `доля ${c.yawRate / ideal}`);
});

test('физика: ручник срывает в занос, на траве тормозит хуже', () => {
  const v = new Vehicle();
  v.speed = 16;
  let most = 0;
  run(v, 0.4, { steer: 0.6, throttle: 0 });
  for (let i = 0; i < 90; i++) {
    v.step({ steer: 0.6, throttle: 0, handbrake: true }, true, DT);
    most = Math.max(most, Math.abs(Math.atan2(v.slide, Math.max(v.speed, 1))));
  }
  assert.ok(most > 0.35, `занос всего ${most.toFixed(2)} рад`);
  const stop = (onRoad: boolean) => {
    const c = new Vehicle();
    c.speed = 20;
    while (c.speed > 0) c.step({ steer: 0, throttle: -1 }, onRoad, DT);
    return c.x;
  };
  assert.ok(stop(false) > stop(true) * 1.4);
});

test('физика: стоит на месте без команд, числа не разлетаются', () => {
  const v = new Vehicle();
  run(v, 5, { steer: 1, throttle: 0 });
  assert.equal(v.speed, 0);
  assert.ok(Math.hypot(v.x, v.y) < 1e-6);
  run(v, 60, (t) => ({ steer: Math.sin(t * 3), throttle: Math.cos(t * 1.7), handbrake: Math.sin(t) > 0.8 }));
  for (const n of [v.x, v.y, v.heading, v.speed, v.slide, v.yawRate]) assert.ok(Number.isFinite(n));
  assert.ok(Math.abs(v.yawRate) < 6);
});
