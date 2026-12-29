import { section } from '../controls.ts';
import { h } from '../dom.ts';
import type { Panel } from './types.ts';

const table = (rows: readonly (readonly [string, string])[]) => h('dl', { className: 'keys' }, ...rows.flatMap(([key, about]) => [h('dt', {}, h('kbd', {}, key)), h('dd', {}, about)]));

export const keysPanel: Panel = ({ hotkeys }) => ({
  id: 'keys',
  title: 'Клавиши',
  icon: 'keys',
  content: [
    section('Ехать самому', table([['WASD', 'Газ, тормоз и руль. Управление перехватывается сразу'], ['Пробел', 'Тормоз'], ['Shift', 'Ручник, на скорости срывает в занос']])),
    section('Команды', table([...hotkeys.map((k) => [k.label, k.about] as const), ['1–7', 'Открыть окно по порядку']])),
    section('Карта', table([['Щелчок', 'Поехать туда и припарковаться рядом'], ['Потянуть', 'Двигать карту или саму метку'], ['Колесо', 'Масштаб']])),
  ],
});
