import { NAV_INPUTS } from '../sensors/navigator.ts';
import type { Inputs } from './inference.ts';

export interface Reading {
  label: string;
  /** Что это значит для человека. */
  text: string;
  /** Те самые числа, которые получает сеть. */
  raw: string;
}

type NavInput = (typeof NAV_INPUTS)[number];

const angle = (sin: number, cos: number): string => {
  const degrees = Math.round((Math.atan2(sin, cos) * 180) / Math.PI);
  return degrees === 0 ? 'ровно' : `${Math.abs(degrees)}° ${degrees > 0 ? 'правее' : 'левее'}`;
};

const percent = (share: number) => `${Math.round(share * 100)}%`;

/** Все числовые входы сети словами. Считает только из самих входов, поэтому покажет ровно то, что получила сеть. */
export function readInputs(inputs: Inputs): Reading[] {
  const at = (name: NavInput) => inputs.nav.data[NAV_INPUTS.indexOf(name)];
  const raw = (...names: NavInput[]) => numbers(names.map(at));
  const [aggression, violations, left] = inputs.style.data;
  const distance = at('distance_to_turn');
  return [
    { label: 'Скорость', text: `${Math.round(at('gps_speed') * 15 * 3.6)} км/ч`, raw: raw('gps_speed') },
    {
      label: 'Поворот',
      text: at('turn_right') ? 'направо' : at('turn_left') ? 'налево' : at('turn_straight') ? 'прямо' : 'разворот',
      raw: raw('turn_straight', 'turn_right', 'turn_left'),
    },
    // Вход обрезан сверху: дальше 72 м сеть расстояния не знает.
    { label: 'До перекрёстка', text: distance > 1.199 ? '> 72 м' : `${Math.round(distance * 60)} м`, raw: raw('distance_to_turn') },
    { label: 'Курс к дороге', text: angle(at('course_vs_road_sin'), at('course_vs_road_cos')), raw: raw('course_vs_road_sin', 'course_vs_road_cos') },
    { label: 'К следующей', text: angle(at('course_vs_next_sin'), at('course_vs_next_cos')), raw: raw('course_vs_next_sin', 'course_vs_next_cos') },
    { label: 'Сигнал GPS', text: at('gps_fix') ? 'есть' : 'нет', raw: raw('gps_fix') },
    { label: 'Агрессивность', text: percent(aggression), raw: numbers([aggression]) },
    { label: 'Нарушения', text: percent(violations), raw: numbers([violations]) },
    { label: 'Своя полоса', text: left ? 'левая' : 'правая', raw: numbers([left]) },
  ];
}

function numbers(values: number[]): string {
  return values.map((v) => (Number.isInteger(v) ? String(v) : v.toFixed(2))).join('  ');
}
