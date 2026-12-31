import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Simulation } from '../src/core/simulation.ts';
import { ParkingWatch } from '../src/parking/parkingWatch.ts';
import { generateCity } from '../src/world/city.ts';

const DT = 1 / 60;

test('прощание: только когда машина припаркована и постояла, и кончается, как только поехали', () => {
  const sim = new Simulation(generateCity({ seed: 1 }));
  const watch = new ParkingWatch();
  sim.vehicle.speed = 0;
  const wait = (state: 'parked' | 'failed' | null, manual = false) => {
    for (let t = 0; t < 4; t += DT) watch.update(sim, state, manual, DT);
    return watch.farewell !== null;
  };
  assert.equal(wait(null), false, 'стоим на светофоре');
  assert.equal(wait(null, true), false, 'человек просто остановился на дороге');
  assert.equal(wait('failed'), false);
  watch.update(sim, 'parked', false, DT);
  assert.equal(watch.farewell, null, 'не сразу');
  assert.equal(wait('parked'), true);
  sim.vehicle.speed = 1;
  watch.update(sim, 'moving', false, DT);
  assert.equal(watch.farewell, null);
});

test('человек встал на место сам: экран это замечает', () => {
  const sim = new Simulation(generateCity({ seed: 1 }));
  const slot = sim.city.parking.bays.flatMap((b) => b?.slots ?? []).find((s) => !s.car)!;
  sim.vehicle.place(slot.x, slot.y, (slot.dir * Math.PI) / 2);
  const watch = new ParkingWatch();
  for (let t = 0; t < 4; t += DT) watch.update(sim, null, true, DT);
  assert.ok(watch.active && watch.farewell);
});
