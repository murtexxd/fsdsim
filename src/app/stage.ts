import type { Vec2 } from '../core/math.ts';
import { DT, type Simulation } from '../core/simulation.ts';
import type { Pose } from '../core/vehicle.ts';
import type { NeuralDriver, Thought } from '../neural/neuralDriver.ts';
import type { SeenSlot } from '../neural/slotFinder.ts';
import { SteadyPath, SteadyScene } from '../neural/steadyScene.ts';
import { ParkingWatch } from '../parking/parkingWatch.ts';
import { GpsView } from '../render2d/gpsView.ts';
import { MapView } from '../render2d/mapView.ts';
import { GroundPicture } from '../render2d/groundPicture.ts';
import { PerceptionView, type WeaveOverlay } from '../render2d/perceptionView.ts';
import { CARS } from '../render/cars.ts';
import { CAMERA_IDS, type CameraId } from '../render3d/cameraRig.ts';
import { CarPortrait } from '../render3d/carPortrait.ts';
import { SceneView, type Rect } from '../render3d/sceneView.ts';
import { Lidar } from '../sensors/lidar.ts';
import { byId } from '../ui/dom.ts';
import { NetInput } from '../ui/netInput.ts';
import type { Session } from './session.ts';
import type { Settings } from './settings.ts';

/** Экран в салоне, пикселей. Рисуется 10 раз в секунду, поэтому небольшой. */
const DASH = { width: 400, height: 250 };

export interface StageHost {
  goTo(point: Vec2): void;
  park(slot: SeenSlot, thought: Thought): void;
}

/** Всё, что рисуется: главный вид и маленькие экраны сбоку. */
export class Stage {
  readonly scene: SceneView;
  readonly bigMap: MapView;
  readonly miniMap: MapView;
  private readonly settings: Settings;
  private readonly main = byId('main-view');
  private readonly lidar = new Lidar();
  private readonly gps = new GpsView(byId<HTMLCanvasElement>('gps-map'));
  /** Кадры и числа, которые получает сеть, и рядом тот же навигатор. */
  private readonly netInput = new NetInput();
  private readonly netGps = new GpsView(byId<HTMLCanvasElement>('net-gps'));
  /** Спокойная картина того, что видит сеть, одна на все её экраны. */
  private readonly steady = new SteadyScene();
  private readonly ground = new GroundPicture();
  private readonly parkingWatch = new ParkingWatch();
  private readonly portrait: CarPortrait;
  private readonly weavePath = new SteadyPath();
  private readonly bigEyes: PerceptionView;
  private readonly miniEyes: PerceptionView;
  /** Экран на приборной панели, виден из салона. */
  private readonly dashEyes: PerceptionView;
  private mainRect: Rect = { x: 0, y: 0, width: 0, height: 0 };
  private tiles = {} as Record<CameraId, Rect>;

  constructor(settings: Settings, sim: Simulation, host: StageHost) {
    this.settings = settings;
    this.scene = new SceneView(byId<HTMLCanvasElement>('scene'), sim, this.lidar, settings.get('car'));
    this.bigMap = new MapView(byId<HTMLCanvasElement>('big-map'), 7, host.goTo);
    this.miniMap = new MapView(byId<HTMLCanvasElement>('mini-map'), 1.6, host.goTo);
    this.bigEyes = new PerceptionView(byId<HTMLCanvasElement>('big-eyes'), this.steady, this.ground, host.park);
    this.miniEyes = new PerceptionView(byId<HTMLCanvasElement>('mini-eyes'), this.steady, this.ground, host.park);
    const dash = document.createElement('canvas');
    this.dashEyes = new PerceptionView(dash, this.steady, this.ground, host.park);
    this.dashEyes.resize(DASH, 2);
    this.scene.addScreen(dash);

    this.portrait = new CarPortrait(settings.get('car'));
    for (const v of this.eyes) v.ownCar = this.portrait;
    settings.on(['car'], () => this.portrait.show(settings.get('car')));
    settings.bind(['car'], () => {
      const car = settings.get('car');
      this.scene.setCar(car);
      for (const v of [this.bigMap, this.miniMap]) v.carColor = CARS[car].color;
      for (const v of this.eyes) v.refresh();
    });
    settings.bind(['showLidar'], () => (this.scene.showLidar = this.bigMap.showLidar = this.miniMap.showLidar = settings.get('showLidar')));
    settings.bind(['seeGround', 'seeCars', 'seePeople', 'seeSlots', 'seeLights', 'seePath'], () => {
      const layers = {
        ground: settings.get('seeGround'),
        cars: settings.get('seeCars'),
        people: settings.get('seePeople'),
        slots: settings.get('seeSlots'),
        lights: settings.get('seeLights'),
        path: settings.get('seePath'),
      };
      for (const v of this.eyes) v.setLayers(layers);
    });
    settings.bind(['smoothEyes'], () => {
      this.steady.soft = settings.get('smoothEyes');
      this.steady.reset();
    });
    settings.bind(['assistants'], () => {
      this.steady.assistants.on = settings.get('assistants');
      for (const v of this.eyes) v.refresh();
    });
    settings.bind(['showMap', 'showEyes', 'showGps', 'showCameras'], () => {
      const show = { 'tile-map': settings.get('showMap'), 'tile-eyes': settings.get('showEyes'), 'tile-gps': settings.get('showGps'), cameras: settings.get('showCameras') };
      for (const [id, visible] of Object.entries(show)) byId(id).hidden = !visible;
      byId('screens').hidden = !(show['tile-map'] || show['tile-eyes'] || show['tile-gps']);
      byId('side').hidden = byId('screens').hidden && !show.cameras;
    });
    settings.bind(['showDetails'], () => document.body.classList.toggle('details', settings.get('showDetails')));
    settings.bind(['view', 'eyes'], () => Object.assign(document.body.dataset, { view: settings.get('view'), eyes: settings.get('eyes') }));

    this.bindMain();
    const observer = new ResizeObserver(() => this.layout());
    for (const el of [document.body, this.main, byId('screens'), byId('cameras'), byId('net-gps'), ...document.querySelectorAll('#screens figure')]) observer.observe(el);
    this.layout();
    settings.on(['view', 'eyes'], () => this.layout()); // спрятанный холст не знал своего размера
  }

