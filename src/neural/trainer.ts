import { readStorage, writeStorage } from '../app/storage.ts';
import type { DrivingStyle } from '../control/style.ts';
import type { Simulation } from '../core/simulation.ts';
import type { SceneView } from '../render3d/sceneView.ts';
import type { TrafficOptions } from '../traffic/types.ts';
import { api, type Profile, type TrainingStatus } from './api.ts';
import { collect, exam, type ExamResult, type JobOptions } from './collector.ts';
import { NeuralDriver } from './neuralDriver.ts';
import type { Source } from './sample.ts';

/** Одна строка датасета это 0,1 с и примерно 274 КБ. */
const MEGABYTES_PER_MINUTE = 164;
const COLLECT_ROWS = 14_000;
const FIX_ROWS = 14_000;
/** Отдельных снимков с разных мест вдобавок к поездкам. */
const SHOTS = 6_000;
const EXAM_TRIPS = 20;
/** Меньше этого учить бесполезно, мин. */
const MIN_HUMAN_MINUTES = 2;
const EXAMS_KEY = 'neuroracing.exams';
const EXAMS_KEPT = 30;

/** Один шаг обучения: кнопка в окне «Обучение». */
export interface TrainingStep {
  title: string;
  about: string;
  /** Какие записи этот шаг пополняет и сколько минут их нужно. */
  data?: { source: Source; enough: number };
  /** Почему шаг пока недоступен, или null. */
  blocked(t: Trainer): string | null;
  run(t: Trainer): Promise<unknown>;
}

export interface TrainingProfile {
  id: Profile;
  title: string;
  about: string;
  steps: TrainingStep[];
}

const offline = (t: Trainer) => (t.status ? null : 'Работает только в npm run dev');

/** Модели, которые можно учить. Новая модель: запись здесь, имя в Profile (api.ts), файл в MODEL_FILES (neuralDriver.ts) и профиль в training/train.py. */
export const TRAINING: TrainingProfile[] = [
  {
    id: 'rules',
    title: 'По правилам',
    about: 'Учится у автопилота. Она же даёт зрение модели «Как я».',
    steps: [
      {
        title: 'Записать примеры',
        about: 'Ездит автопилот, сеть потом на этом учится',
        data: { source: 'autopilot', enough: 60 },
        blocked: offline,
        run: (t) => t.collect(false),
      },
      {
        title: 'Обучить',
        about: 'На всех записанных примерах, 5–10 минут',
        blocked: (t) => offline(t) ?? (t.minutes('autopilot') + t.minutes('model') > 0 ? null : 'Сначала запиши примеры'),
        run: (t) => t.train('rules'),
      },
      {
        title: 'Проверить',
        about: `${EXAM_TRIPS} поездок в новых городах, модель не меняется`,
        blocked: (t) => (t.models.rules ? null : 'Модель ещё не обучена'),
        run: (t) => t.exam('rules'),
      },
      {
        title: 'Исправить ошибки',
        about: 'Едет сеть, автопилот поправляет, потом она доучивается',
        data: { source: 'model', enough: 60 },
        blocked: (t) => offline(t) ?? (t.models.rules ? null : 'Модель ещё не обучена'),
        run: async (t) => (await t.collect(true)) && t.train('rules'),
      },
    ],
  },
  {
    id: 'mine',
    title: 'Как я',
    about: 'Учится только на твоей езде, вместе с нарушениями. Аварии и наезды на людей из записи вырезаются.',
    steps: [
      {
        title: 'Кататься и обучить',
        about: 'Ты за рулём, езда пишется. Закончить: красная кнопка сверху',
        data: { source: 'human', enough: 20 },
        blocked: offline,
        run: (t) => t.toggleMyDrive(),
      },
      {
        title: 'Обучить заново',
        about: 'На уже записанной езде, 1–3 минуты',
        blocked: (t) => offline(t) ?? (t.minutes('human') >= MIN_HUMAN_MINUTES ? null : `Нужно хотя бы ${MIN_HUMAN_MINUTES} минуты езды`),
        run: (t) => t.train('mine'),
      },
      {
        title: 'Проверить',
        about: `${EXAM_TRIPS} поездок, модель не меняется`,
        blocked: (t) => (t.models.mine ? null : 'Модель ещё не обучена'),
        run: (t) => t.exam('mine'),
      },
    ],
  },
];

export interface ExamRecord extends ExamResult {
  at: number;
  profile: Profile;
  aggression: number;
}

export interface TrainerHost {
  scene: SceneView;
  traffic(): TrafficOptions;
  style(): DrivingStyle;
  /** Пока идёт сбор или экзамен, обычная симуляция стоит. */
  setBusy(busy: boolean): void;
  show(sim: Simulation, model: NeuralDriver | null): void;
  setModel(profile: Profile, model: NeuralDriver | null): void;
  drive(profile: Profile): void;
  startRecording(): void;
  stopRecording(): Promise<void>;
  recordingSeconds(): number | null;
}

/** Сбор данных, запуск обучения и экзамен. Про страницу не знает: окно «Обучение» читает поля и слушает onChange. */
export class Trainer {
  readonly models: Record<Profile, NeuralDriver | null> = { rules: null, mine: null };
  /** Последний ответ сервера; null, если он недоступен. */
  status: TrainingStatus | null = null;
  message = '';
  /** Чем занят, для кнопки сверху. */
  activity = '';
  /** Доля сделанного от 0 до 1. */
  progress = 0;
  /** Результаты прошлых проверок, новые впереди. */
  exams: ExamRecord[] = readStorage<ExamRecord[]>(EXAMS_KEY, []);
  private readonly host: TrainerHost;
  private readonly listeners: (() => void)[] = [];
  private abort: AbortController | null = null;
  private training: Profile | null = null;

