import { CALM } from '../control/style.ts';
import { WEAVE_DEFAULTS } from '../control/weaver.ts';
import type { Entry } from '../parking/parkingAssist.ts';
import { CAR_IDS, type CarId } from '../render/cars.ts';
import { CROWDS, SLALOM } from '../traffic/types.ts';
import { readStorage, writeStorage } from './storage.ts';

/** Все настройки приложения в одном месте. Новая настройка: строка здесь, строка в DEFAULTS и элемент в нужном окне из src/ui/panels. */
export interface Values {
  view: '3d' | 'cab' | '2d' | 'net';
  /** Что показывает вид «Глазами сети»: что сеть поняла или что она получает на вход. */
  eyes: 'scene' | 'input';
  timeScale: number;
  /** На какой машине едем: меняется вид и салон, но не физика. */
  car: CarId;
  entry: Entry;

  aggression: number;
  ruleBreaking: number;
  weaving: boolean;
  /** км/ч */
  weaveSpeed: number;
  weaveGap: number;
  weaveRate: number;

  /** Обычный поток или шахматный порядок на шоссе, для шашек. */
  traffic: 'flow' | 'slalom';
  /** Сколько машин вокруг в городе и на шоссе, сколько за городом и сколько людей. */
  crowdCity: number;
  crowdFar: number;
  crowdPeople: number;
  /** Скорость остальных машин и доля наглых водителей, %. */
  pace: number;
  bold: number;
  /** Множитель внезапных торможений. */
  jolts: number;
  /** Множитель нарушений у остальных машин и пешеходов. */
  violations: number;
  flowRow: number;
  /** км/ч */
  flowSpeed: number;

  citySeed: number;
  citySize: number;
  streets: 'curved' | 'grid';
  highway: boolean;
  country: boolean;

  showMap: boolean;
  showEyes: boolean;
  showGps: boolean;
  showCameras: boolean;
  showDetails: boolean;
  showLidar: boolean;

  seeGround: boolean;
  seeCars: boolean;
  seePeople: boolean;
  seeSlots: boolean;
  seeLights: boolean;
  seePath: boolean;
  smoothEyes: boolean;
  /** Предупреждения и парктроник на экране сети. */
  assistants: boolean;
}

const kmh = (speed: number) => Math.round((speed * 3.6) / 5) * 5;

export const DEFAULTS: Readonly<Values> = {
  view: '3d',
  eyes: 'scene',
  timeScale: 1,
  car: 'classic',
  entry: 'tail',
  aggression: CALM.aggression,
  ruleBreaking: CALM.violations,
  weaving: false,
  weaveSpeed: kmh(WEAVE_DEFAULTS.speed),
  weaveGap: WEAVE_DEFAULTS.gap,
  weaveRate: WEAVE_DEFAULTS.rate,
  traffic: 'flow',
  crowdCity: CROWDS.normal.cars,
  crowdFar: CROWDS.normal.far,
  crowdPeople: CROWDS.normal.pedestrians,
  pace: 100,
  bold: 0,
  jolts: 0,
  violations: 1,
  flowRow: SLALOM.row,
  flowSpeed: kmh(SLALOM.speed),
  citySeed: 1,
  citySize: 7,
  streets: 'curved',
  highway: true,
  country: true,
  showMap: true,
  showEyes: false,
  showGps: true,
  showCameras: true,
  showDetails: false,
  showLidar: false,
  seeGround: true,
  seeCars: true,
  seePeople: true,
  seeSlots: true,
  seeLights: true,
  seePath: true,
  smoothEyes: true,
  assistants: true,
};

/** Допустимые значения списков. По ним же проверяется то, что сохранил браузер. */
export const CHOICES = {
  view: ['3d', 'cab', '2d', 'net'],
  eyes: ['scene', 'input'],
  timeScale: [1, 2, 4, 16],
  car: CAR_IDS,
  entry: ['tail', 'nose'],
  traffic: ['flow', 'slalom'],
  jolts: [0, 1, 4],
  violations: [0, 1, 4],
  citySize: [7, 15, 40],
  streets: ['curved', 'grid'],
} as const satisfies { [K in keyof Values]?: readonly Values[K][] };

/** Границы ползунков: от, до, шаг. */
export const RANGES = {
  aggression: [0, 1, 0.05],
  ruleBreaking: [0, 1, 0.05],
  weaveSpeed: [80, 160, 5],
  weaveGap: [0.3, 4, 0.1],
  weaveRate: [2, 5, 0.5],
  crowdCity: [0, 100, 1],
  crowdFar: [0, 180, 2],
  crowdPeople: [0, 200, 10],
  pace: [40, 150, 5],
  bold: [0, 100, 5],
  flowRow: [16, 60, 2],
  flowSpeed: [35, 70, 5],
} as const satisfies { [K in keyof Values]?: readonly [number, number, number] };

/** После перезагрузки страницы эти настройки начинаются заново. */
const TRANSIENT = new Set<keyof Values>(['timeScale', 'weaving']);
const STORAGE_KEY = 'neuroracing.settings';

export type Key = keyof Values;

/** Хранит настройки, помнит их между запусками и сообщает об изменениях. */
export class Settings {
  private readonly values: Values = { ...DEFAULTS };
  private readonly listeners: { keys: ReadonlySet<Key>; run: () => void }[] = [];

  constructor() {
    const saved = readStorage<Partial<Record<Key, unknown>>>(STORAGE_KEY, {});
    // Раньше «Пусто» и «Плотно» хранились словом, а не числами.
    const crowd = saved.crowdCity === undefined ? CROWDS[saved.traffic as keyof typeof CROWDS] : undefined;
    if (crowd) Object.assign(saved, { traffic: 'flow', crowdCity: crowd.cars, crowdFar: crowd.far, crowdPeople: crowd.pedestrians });
    for (const key of Object.keys(DEFAULTS) as Key[]) if (!TRANSIENT.has(key) && valid(key, saved[key])) this.write(key, saved[key] as never);
  }

  get<K extends Key>(key: K): Values[K] {
    return this.values[key];
  }

  /** Меняет настройки разом: слушатель, которому интересно несколько из них, сработает один раз. */
  set(changes: Partial<Values>): void {
    const changed = (Object.keys(changes) as Key[]).filter((k) => changes[k] !== undefined && changes[k] !== this.values[k]);
    if (!changed.length) return;
    for (const key of changed) this.write(key, changes[key] as never);
    writeStorage(STORAGE_KEY, Object.fromEntries(Object.entries(this.values).filter(([k]) => !TRANSIENT.has(k as Key))));
    for (const { keys, run } of [...this.listeners]) if (changed.some((k) => keys.has(k))) run();
  }

  reset(...keys: Key[]): void {
    this.set(Object.fromEntries(keys.map((k) => [k, DEFAULTS[k]])));
  }

  on(keys: readonly Key[], run: () => void): void {
    this.listeners.push({ keys: new Set(keys), run });
  }

  /** То же, но сразу применяет текущее значение. */
  bind(keys: readonly Key[], run: () => void): void {
    this.on(keys, run);
    run();
  }

  private write<K extends Key>(key: K, value: Values[K]): void {
    this.values[key] = value;
  }
}

function valid(key: Key, value: unknown): boolean {
  if (typeof value !== typeof DEFAULTS[key]) return false;
  if (key in CHOICES) return (CHOICES[key as keyof typeof CHOICES] as readonly unknown[]).includes(value);
  if (key in RANGES) {
    const [min, max] = RANGES[key as keyof typeof RANGES];
    return (value as number) >= min && (value as number) <= max;
  }
  return typeof value !== 'number' || Number.isSafeInteger(value);
}
