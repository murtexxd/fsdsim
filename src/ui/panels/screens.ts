import { section, toggle } from '../controls.ts';
import type { Panel } from './types.ts';

export const screensPanel: Panel = ({ settings }) => ({
  id: 'screens-panel',
  title: 'Экраны',
  icon: 'screens',
  content: [
    section(
      'Рядом с главным видом',
      toggle(settings, 'showMap', 'Точная карта', 'Для тебя, сеть её не видит'),
      toggle(settings, 'showEyes', 'Глазами сети', 'Что она поняла по камерам'),
      toggle(settings, 'showGps', 'GPS', 'Навигатор, который видит сеть'),
      toggle(settings, 'showCameras', 'Камеры машины'),
    ),
    section('Поверх картинки', toggle(settings, 'showDetails', 'Подробные приборы', 'Передача, полоса, время и FPS'), toggle(settings, 'showLidar', 'Лучи', 'Для отладки, сеть их не получает')),
  ],
});
