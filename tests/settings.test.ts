import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CROWDS } from '../src/traffic/types.ts';
import { CHOICES, DEFAULTS, RANGES, Settings } from '../src/app/settings.ts';

function withStorage(saved: string | null, run: (store: Map<string, string>) => void): void {
  const store = new Map<string, string>(saved === null ? [] : [['neuroracing.settings', saved]]);
  Object.assign(globalThis, { localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) } });
  run(store);
}

test('значения по умолчанию допустимы', () => {
  for (const [key, options] of Object.entries(CHOICES)) assert.ok((options as readonly unknown[]).includes(DEFAULTS[key as keyof typeof CHOICES]), key);
  for (const [key, [min, max]] of Object.entries(RANGES)) {
    const value = DEFAULTS[key as keyof typeof RANGES];
    assert.ok(value >= min && value <= max, key);
  }
});

test('настройки переживают перезагрузку, а испорченные не мешают запуску', () => {
  withStorage(null, () => {
    new Settings().set({ aggression: 0.5, traffic: 'slalom', timeScale: 16, car: 'bmw' });
    const next = new Settings();
    assert.equal(next.get('aggression'), 0.5);
    assert.equal(next.get('traffic'), 'slalom');
    assert.equal(next.get('timeScale'), 1);
    assert.equal(next.get('car'), 'bmw');
  });
  withStorage('{"aggression":7,"traffic":"лоси","car":"трактор","citySize":"7","citySeed":3}', () => {
    const s = new Settings();
    assert.equal(s.get('aggression'), DEFAULTS.aggression);
    assert.equal(s.get('traffic'), DEFAULTS.traffic);
    assert.equal(s.get('car'), DEFAULTS.car);
    assert.equal(s.get('citySize'), DEFAULTS.citySize);
    assert.equal(s.get('citySeed'), 3);
  });
  // Сохранённое прежней версией «Плотно» остаётся плотным.
  withStorage('{"traffic":"heavy"}', () => {
    const s = new Settings();
    assert.equal(s.get('traffic'), 'flow');
    assert.equal(s.get('crowdFar'), CROWDS.heavy.far);
  });
  withStorage('не json', () => assert.equal(new Settings().get('citySeed'), DEFAULTS.citySeed));
});

test('слушатель срабатывает один раз и только на свои настройки', () => {
  withStorage(null, () => {
    const s = new Settings();
    let calls = 0;
    s.on(['aggression', 'ruleBreaking'], () => calls++);
    s.set({ aggression: 1, ruleBreaking: 1 });
    s.set({ aggression: 1 });
    s.set({ citySeed: 9 });
    assert.equal(calls, 1);
    s.reset('aggression', 'ruleBreaking');
    assert.equal(calls, 2);
  });
});
