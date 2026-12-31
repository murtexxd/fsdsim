import { STYLES } from '../../control/style.ts';
import { CARS } from '../../render/cars.ts';
import { cards, defaultsButton, section, segmented, slider, toggle } from '../controls.ts';
import { h } from '../dom.ts';
import type { Panel } from './types.ts';

const percent = (v: number) => `${Math.round(v * 100)}%`;
const decimal = (v: number) => String(Math.round(v * 10) / 10).replace('.', ',');

export const drivingPanel: Panel = ({ settings }) => {
  const presets = segmented(
    [
      { value: STYLES.calm, label: 'Спокойный' },
      { value: STYLES.brisk, label: 'Бодрый' },
      { value: STYLES.hurry, label: 'Hurry' },
    ],
    (s) => settings.set({ aggression: s.aggression, ruleBreaking: s.violations }),
  );
  settings.bind(['aggression', 'ruleBreaking'], () => {
    const [aggression, violations] = [settings.get('aggression'), settings.get('ruleBreaking')];
    presets.show(Object.values(STYLES).find((s) => s.aggression === aggression && s.violations === violations) ?? null);
  });

  const weave = h(
    'div',
    { className: 'nested' },
    slider(settings, 'weaveSpeed', { label: 'Скорость', about: 'До какой разгоняется на шоссе', format: (v) => `${v} км/ч` }),
    slider(settings, 'weaveGap', { label: 'Запас до машин', about: 'Меньше: влезает в узкие просветы', format: (v) => `${decimal(v)} м` }),
    slider(settings, 'weaveRate', { label: 'Резкость', about: 'Как быстро уходит вбок', format: (v) => `${decimal(v)} м/с` }),
    defaultsButton(settings, 'weaveSpeed', 'weaveGap', 'weaveRate'),
  );
  settings.bind(['weaving'], () => (weave.hidden = !settings.get('weaving')));

  return {
    id: 'driving',
    title: 'Вождение',
    icon: 'drive',
    content: [
      section('Машина', cards(settings, 'car', CARS, 'Машина'), h('p', { className: 'note' }, 'Меняется вид и салон. Едут все одинаково, и сеть разницы не видит.')),
      section(
        'Стиль',
        presets.el,
        slider(settings, 'aggression', { label: 'Агрессивность', about: 'Скорость, резкость и дистанция', format: percent }),
        slider(settings, 'ruleBreaking', { label: 'Нарушения', about: 'Превышение, а с 50% и проезд на красный. Людей пропускает всегда', format: percent }),
        h('p', { className: 'note' }, 'Действует на автопилот и на нейросеть «по правилам».'),
      ),
      section('Шашки', toggle(settings, 'weaving', 'Шашковать на шоссе', 'Умеет только автопилот'), weave),
    ],
  };
};
