import assert from 'node:assert/strict';
import test from 'node:test';
import { readInputs } from '../src/neural/inputReadings.ts';

const read = (nav: number[], style = [0, 0, 0]) =>
  Object.fromEntries(
    readInputs({ nav: { data: Float32Array.from(nav), dims: [1, 10] }, style: { data: Float32Array.from(style), dims: [1, 3] } }).map((r) => [r.label, r]),
  );

test('входы сети: числа переводятся в понятные слова', () => {
  const r = read([10 / 15, 0, 1, 0, 0.5, Math.sin(0.1), Math.cos(0.1), -1, 0, 1], [0.25, 0, 1]);
  assert.equal(r['Скорость'].text, '36 км/ч');
  assert.equal(r['Поворот'].text, 'направо');
  assert.equal(r['Поворот'].raw, '0  1  0');
  assert.equal(r['До перекрёстка'].text, '30 м');
  assert.equal(r['Курс к дороге'].text, '6° правее');
  assert.equal(r['К следующей'].text, '90° левее');
  assert.equal(r['Сигнал GPS'].text, 'есть');
  assert.equal(r['Агрессивность'].text, '25%');
  assert.equal(r['Своя полоса'].text, 'левая');
});

test('входы сети: дальний перекрёсток и пропавший GPS', () => {
  const r = read([0, 1, 0, 0, 1.2, 0, 1, 0, 1, 0]);
  assert.equal(r['До перекрёстка'].text, '> 72 м');
  assert.equal(r['Курс к дороге'].text, 'ровно');
  assert.equal(r['Сигнал GPS'].text, 'нет');
});
