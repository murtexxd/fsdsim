import assert from 'node:assert/strict';
import { test } from 'node:test';
import { throttleFor } from '../src/control/controller.ts';
import { DEFAULT_VEHICLE, Vehicle } from '../src/core/vehicle.ts';
import { KeepDistance, yieldToCars, yieldToPeople } from '../src/neural/keepDistance.ts';

/** Едем за машиной; место приходит с шагом в клетку, как у сети, и иногда пропадает. Возвращает наименьший просвет и скорость в конце. */
function follow(start: number, from: number, leadSpeed: number, right = 1.5) {
  const me = new Vehicle();
  me.place(0, 0, 0);
  me.speed = start;
  const keep = new KeepDistance();
  let lead = from;
  let closest = Infinity;
  for (let i = 0; i < 200; i++) {
    const forward = Math.round((lead - me.x) * 2) / 2;
    const cars = forward < 38 && i % 7 !== 3 ? [{ forward, right, angle: 0, length: 4.2, width: 1.8 }] : [];
    const target = Math.min(25, keep.limit(cars, me.speed, 0, i / 10));
    const action = { steer: 0, throttle: throttleFor(target, me.speed) };
    for (let k = 0; k < 6; k++) me.step(action, true, 1 / 60);
    lead += leadSpeed / 10;
    closest = Math.min(closest, lead - me.x - DEFAULT_VEHICLE.length);
  }
  return { closest, speed: me.speed };
}

test('страховка: не въезжает в медленную машину впереди и держится за ней', () => {
  for (const [start, from, lead] of [[24, 40, 17], [24, 20, 17], [25, 40, 10], [20, 25, 14]]) {
    const { closest, speed } = follow(start, from, lead);
    assert.ok(closest > 1, `${start} за ${lead}: просвет ${closest.toFixed(1)} м`);
    assert.ok(Math.abs(speed - lead) < 2, `${start} за ${lead}: едет ${speed.toFixed(1)}`);
  }
});

test('страховка: не мешает обгонять по соседней полосе и ездить по городу', () => {
  assert.ok(follow(24, 40, 17, 4).speed > 23);
  const keep = new KeepDistance();
  assert.equal(keep.limit([{ forward: 8, right: 3.5, angle: 0, length: 4, width: 2 }], 10, 0, 0), Infinity);
  assert.ok(keep.limit([{ forward: 16, right: 0, angle: 0, length: 4, width: 2 }], 10, 0, 0) > 10);
  // В стоящую впереди машину не въедет, даже если сеть хочет ехать.
  assert.equal(keep.limit([{ forward: 5, right: 0.3, angle: 0, length: 4, width: 2 }], 3, 0, 0), 0);
});

test('страховка: останавливается перед человеком на пути и не ждёт тех, кто на тротуаре', () => {
  const person = (forward: number, right: number) => [{ forward, right, angle: 0, length: 1.5, width: 1.2 }];
  assert.equal(yieldToPeople(person(3.5, 1), 2, 0), 0);
  assert.ok(yieldToPeople(person(9, 0), 8, 0) < 7);
  assert.equal(yieldToPeople(person(9, 3.5), 8, 0), Infinity);
  assert.equal(yieldToPeople(person(-5, 0), 8, 0), Infinity);
});

test('страховка: пропускает машину, которая едет наперерез, и не ждёт ту, что уже проехала', () => {
  const car = (forward: number, right: number, speedRight: number, angle = Math.PI / 2) =>
    ({ forward, right, angle, length: 4.2, width: 1.8, score: 1, speedForward: 0, speedRight }) as never;
  assert.equal(yieldToCars([car(6, -8, 5)], 0, 0), 0);
  assert.equal(yieldToCars([car(6, 6, 5)], 3, 0), Infinity);
  // Стоящая поперёк машина и встречная на своей полосе не мешают.
  assert.equal(yieldToCars([car(6, -5, 0)], 3, 0), Infinity);
  assert.equal(yieldToCars([car(12, -4, 0, Math.PI)], 8, 0), Infinity);
});
