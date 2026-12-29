import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cutInLimit, moveAt, planWeave, type FlowCar, type Move } from '../src/control/weaver.ts';

const car = (x: number, left: boolean, speed: number): FlowCar => ({ x, y: left ? -4 : 0, speed, drift: 0 });
const plan = (others: FlowCar[], room = Infinity) => planWeave({ me: car(0, false, 25), others, wanted: 33, left: false, room, rate: 4, gap: 0.8 });

test('шашки: ныряет в просвет мимо медленной машины', () => {
  const weave = plan([car(22, false, 18)]);
  assert.equal(weave.state, 'go');
  assert.ok(weave.left && weave.safe);
  // Путь на экране обходит эту машину сбоку.
  const beside = weave.path.filter((p) => Math.abs(p.x - 22) < 4);
  assert.ok(beside.length > 0 && beside.every((p) => p.y < -2));
});

test('шашки: не лезет туда, где стоит сосед, и показывает это', () => {
  const weave = plan([car(14, false, 18), car(1, true, 18), car(-8, true, 18), car(9, true, 18), car(17, true, 18), car(25, true, 18), car(33, true, 18)]);
  assert.equal(weave.left, false);
  assert.notEqual(weave.state, 'go');
});

test('шашки: пропускает быструю машину сзади и не дёргается на пустой дороге', () => {
  assert.equal(plan([car(22, false, 18), car(-9, true, 33)]).left, false);
  assert.equal(plan([car(80, true, 30)]).state, 'cruise');
});

test('шашки: перед съездом влево не уходит', () => {
  assert.equal(plan([car(22, false, 18)], 20).left, false);
});

test('шашки: нарисованный путь не проходит сквозь машины', () => {
  let drawn = 0;
  for (let i = 0; i < 400; i++) {
    const r = (k: number) => Math.abs(Math.sin(i * 12.9898 + k * 78.233) * 43758.5453) % 1;
    const others = [0, 1, 2, 3].map((k) => car((k < 2 ? 9 : 28) + r(k) * 12, k % 2 === 0, 16 + r(k + 9) * 8));
    const weave = plan(others);
    if (weave.state !== 'go' && weave.state !== 'wait') continue;
    drawn++;
    for (const p of weave.path) assert.ok(!others.some((o) => Math.abs(o.x - p.x) < 2 && Math.abs(o.y - p.y) < 1.2), `вариант ${i}`);
  }
  assert.ok(drawn > 50, `${drawn}`);
});

test('шашки: пропускает того, кто подрезает', () => {
  const me = car(0, false, 7);
  assert.ok(cutInLimit(me, [{ x: 4, y: -3.4, speed: 6, drift: 1 }]) < 4);
  assert.equal(cutInLimit(me, [car(4, true, 6)]), Infinity);
  assert.equal(cutInLimit(me, [{ x: -5, y: -3.4, speed: 6, drift: 1 }]), Infinity);
});

test('шашки: сбоку свободно, значит не пишет «занято»', () => {
  // Сосед уже позади, впереди медленная машина, в другой полосе просвет.
  assert.equal(plan([car(16, false, 14), car(-20, true, 14), car(40, true, 14)]).state, 'go');
});

test('шашки: видит медленную машину издалека и перестраивается сразу, без тормозов', () => {
  const weave = plan([car(60, false, 15)]);
  assert.equal(weave.state, 'go');
  assert.ok(weave.move?.toLeft);
  assert.ok(weave.accel > -0.5, `${weave.accel}`);
});

test('шашки: собирает несколько перестроений в одну цепочку', () => {
  const weave = plan([car(26, false, 15), car(50, true, 15), car(74, false, 15), car(98, true, 15)]);
  assert.ok(weave.safe);
  assert.ok(weave.chain >= 3, `${weave.chain}`);
  assert.ok(weave.accel > -2, `${weave.accel}`);
});

test('шашки: перестроение начинается и заканчивается без рывка', () => {
  const move: Move = { toLeft: true, y: 0, drift: 0, push: 0, time: 2.2, passed: 0 };
  assert.deepEqual(moveAt(move, 2.2), { y: -4, drift: 0, push: 0 });
  let last = moveAt(move, 0);
  for (let t = 0.05; t < 2.3; t += 0.05) {
    const now = moveAt(move, t);
    assert.ok(now.y <= last.y + 1e-9, 'идёт только в одну сторону');
    assert.ok(Math.abs(now.push - last.push) < 1.3, `рывок на ${t}`);
    last = now;
  }
});
