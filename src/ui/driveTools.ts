import type { Session } from '../app/session.ts';
import type { Settings } from '../app/settings.ts';
import type { Stage } from '../app/stage.ts';
import { button, choice } from './controls.ts';
import { byId, h, setText } from './dom.ts';
import { icon, type IconName } from './icons.ts';

/** Подсказка и кнопки поверх главного вида: поездка к метке, парковка, масштаб карты. */
export class DriveTools {
  private readonly settings: Settings;
  private readonly session: Session;
  private readonly stage: Stage;
  private readonly root = byId('drive-tools');
  private readonly hint = h('p', { role: 'status' });
  private readonly eyes: HTMLElement;
  private readonly entry: HTMLElement;
  private readonly leave: HTMLButtonElement;
  private readonly cancel: HTMLButtonElement;
  private readonly locate: HTMLButtonElement;
  private readonly miniLocate: HTMLButtonElement;

  constructor({ settings, session }: { settings: Settings; session: Session }, stage: Stage) {
    this.settings = settings;
    this.session = session;
    this.stage = stage;
    this.eyes = choice(settings, 'eyes', { scene: 'Что она поняла', input: 'Что она видит' });
    this.entry = choice(settings, 'entry', { tail: 'Парковаться задом', nose: 'Передом' });
    this.leave = button('Выехать', () => session.parking.leave());
    this.cancel = button('Убрать метку', () => session.cancelTrip());
    this.root.append(this.eyes, this.hint, h('div', { className: 'row' }, this.entry, this.leave, this.cancel));

    const tool = (name: IconName, title: string, run: () => void) => h('button', { type: 'button', className: 'icon-button', title, onclick: run }, icon(name));
    this.locate = tool('locate', 'Вернуться к машине', () => stage.bigMap.recenter());
    byId('map-tools').append(
      this.locate,
      tool('plus', 'Приблизить', () => stage.bigMap.zoomBy(1.5)),
      tool('minus', 'Отдалить', () => stage.bigMap.zoomBy(1 / 1.5)),
    );
    this.miniLocate = tool('locate', 'Вернуться к машине', () => stage.miniMap.recenter());
    byId('tile-map').append(this.miniLocate);
    for (const [tile, view] of [['tile-map', '2d'], ['tile-eyes', 'net']] as const) {
      const expand = tool('expand', 'Открыть крупно', () => settings.set({ view }));
      expand.classList.add('expand');
      byId(tile).append(expand);
    }
  }

  update(): void {
    const { session, stage } = this;
    const { trip } = session;
    const view = this.settings.get('view');
    const parks = session.driver === 'parking' || trip.active;
    this.root.hidden = view === '3d' && !parks && !trip.message;
    this.eyes.hidden = view !== 'net';
    // На кадрах сети щёлкать не по чему, поэтому без дела подсказка их не закрывает.
    const frames = view === 'net' && this.settings.get('eyes') === 'input';
    this.hint.hidden = frames && !parks && !trip.message;
    this.entry.hidden = (view === '3d' || frames) && !parks;
    this.leave.hidden = !session.canLeave;
    this.cancel.hidden = !trip.active;
    const idle = session.driver === 'parking' ? session.parking.message : view === '2d' ? 'Щёлкни, куда ехать. Карту можно таскать мышью' : 'Щёлкни по месту P, чтобы припарковаться';
    setText(this.hint, trip.message || idle);
    this.locate.hidden = stage.bigMap.following;
    this.miniLocate.hidden = stage.miniMap.following;
  }
}