  constructor(host: TrainerHost) {
    this.host = host;
    void Promise.all([this.loadModel('rules'), this.loadModel('mine')]).then(() => this.refresh());
  }

  onChange(listener: () => void): void {
    this.listeners.push(listener);
  }

  /** Идёт сбор, обучение или проверка. */
  get busy(): boolean {
    return this.abort !== null || this.training !== null;
  }

  /** Сколько секунд уже записано, или null, если запись не идёт. */
  get recording(): number | null {
    return this.host.recordingSeconds();
  }

  minutes(source: Source): number {
    return (this.status?.megabytes[source] ?? 0) / MEGABYTES_PER_MINUTE;
  }

  say(message: string, progress = 0): void {
    this.message = message;
    this.progress = progress;
    this.changed();
  }

  start(step: TrainingStep): void {
    step.run(this).catch((e: Error) => this.say(e.message));
  }

  async stop(): Promise<void> {
    this.abort?.abort();
    if (this.training) await api.stop();
  }

  async refresh(): Promise<void> {
    this.status = await api.status().catch(() => null);
    if (this.status?.job.state === 'running' && !this.training) void this.follow('rules');
    this.changed();
  }

  /** Первый вызов: садишься за руль, запись пошла. Второй: запись сохраняется и начинается обучение. */
  async toggleMyDrive(): Promise<void> {
    if (this.recording === null) {
      this.host.startRecording();
      this.changed();
      return;
    }
    await this.host.stopRecording();
    await this.refresh();
    if (this.minutes('human') >= MIN_HUMAN_MINUTES) return this.train('mine');
    this.say(`Записано ${formatMinutes(this.minutes('human'))}, для обучения нужно от ${MIN_HUMAN_MINUTES} мин. Записи складываются, катайся ещё`);
  }

  async collect(withModel: boolean): Promise<boolean> {
    const model = withModel ? this.models.rules : null;
    const saved = await this.run(withModel ? 'Нейросеть едет, автопилот поправляет' : 'Едет автопилот', model, (o) =>
      collect({
        ...o,
        rows: withModel ? FIX_ROWS : COLLECT_ROWS,
        shots: withModel ? 0 : SHOTS,
        seed: Date.now() % 100_000,
        model,
        save: async (parts, source) => void (await api.save(parts, source)),
      }),
    );
    this.say(saved === null ? 'Остановлено, собранное сохранено' : withModel ? 'Ошибки записаны, начинаю обучение' : 'Примеры записаны. Теперь нажми «Обучить»');
    return saved !== null;
  }

  async train(profile: Profile): Promise<void> {
    await api.train(profile);
    await this.follow(profile);
  }

  async exam(profile: Profile): Promise<void> {
    const model = this.models[profile];
    const style = this.host.style();
    const result = await this.run('Проверка, поездка', model, (o) => exam({ ...o, trips: EXAM_TRIPS, style, model }));
    if (!result) return this.say('Проверка остановлена');
    this.exams = [{ ...result, at: Date.now(), profile, aggression: style.aggression }, ...this.exams].slice(0, EXAMS_KEPT);
    writeStorage(EXAMS_KEY, this.exams);
    this.say(`Проверка закончена: доехала ${result.outcomes.finish ?? 0} из ${result.trips}`);
  }

  private changed(): void {
    for (const listener of this.listeners) listener();
  }

  private async loadModel(profile: Profile): Promise<void> {
    this.models[profile] = await NeuralDriver.load(profile).catch((e: Error) => {
      this.say(`Модель не загрузилась: ${e.message}`);
      return null;
    });
    this.host.setModel(profile, this.models[profile]);
  }

  /** Занимает симуляцию на время сбора или экзамена. Возвращает null, если остановили. */
  private async run<T>(label: string, model: NeuralDriver | null, job: (o: JobOptions) => Promise<T>): Promise<T | null> {
    const abort = new AbortController();
    this.activity = label.startsWith('Проверка') ? 'Проверка' : 'Запись';
    this.abort = abort;
    this.host.setBusy(true);
    await this.refresh();
    try {
      const result = await job({
        scene: this.host.scene,
        traffic: this.host.traffic(),
        signal: abort.signal,
        onProgress: ({ done, total, sim }) => {
          this.say(`${label}: ${done} из ${total}`, done / total);
          this.host.show(sim, model);
        },
      });
      return abort.signal.aborted ? null : result;
    } finally {
      this.abort = null;
      this.host.setBusy(false);
      await this.refresh();
    }
  }

  /** Следит за обучением на сервере и подхватывает новую модель. */
  private async follow(profile: Profile): Promise<void> {
    this.training = profile;
    this.activity = 'Обучение';
    await this.refresh();
    while (this.status?.job.state === 'running') {
      this.say(this.status.job.message, this.status.job.progress);
      await new Promise((r) => setTimeout(r, 700));
      this.status = await api.status().catch(() => this.status);
    }
    const job = this.status?.job;
    if (job?.state === 'done') {
      await Promise.all([this.loadModel('rules'), this.loadModel('mine')]);
      if (profile === 'mine' && this.models.mine) this.host.drive('mine');
    }
    this.training = null;
    await this.refresh();
    if (job) this.say(job.message);
  }
}

export function formatMinutes(minutes: number): string {
  return `${minutes < 10 ? minutes.toFixed(1).replace('.', ',') : Math.round(minutes)} мин`;
}