  /** Видно ли сейчас хоть где-то, что думает сеть. */
  get showsEyes(): boolean {
    const view = this.settings.get('view');
    return view === 'net' || view === 'cab' || this.settings.get('showEyes');
  }

  recenter(): void {
    this.bigMap.recenter();
    this.miniMap.recenter();
  }

  /** sim отличается от session.sim, когда идёт сбор данных или экзамен. */
  draw(session: Session, sim: Simulation, pose: Pose, alpha: number, dt: number, eyes: NeuralDriver | null): void {
    const view = this.settings.get('view');
    const inside = view === 'cab';
    this.lidar.scan(sim.vehicle, sim.city.grid);
    const { parkingWatch: watch } = this;
    const mine = sim === session.sim;
    watch.update(sim, mine && session.driver === 'parking' ? session.parking.state : null, mine && session.driver === 'keyboard', session.paused ? 0 : dt);
    this.scene.farewell = watch.farewell;
    this.scene.render(sim, this.lidar, pose, alpha, dt, view === '3d' || inside ? this.mainRect : null, inside, this.tiles);
    const { target, slot } = session.trip;
    if (view === '2d') this.bigMap.draw(sim, this.lidar, pose, target, slot);
    this.miniMap.draw(sim, this.lidar, pose, target, slot);
    this.gps.draw(sim);

    const thought = eyes?.thought ?? null;
    const missing = !eyes ? 'Нейросеть сейчас не смотрит' : thought ? 'Модель обучена без зрения.\nОбучи её ещё раз' : '';
    if (!this.showsEyes) return;
    this.steady.manoeuvre = { parking: watch.active, spot: (mine && session.parkingOverlay(pose)?.target) || null, farewell: watch.farewell?.angle ?? null };
    this.steady.assistants.helm = session.helm;
    this.steady.update(thought, pose, sim.steps * DT - (1 - alpha) * DT, dt);
    this.ground.update(this.steady);
    const own = mine && thought;
    const parking = own ? session.parkingOverlay(this.steady.pose) : null;
    const weave = own ? this.steadyWeave(session, dt) : null;
    for (const v of this.eyes) v.netDrives = session.neural !== null;
    if (view === 'net' && this.settings.get('eyes') === 'input') {
      this.netInput.draw(thought, eyes ? 'Жду первые кадры' : missing);
      this.netGps.draw(sim);
    } else if (view === 'net') this.bigEyes.draw(missing, parking, weave);
    if (inside && this.dashEyes.draw(missing, parking, weave)) this.scene.refreshScreen();
    this.miniEyes.draw(missing, parking, weave);
  }

  /** Путь шашки пересчитывается заново 10 раз в секунду, поэтому он тоже перетекает, а не прыгает. */
  private steadyWeave(session: Session, dt: number): WeaveOverlay | null {
    const weave = session.weaveOverlay(this.steady.pose);
    if (!weave || !this.steady.soft) {
      this.weavePath.clear();
      return weave;
    }
    this.weavePath.aim(weave.path.map((p) => ({ ...p, heading: 0 })), Infinity);
    this.weavePath.move(dt);
    return { ...weave, path: this.weavePath.points };
  }

  private get eyes(): PerceptionView[] {
    return [this.bigEyes, this.miniEyes, this.dashEyes];
  }

  /** Мышь в 3D и в салоне: поворот камеры, приближение, щелчок по экрану на панели. Карта и экран сети слушают мышь сами. */
  private bindMain(): void {
    const { main, scene } = this;
    const view = () => this.settings.get('view');
    main.addEventListener('pointerdown', (e) => {
      if (e.target !== main || (view() !== '3d' && view() !== 'cab')) return;
      if (view() === 'cab') {
        const box = main.getBoundingClientRect();
        const p = scene.screenPoint(((e.clientX - box.x) / box.width) * 2 - 1, 1 - ((e.clientY - box.y) / box.height) * 2);
        if (p) return this.dashEyes.pick(p.x * DASH.width, p.y * DASH.height);
      }
      main.setPointerCapture(e.pointerId);
    });
    main.addEventListener('pointermove', (e) => {
      if (!main.hasPointerCapture(e.pointerId)) return;
      if (view() === '3d') scene.orbitBy(e.movementX * 0.006);
      if (view() === 'cab') scene.lookBy(e.movementX * 0.004);
    });
    main.addEventListener(
      'wheel',
      (e) => {
        if (view() !== '3d') return;
        e.preventDefault();
        scene.zoomBy(Math.exp(e.deltaY * 0.0015));
      },
      { passive: false },
    );
  }

  /** Размеры читаются только при изменении окна, а не каждый кадр. */
  private layout(): void {
    const rect = (el: HTMLElement): Rect => {
      const r = el.getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height };
    };
    this.scene.resize(innerWidth, innerHeight);
    this.mainRect = rect(this.main);
    for (const id of CAMERA_IDS) this.tiles[id] = rect(byId(`cam-${id}`));
    for (const v of [this.bigMap, this.miniMap, this.bigEyes, this.miniEyes, this.gps, this.netGps]) v.resize();
  }
}
