import type { Thought } from '../../neural/neuralDriver.ts';
import { readScene } from '../../neural/perception.ts';
import { button, section, toggle } from '../controls.ts';
import { h, setText } from '../dom.ts';
import type { Panel } from './types.ts';

const LIGHTS = ['не видит', 'красный', 'жёлтый', 'зелёный'];

/** Что показывать из ответа сети. Чтобы вывести ещё одно число, допиши строку. */
const READINGS: { label: string; value: (t: Thought, scene: ReturnType<typeof readScene> | null) => string }[] = [
  { label: 'Хочет ехать', value: (t) => `${Math.round(t.targetSpeed * 3.6)} км/ч` },
  {
    label: 'Крутит руль',
    value: ({ steer }) => {
      const degrees = Math.round(Math.abs(steer) * 100);
      return degrees < 2 ? 'прямо' : `${steer < 0 ? 'влево' : 'вправо'} на ${degrees}%`;
    },
  },
  {
    label: 'Светофор',
    value: ({ light }) => {
      if (!light) return 'нет данных';
      const best = light.indexOf(Math.max(...light));
      return `${LIGHTS[best]}, ${Math.round(light[best] * 100)}%`;
    },
  },
  { label: 'Машин вокруг', value: (_, s) => (s ? String(s.cars.length) : 'нет данных') },
  { label: 'Людей', value: (_, s) => (s ? String(s.people.length) : 'нет данных') },
  { label: 'Свободных мест', value: (_, s) => (s ? String(s.slots.length) : 'нет данных') },
];

export const visionPanel: Panel = ({ settings, session }) => {
  const values = READINGS.map(() => h('dd', {}, '…'));
  const who = h('p', { className: 'note' });
  let shown: Thought | null = null;
  return {
    id: 'vision',
    title: 'Зрение',
    icon: 'vision',
    content: [
      section('Что сеть думает сейчас', h('dl', { className: 'readings' }, ...READINGS.flatMap(({ label }, i) => [h('dt', {}, label), values[i]])), who),
      section(
        'Показывать на её экране',
        toggle(settings, 'seeGround', 'Дорога и разметка'),
        toggle(settings, 'seeCars', 'Машины'),
        toggle(settings, 'seePeople', 'Люди'),
        toggle(settings, 'seeSlots', 'Парковочные места'),
        toggle(settings, 'seeLights', 'Светофоры'),
        toggle(settings, 'seePath', 'Куда поедет'),
      ),
      section('Ассистенты', toggle(settings, 'assistants', 'Предупреждать об опасности'), h('p', { className: 'note' }, 'Полоса, люди, дистанция, соседи, красный свет и парктроник. Всё берётся только из ответа сети, поэтому и ошибаются они вместе с ней. На езду не влияют.')),
      section('Картинка', toggle(settings, 'smoothEyes', 'Сглаживать дёргания'), h('p', { className: 'note' }, 'Заодно линии разметки уточняются по кадрам камер. Выключи, чтобы увидеть каждый ответ сети как есть. На езду это не влияет.')),
      button('Открыть её экран крупно', () => settings.set({ view: 'net' })),
    ],
    update() {
      const { eyes } = session;
      setText(who, !eyes ? 'Модель ещё не обучена.' : session.neural ? 'Эта сеть сейчас за рулём.' : 'Сеть только смотрит, ведёт не она.');
      const thought = eyes?.thought ?? null;
      if (!thought || thought === shown) return; // сеть отвечает 10 раз в секунду
      shown = thought;
      const scene = thought.view && readScene(thought.view, thought.objects, thought.farObjects);
      READINGS.forEach(({ value }, i) => setText(values[i], value(thought, scene)));
    },
  };
};
