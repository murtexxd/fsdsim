import type { DriverId, Session } from '../app/session.ts';
import type { Settings } from '../app/settings.ts';
import type { Trainer } from '../neural/trainer.ts';
import { choice } from './controls.ts';
import { byId, h, setText } from './dom.ts';
import { icon } from './icons.ts';
import type { WindowManager } from './windows.ts';

const DRIVERS: Record<DriverId, string> = {
  autopilot: 'Автопилот',
  keyboard: 'Я за рулём',
  rules: 'Сеть: по правилам',
  mine: 'Сеть: как я',
  parking: 'Автопарковка',
};

/** Верхняя строка: то, что нужно постоянно. Остальное живёт в окнах. */
export class TopBar {
  private readonly session: Session;
  private readonly trainer: Trainer;
  private readonly driver = h('select', { title: 'Кто ведёт машину' });
  private readonly options = {} as Record<DriverId, HTMLOptionElement>;
  private readonly pause = h('button', { type: 'button', className: 'icon-button' });
  private readonly job = h('button', { type: 'button', id: 'job' });
  private paused: boolean | null = null;

  constructor({ settings, session, trainer }: { settings: Settings; session: Session; trainer: Trainer }, windows: WindowManager) {
    this.session = session;
    this.trainer = trainer;
    for (const [id, label] of Object.entries(DRIVERS) as [DriverId, string][]) {
      this.options[id] = h('option', { value: id, hidden: id === 'parking' }, label);
      this.driver.append(this.options[id]);
    }
    this.driver.addEventListener('change', () => session.chooseDriver(this.driver.value as DriverId));
    this.pause.addEventListener('click', () => (session.paused = !session.paused));
    this.job.addEventListener('click', () => {
      windows.open('training');
      if (trainer.recording !== null) void trainer.toggleMyDrive().catch((e: Error) => trainer.say(e.message));
    });
    const restart = h('button', { type: 'button', className: 'icon-button', title: 'Начать заново, клавиша R', onclick: () => session.reset() }, icon('restart'));
    byId('top-bar').append(
      choice(settings, 'view', { '3d': '3D', cab: 'Салон', '2d': 'Карта', net: 'Глазами сети' }),
      this.driver,
      this.job,
      h('div', { className: 'time' }, choice(settings, 'timeScale', { 1: '1×', 2: '2×', 4: '4×', 16: '16×' }), this.pause, restart),
    );
  }

  /** Каждый кадр: водитель и запись меняются и без этой строки. */
  update(): void {
    const { session, trainer, driver, options } = this;
    // Пока список открыт, браузер держит в нём выбор человека.
    if (driver.value !== session.driver && document.activeElement !== driver) driver.value = session.driver;
    driver.disabled = session.busy;
    for (const id of ['rules', 'mine'] as const) options[id].disabled = !session.models[id];

    const seconds = trainer.recording;
    this.job.hidden = seconds === null && !trainer.busy;
    this.job.classList.toggle('recording', seconds !== null);
    if (seconds !== null) setText(this.job, `Стоп и обучить, ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`);
    else setText(this.job, `${trainer.activity}, ${Math.round(trainer.progress * 100)}%`);

    if (this.paused === session.paused) return;
    this.paused = session.paused;
    this.pause.replaceChildren(icon(this.paused ? 'play' : 'pause'));
    this.pause.title = this.paused ? 'Продолжить, клавиша P' : 'Пауза, клавиша P';
    this.pause.setAttribute('aria-pressed', String(this.paused));
  }
}
