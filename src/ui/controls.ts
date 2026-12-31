import { CHOICES, DEFAULTS, RANGES, type Key, type Settings, type Values } from '../app/settings.ts';
import { h, setText } from './dom.ts';

/** Кирпичики для окон. Каждый сам читает настройку, меняет её и следит, не изменил ли её кто-то ещё. */

type KeysOf<T> = { [K in Key]: Values[K] extends T ? K : never }[Key];

export interface SliderSpec {
  label: string;
  about?: string;
  format: (value: number) => string;
}

export function slider(settings: Settings, key: keyof typeof RANGES, { label, about, format }: SliderSpec): HTMLElement {
  const [min, max, step] = RANGES[key];
  const input = h('input', { type: 'range' });
  Object.assign(input, { min: String(min), max: String(max), step: String(step) });
  const output = h('output');
  settings.bind([key], () => {
    const value = settings.get(key);
    input.valueAsNumber = value;
    input.style.setProperty('--fill', `${((value - min) / (max - min)) * 100}%`);
    setText(output, format(value));
  });
  input.addEventListener('input', () => settings.set({ [key]: input.valueAsNumber }));
  return h('label', { className: 'field' }, h('span', { className: 'field-head' }, label, output), input, about ? h('small', {}, about) : null);
}

export function toggle(settings: Settings, key: KeysOf<boolean>, label: string, about?: string): HTMLElement {
  const input = h('input', { type: 'checkbox', className: 'toggle' });
  settings.bind([key], () => (input.checked = settings.get(key)));
  input.addEventListener('change', () => settings.set({ [key]: input.checked }));
  return h('label', { className: 'field check' }, h('span', {}, label, about ? h('small', {}, about) : null), input);
}

/** Ряд кнопок, из которых нажата одна. */
export function segmented<T>(options: readonly { value: T; label: string }[], onPick: (value: T) => void): { el: HTMLElement; show: (value: T | null) => void } {
  const buttons = options.map(({ value, label }) => h('button', { type: 'button', onclick: () => onPick(value) }, label));
  return {
    el: h('div', { className: 'segmented' }, ...buttons),
    show: (value) => buttons.forEach((b, i) => b.setAttribute('aria-pressed', String(options[i].value === value))),
  };
}

/** Выбор из CHOICES. Подписи обязательны для каждого варианта, поэтому новый вариант не забудется. */
export function choice<K extends keyof typeof CHOICES>(settings: Settings, key: K, labels: Record<(typeof CHOICES)[K][number] & PropertyKey, string>, label?: string): HTMLElement {
  type Value = (typeof CHOICES)[K][number];
  const options = (CHOICES[key] as readonly Value[]).map((value) => ({ value, label: labels[value as Value & PropertyKey] }));
  const { el, show } = segmented<Value>(options, (value) => settings.set({ [key]: value }));
  settings.bind([key], () => show(settings.get(key) as Value));
  if (!label) return el;
  el.setAttribute('role', 'group');
  el.setAttribute('aria-label', label);
  return h('div', { className: 'field' }, h('span', { className: 'field-head' }, label), el);
}

/** Список карточек с цветом, названием и пояснением, из которых выбрана одна. */
export function cards<K extends keyof typeof CHOICES>(settings: Settings, key: K, items: Record<(typeof CHOICES)[K][number] & PropertyKey, { label: string; about: string; color: string }>, label: string): HTMLElement {
  type Value = (typeof CHOICES)[K][number];
  const buttons = (CHOICES[key] as readonly Value[]).map((value) => {
    const { label, about, color } = items[value as Value & PropertyKey];
    const swatch = h('i');
    swatch.style.background = color;
    return { value, el: h('button', { type: 'button', onclick: () => settings.set({ [key]: value }) }, swatch, h('span', {}, label, h('small', {}, about))) };
  });
  settings.bind([key], () => buttons.forEach(({ value, el }) => el.setAttribute('aria-pressed', String(settings.get(key) === value))));
  const list = h('div', { className: 'cards' }, ...buttons.map(({ el }) => el));
  list.setAttribute('role', 'group');
  list.setAttribute('aria-label', label);
  return list;
}

export function button(label: string, run: () => void, className = ''): HTMLButtonElement {
  return h('button', { type: 'button', className, onclick: run }, label);
}

/** Возвращает эти настройки к значениям по умолчанию; спрятана, пока возвращать нечего. */
export function defaultsButton(settings: Settings, ...keys: Key[]): HTMLElement {
  const el = button('Вернуть как было', () => settings.reset(...keys), 'quiet');
  settings.bind(keys, () => (el.hidden = keys.every((k) => settings.get(k) === DEFAULTS[k])));
  return el;
}

export function section(title: string, ...children: (HTMLElement | null)[]): HTMLElement {
  return h('section', {}, h('h3', {}, title), ...children);
}

/** После мыши убирает фокус с кнопок и ползунков: иначе пробел-тормоз и стрелки меняли бы настройки, а не вели машину. */
export function releaseFocus(): void {
  let mouse = false;
  addEventListener('pointerdown', () => (mouse = true), true);
  addEventListener('keydown', () => (mouse = false), true);
  const release = (e: Event) => {
    const el = (e.target as Element).closest<HTMLElement>('button, select, input');
    if (mouse && el && !el.matches('input[type=number]')) el.blur();
  };
  addEventListener('click', (e) => (e.target as Element).closest('button') && release(e));
  addEventListener('change', release);
}
