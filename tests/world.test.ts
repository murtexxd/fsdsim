import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Rng } from '../src/core/math.ts';
import { generateCity } from '../src/world/city.ts';
import { Route } from '../src/world/route.ts';

test('один seed даёт один и тот же город, разные seed разные', () => {
  assert.deepEqual(generateCity({ seed: 5 }).obstacles, generateCity({ seed: 5 }).obstacles);
  assert.notDeepEqual(generateCity({ seed: 5 }).obstacles, generateCity({ seed: 6 }).obstacles);
});

test('дороги связны, тупиков нет, часть дорог убрана', () => {
  for (let seed = 0; seed < 30; seed++) {
    const { roads } = generateCity({ seed });
    assert.ok(roads.isConnected());
    let links = 0;
    for (let n = 0; n < roads.nodeCount; n++) {
      assert.ok(roads.degree(n) >= 2);
      links += roads.degree(n);
    }
    assert.ok(links / 2 < 2 * 8 * 7);
  }
});

test('здания и деревья не стоят на дороге', () => {
  for (let seed = 0; seed < 10; seed++) {
    const { obstacles, roads } = generateCity({ seed });
    for (const o of obstacles) {
      if (o.kind === 'wall') continue;
      for (const x of [o.minX, o.maxX]) for (const y of [o.minY, o.maxY]) assert.ok(!roads.isOnRoad(x, y));
    }
  }
});

test('луч через сетку совпадает с полным перебором', () => {
  const { grid, obstacles, min, max } = generateCity({ seed: 3 });
  const rng = new Rng(1);
  for (let i = 0; i < 3000; i++) {
    const x = rng.range(min + 1, max - 1);
    const y = rng.range(min + 1, max - 1);
    const a = i % 10 === 0 ? (rng.int(4) * Math.PI) / 2 : rng.range(0, Math.PI * 2);
    const dx = Math.cos(a);
    const dy = Math.sin(a);
    let expected = 80;
    for (const o of obstacles) {
      const tx = [(o.minX - x) / dx, (o.maxX - x) / dx];
      const ty = [(o.minY - y) / dy, (o.maxY - y) / dy];
      const near = Math.max(Math.min(...tx), Math.min(...ty), 0);
      const far = Math.min(Math.max(...tx), Math.max(...ty));
      if (far >= near) expected = Math.min(expected, near);
    }
    assert.ok(Math.abs(grid.raycast(x, y, dx, dy, 80) - expected) < 1e-3);
  }
});

test('маршрут непрерывен и целиком лежит на дороге', () => {
  for (let seed = 0; seed < 20; seed++) {
    const { roads } = generateCity({ seed });
    const rng = new Rng(seed);
    const lane = [0, 1, 2, 3].find((d) => roads.hasRoad(0, d))!;
    const route = new Route(roads, lane, 12);
    for (let i = 0; i < 5; i++) route.extendRandom(rng);
    const a = { x: 0, y: 0 };
    const b = { x: 0, y: 0 };
    for (let s = 0; s < route.length - 1; s++) {
      route.pointAt(s, a);
      route.pointAt(s + 1, b);
      assert.ok(roads.isOnRoad(a.x, a.y));
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      assert.ok(d > 0.9 && d < 1.01, `шаг ${d}`);
    }
  }
});
