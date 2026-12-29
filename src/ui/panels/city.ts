import { button, choice, section, toggle } from '../controls.ts';
import { h } from '../dom.ts';
import type { Panel } from './types.ts';

export const cityPanel: Panel = ({ settings }) => {
  const seed = h('input', { type: 'number', step: '1', ariaLabel: 'Номер города' });
  settings.bind(['citySeed'], () => (seed.value = String(settings.get('citySeed'))));
  seed.addEventListener('change', () => {
    const value = Math.trunc(seed.valueAsNumber);
    if (Number.isSafeInteger(value)) settings.set({ citySeed: value });
    else seed.value = String(settings.get('citySeed'));
  });
  seed.addEventListener('keydown', (e) => e.key === 'Enter' && seed.blur());
  return {
    id: 'city',
    title: 'Город',
    icon: 'city',
    content: [
      section(
        'Какой город',
        h('div', { className: 'row grow' }, seed, button('Случайный', () => settings.set({ citySeed: 1 + Math.floor(Math.random() * 99_999) }))),
        h('p', { className: 'note' }, 'Один и тот же номер всегда даёт один и тот же город.'),
      ),
      section(
        'Как устроен',
        choice(settings, 'citySize', { 7: '7×7', 15: '15×15', 40: '40×40' }, 'Размер, кварталов'),
        choice(settings, 'streets', { curved: 'Разные', grid: 'Ровная сетка' }, 'Улицы'),
        toggle(settings, 'highway', 'Шоссе вокруг города'),
        toggle(settings, 'country', 'Автобан и Landstraßen'),
      ),
      h('p', { className: 'note' }, 'Любое изменение строит город заново.'),
    ],
  };
};
