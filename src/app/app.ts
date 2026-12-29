import { KeyboardController } from '../control/keyboard.ts';
import { STYLES } from '../control/style.ts';
import type { Pose } from '../core/vehicle.ts';
import { Trainer } from '../neural/trainer.ts';
import { releaseFocus } from '../ui/controls.ts';
import { DriveTools } from '../ui/driveTools.ts';
import { bindHotkeys, type Hotkey } from '../ui/hotkeys.ts';
import { Hud } from '../ui/hud.ts';
import { PANELS } from '../ui/panels/index.ts';
import { TopBar } from '../ui/topBar.ts';
import { WindowManager } from '../ui/windows.ts';
import { FramePacer } from './pacer.ts';
import { Session } from './session.ts';
import { CHOICES, Settings } from './settings.ts';
import { Stage } from './stage.ts';

/** Собирает приложение из частей и ведёт цикл кадров. */
export class App {
  private readonly settings = new Settings();
  private readonly session: Session;
  private readonly stage: Stage;
  private readonly trainer: Trainer;
  private readonly windows = new WindowManager();
  private readonly hud = new Hud();
  private readonly topBar: TopBar;
  private readonly tools: DriveTools;
  private readonly drawn: Pose = { x: 0, y: 0, heading: 0, steer: 0 };
  private readonly pacer = new FramePacer();
  private lastFrame = 0;

  constructor() {
    const { settings, windows } = this;
    this.session = new Session(settings, new KeyboardController(window), {
      capture: (sim) => this.stage.scene.captureSensors(sim),
      captureSoon: (sim) => this.stage.scene.captureSensorsSoon(sim),
      say: (message) => this.trainer.say(message),
      placed: (heading) => {
        this.stage.scene.snapCamera(heading);
        this.stage.recenter();
      },
      recordingStopped: () => void this.trainer.refresh(),
    });
    const { session } = this;
    this.stage = new Stage(settings, session.sim, {
      goTo: (point) => session.goTo(point),
      park: (slot, thought) => session.park(slot, thought),
    });
    const { stage } = this;
    this.trainer = new Trainer({
      scene: stage.scene,
      // Учиться и сдавать экзамен надо в обычном потоке.
      traffic: () => ({ ...session.trafficOptions(), slalom: null }),
      style: () => session.style,
      setBusy: (busy) => {
        session.busy = busy;
        if (busy) {
          session.stopRecording();
          stage.recenter();
        } else session.applyStyle(); // сбор данных ездит в разных стилях
      },
      show: (sim, model) => {
        stage.draw(session, sim, sim.vehicle.copyPose(this.drawn), 1, 0.1, model);
        this.hud.update(sim, session.action);
        this.windows.update();
      },
      setModel: (profile, model) => session.setModel(profile, model),
      drive: (profile) => session.setDriver(profile),
      startRecording: () => {
        session.setDriver('keyboard');
        session.recorder.start();
        windows.close('training'); // чтобы не закрывало дорогу
      },
      stopRecording: () => session.recorder.stop(),
      recordingSeconds: () => (session.recorder.active ? session.recorder.seconds : null),
    });

    const context = { settings, session, trainer: this.trainer };
    this.topBar = new TopBar(context, windows);
    this.tools = new DriveTools(context, stage);
    const hotkeys = this.hotkeys();
    for (const panel of PANELS) windows.add(panel({ ...context, hotkeys }));
    bindHotkeys([...hotkeys, ...windows.hotkeys()], () => session.busy);
    windows.restore();
    releaseFocus();

    // Шашки интереснее смотреть вместе с задуманным путём, а он нарисован на экране сети.
    settings.on(['weaving'], () => settings.get('weaving') && settings.set({ showEyes: true }));
    settings.on(['traffic'], () => {
      if (settings.get('traffic') !== 'slalom') return;
      session.toHighway();
      if (session.driver === 'autopilot') settings.set({ weaving: true });
    });
    session.reset();
  }

  start(): void {
    requestAnimationFrame((t) => {
      this.lastFrame = t;
      this.frame(t);
    });
  }

  private frame = (time: number): void => {
    requestAnimationFrame(this.frame);
    if (!this.pacer.shouldDraw(time)) return;
    const { session, settings } = this;
    const elapsed = (time - this.lastFrame) / 1000;
    this.lastFrame = time;
    const dt = Math.min(elapsed, 0.1);
    this.hud.countFrame(elapsed);
    this.topBar.update();
    if (session.busy) return; // кадры рисует сбор данных или экзамен
    if (!session.paused) session.advance(dt * settings.get('timeScale'));

    const alpha = session.interpolate(this.drawn);
    if (this.stage.showsEyes || session.driver === 'parking' || this.windows.isOpen('vision')) session.watch();
    session.trackSpot();
    this.stage.draw(session, session.sim, this.drawn, alpha, dt, session.eyes);
    this.tools.update();
    this.hud.update(session.sim, session.action);
    this.windows.update();
  };

  /** Список клавиш. Он же показан в окне «Клавиши». */
  private hotkeys(): Hotkey[] {
    const { session, settings } = this;
    return [
      { code: 'KeyT', label: 'T', about: 'Автопилот или я за рулём', run: () => session.setDriver(session.driver === 'autopilot' ? 'keyboard' : 'autopilot') },
      { code: 'KeyN', label: 'N', about: 'Нейросеть по правилам', run: () => session.chooseDriver('rules') },
      { code: 'KeyM', label: 'M', about: 'Нейросеть «как я»', run: () => session.chooseDriver('mine') },
      {
        code: 'KeyG',
        label: 'G',
        about: 'Включить или выключить Hurry',
        run: () => {
          const { aggression, violations } = session.style;
          const hurry = aggression === STYLES.hurry.aggression && violations === STYLES.hurry.violations;
          const next = hurry ? STYLES.calm : STYLES.hurry;
          settings.set({ aggression: next.aggression, ruleBreaking: next.violations });
        },
      },
      { code: 'KeyX', label: 'X', about: 'Шашки', run: () => settings.set({ weaving: !settings.get('weaving') }) },
      { code: 'KeyV', label: 'V', about: 'Следующий вид', run: () => settings.set({ view: CHOICES.view[(CHOICES.view.indexOf(settings.get('view')) + 1) % CHOICES.view.length] }) },
      { code: 'KeyH', label: 'H', about: 'Поставить машину на шоссе', run: () => session.toHighway() },
      { code: 'KeyB', label: 'B', about: 'Поставить машину на автобан', run: () => session.toCountry('autobahn') },
      { code: 'KeyL', label: 'L', about: 'Поставить машину на Landstraße', run: () => session.toCountry('land') },
      { code: 'KeyR', label: 'R', about: 'Начать заново', run: () => session.reset() },
      { code: 'KeyP', label: 'P', about: 'Пауза', run: () => (session.paused = !session.paused) },
      { code: 'Escape', label: 'Esc', about: 'Закрыть верхнее окно', run: () => this.windows.closeTop() },
    ];
  }
}
