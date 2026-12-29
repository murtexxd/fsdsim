import { button, choice, defaultsButton, section, slider } from '../controls.ts';
import { h } from '../dom.ts';
import type { Panel } from './types.ts';

export const trafficPanel: Panel = ({ settings, session }) => {
  const flow = h(
    'div',
    { className: 'nested' },
    slider(settings, 'flowRow', { label: 'Между машинами', format: (v) => `${v} м` }),
    slider(settings, 'flowSpeed', { label: 'Скорость потока', format: (v) => `${v} км/ч` }),
    defaultsButton(settings, 'flowRow', 'flowSpeed'),
  );
  const violations = choice(settings, 'violations', { 0: 'Никогда', 1: 'Редко', 4: 'Часто' }, 'Другие нарушают');
  settings.bind(['traffic'], () => {
    flow.hidden = settings.get('traffic') !== 'slalom';
    violations.hidden = settings.get('traffic') === 'none';
  });
  return {
    id: 'traffic',
    title: 'Трафик',
    icon: 'traffic',
    content: [
      section('Сколько машин и людей', choice(settings, 'traffic', { none: 'Пусто', normal: 'Обычно', heavy: 'Плотно', slalom: 'Для шашек' }), flow, violations),
      section(
        'Поставить машину',
        h(
          'div',
          { className: 'row grow' },
          button('На шоссе', () => session.toHighway()),
          button('На автобан', () => session.toCountry('autobahn')),
          button('На Landstraße', () => session.toCountry('land')),
        ),
      ),
      h('p', { className: 'note' }, 'Смена трафика начинает поездку заново.'),
    ],
  };
};
