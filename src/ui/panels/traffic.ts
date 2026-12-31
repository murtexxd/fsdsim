import type { Values } from '../../app/settings.ts';
import { CROWDS } from '../../traffic/types.ts';
import { button, choice, defaultsButton, section, segmented, slider } from '../controls.ts';
import { h } from '../dom.ts';
import type { Panel } from './types.ts';

type Crowd = Pick<Values, 'crowdCity' | 'crowdFar' | 'crowdPeople'>;

const crowd = ({ cars, far, pedestrians }: (typeof CROWDS)[keyof typeof CROWDS]): Crowd => ({ crowdCity: cars, crowdFar: far, crowdPeople: pedestrians });
const percent = (v: number) => `${v}%`;

export const trafficPanel: Panel = ({ settings, session }) => {
  const presets: { value: Crowd | 'slalom'; label: string }[] = [
    { value: crowd(CROWDS.none), label: 'Пусто' },
    { value: crowd(CROWDS.normal), label: 'Обычно' },
    { value: crowd(CROWDS.heavy), label: 'Плотно' },
    { value: crowd(CROWDS.rush), label: 'Час пик' },
    { value: 'slalom', label: 'Для шашек' },
  ];
  const kinds = segmented(presets, (value) => settings.set(value === 'slalom' ? { traffic: 'slalom' } : { traffic: 'flow', ...value }));
  const numbers = h(
    'div',
    { className: 'nested' },
    slider(settings, 'crowdFar', { label: 'Машин на автобане', about: 'И на Landstraße. На полном ходу помещается около 110, медленных больше', format: String }),
    slider(settings, 'crowdCity', { label: 'Машин в городе', about: 'И на шоссе', format: String }),
    slider(settings, 'crowdPeople', { label: 'Людей', format: String }),
  );
  const flow = h(
    'div',
    { className: 'nested' },
    slider(settings, 'flowRow', { label: 'Между машинами', format: (v) => `${v} м` }),
    slider(settings, 'flowSpeed', { label: 'Скорость потока', format: (v) => `${v} км/ч` }),
    defaultsButton(settings, 'flowRow', 'flowSpeed'),
  );
  const manner = h(
    'div',
    { className: 'nested' },
    slider(settings, 'pace', { label: 'Скорость машин', about: 'Чем медленнее поток, тем он плотнее', format: percent }),
    slider(settings, 'bold', { label: 'Наглых водителей', about: 'Едут быстрее, ближе и подрезают', format: percent }),
    choice(settings, 'jolts', { 0: 'Никогда', 1: 'Редко', 4: 'Часто' }, 'Резко тормозят без причины'),
  );
  settings.bind(['traffic', 'crowdCity', 'crowdFar', 'crowdPeople'], () => {
    const slalom = settings.get('traffic') === 'slalom';
    flow.hidden = !slalom;
    numbers.hidden = manner.hidden = slalom;
    const same = ({ value }: (typeof presets)[number]) => value !== 'slalom' && (Object.keys(value) as (keyof Crowd)[]).every((k) => settings.get(k) === value[k]);
    kinds.show(slalom ? 'slalom' : (presets.find(same)?.value ?? null));
  });
  return {
    id: 'traffic',
    title: 'Трафик',
    icon: 'traffic',
    content: [
      section('Сколько машин и людей', kinds.el, numbers, flow, h('p', { className: 'note' }, 'Меняется на ходу: новые машины подъезжают издалека. «Для шашек» начинает поездку заново.')),
      section(
        'Как едут остальные',
        manner,
        choice(settings, 'violations', { 0: 'Никогда', 1: 'Редко', 4: 'Часто' }, 'Нарушают правила'),
        defaultsButton(settings, 'pace', 'bold', 'jolts', 'violations'),
      ),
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
    ],
  };
};
