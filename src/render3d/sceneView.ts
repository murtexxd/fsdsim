import * as THREE from 'three';
import { clamp, lerp, wrapAngle } from '../core/math.ts';
import type { Simulation } from '../core/simulation.ts';
import type { Pose } from '../core/vehicle.ts';
import { Glide } from '../neural/eyeCamera.ts';
import type { Farewell } from '../parking/parkingWatch.ts';
import type { Lidar } from '../sensors/lidar.ts';
import type { City } from '../world/city.ts';
import { CAMERA_IDS, CameraRig, type CameraId } from './cameraRig.ts';
import { CarMesh } from './carMesh.ts';
import { COCKPIT_LAYER, Cockpit, DRIVER_EYE } from './cockpit.ts';
import { addDetails, buildSky } from './cityDetails.ts';
import { buildCityMesh, disposeGroup } from './cityMesh.ts';
import { Nearby } from './nearby.ts';
import { DETAIL_LAYER, detail } from './surface.ts';
import { TrafficMesh } from './trafficMesh.ts';
import type { CarId } from '../render/cars.ts';
import { COLORS } from '../render/palette.ts';

/** Слой с подсказками (маршрут, лучи): его видит только внешняя камера, не датчики машины. */
const OVERLAY_LAYER = 1;
/** Дальше всё полностью скрыто дымкой, поэтому там ничего не рисуем, м. */
const VIEW_DISTANCE = 420;
const MAX_DOTS = 60;
const SHADOW_SIZE = 70;
/** Обзор водителя по горизонтали: в него входят и дорога, и экран на панели. */
const CABIN_FOV = THREE.MathUtils.degToRad(84);
const LOOK_LIMIT = 1.3;
/** Прощальный вид: расстояние до машины, м, время перелёта, с, и насколько камера покачивается вокруг, рад. */
const BYE = { near: 4, far: 6.4, time: 2.6, sway: 0.17, pace: 0.3 };

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Вся 3D-графика на одном холсте: главный вид и окошки камер в заданных прямоугольниках. */
export class SceneView {
  showLidar = false;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene = new THREE.Scene();
  private readonly chase = new THREE.PerspectiveCamera(55, 1, 0.3, VIEW_DISTANCE);
  private readonly cabin = new THREE.PerspectiveCamera(60, 1, 0.12, VIEW_DISTANCE);
  private cockpit: Cockpit | null = null;
  private picture: HTMLCanvasElement | null = null;
  private model: CarId;
  /** Куда повёрнута голова водителя. */
  private look = 0;
  private readonly sun = new THREE.DirectionalLight('#fff3df', 2.4);
  private readonly car: CarMesh;
  private readonly rig: CameraRig;
  private readonly dots: THREE.InstancedMesh;
  private readonly rays: THREE.LineSegments<THREE.BufferGeometry, THREE.LineBasicMaterial>;
  private readonly traffic = new TrafficMesh();
  private cityMesh: THREE.Group | null = null;
  private near = new Nearby();
  private readonly sky = buildSky();
  private city: City | null = null;

  private readonly blitScene = new THREE.Scene();
  private readonly blitCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private readonly blitMaterial = new THREE.MeshBasicMaterial();

  /** Сняты ли в этом кадре картинки для нейросети. */
  private captured = false;
  private yaw = 0;
  private orbit = 0;
  private distance = 11;
  /** Машина припаркована и стоит: внешняя камера облетает её и смотрит спереди сбоку. */
  farewell: Farewell | null = null;
  private readonly bye = new Glide(0);
  /** Куда облетает и во сколько раз человек отодвинул камеру колесом. */
  private flight = { turn: 0, side: 1, distance: BYE.far, clock: 0, zoom: 1, on: false };
  private height = 0;
  private width = 0;

  constructor(canvas: HTMLCanvasElement, sim: Simulation, lidar: Lidar, model: CarId = 'classic') {
    this.model = model;
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    this.renderer.shadowMap.enabled = true;
    // Тени считаются один раз за кадр и общие для всех камер.
    this.renderer.shadowMap.autoUpdate = false;

    this.scene.background = new THREE.Color(COLORS.sky);
    this.scene.fog = new THREE.Fog(COLORS.sky, 120, VIEW_DISTANCE);
    this.scene.add(new THREE.HemisphereLight('#e6f1f8', '#8a8f7a', 1.7), this.sun, this.sun.target);
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(2048, 2048);
    this.sun.shadow.normalBias = 0.05;
    Object.assign(this.sun.shadow.camera, {
      left: -SHADOW_SIZE,
      right: SHADOW_SIZE,
      top: SHADOW_SIZE,
      bottom: -SHADOW_SIZE,
      far: 250,
    });

    this.car = new CarMesh(sim.vehicle.params, model);
    this.rig = new CameraRig(this.car.root);
    this.scene.add(this.car.root, this.traffic.root, this.sky);

    const dot = new THREE.CircleGeometry(0.28, 12).rotateX(-Math.PI / 2);
    this.dots = new THREE.InstancedMesh(dot, new THREE.MeshBasicMaterial({ color: COLORS.route }), MAX_DOTS);
    const rayGeometry = new THREE.BufferGeometry();
    rayGeometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(lidar.rays * 6), 3));
    this.rays = new THREE.LineSegments(
      rayGeometry,
      new THREE.LineBasicMaterial({ color: COLORS.lidar, transparent: true, opacity: 0.55 }),
    );
    for (const o of [this.dots, this.rays]) {
      o.layers.set(OVERLAY_LAYER);
      o.frustumCulled = false;
      this.scene.add(o);
    }
    this.chase.layers.enable(OVERLAY_LAYER);
    this.cabin.layers.enable(OVERLAY_LAYER);
    this.cabin.layers.enable(COCKPIT_LAYER);
    this.chase.layers.enable(DETAIL_LAYER);
    this.cabin.layers.enable(DETAIL_LAYER);
    this.car.body.add(this.cabin);
    this.blitScene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.blitMaterial));
  }

  private showCity(city: City): void {
    if (city === this.city) return;
    this.city = city;
    if (this.cityMesh) {
      this.scene.remove(this.cityMesh, this.near.root);
      disposeGroup(this.cityMesh);
      this.near.dispose();
    }
    this.near = new Nearby();
    this.cityMesh = buildCityMesh(city, this.near);
    addDetails(this.near, city);
    this.scene.add(this.cityMesh, this.near.root);
  }

  resize(width: number, height: number): void {
    this.width = width;
    this.height = height;
    this.renderer.setSize(width, height, false);
  }

  /** Ставит в салон экран с этой картинкой. */
  addScreen(picture: HTMLCanvasElement): void {
    this.picture = picture;
    this.cockpit?.dispose();
    this.cockpit = new Cockpit(picture, this.rig.targets.rear.texture, this.model);
    this.car.body.add(this.cockpit.root);
  }

  /** Меняет машину и её салон. */
  setCar(model: CarId): void {
    if (model === this.model) return;
    this.model = model;
    this.car.show(model);
    if (this.picture) this.addScreen(this.picture);
  }

  refreshScreen(): void {
    this.cockpit?.refreshScreen();
  }

  /** Точка экрана в салоне под курсором, доли от 0 до 1 слева и сверху. x и y от -1 до 1, y вверх. */
  screenPoint(x: number, y: number): { x: number; y: number } | null {
    if (!this.cockpit) return null;
    const ray = new THREE.Raycaster();
    ray.layers.set(COCKPIT_LAYER);
    ray.setFromCamera(new THREE.Vector2(x, y), this.cabin);
    const uv = ray.intersectObject(this.cockpit.screen)[0]?.uv;
    return uv ? { x: uv.x, y: 1 - uv.y } : null;
  }

  lookBy(angle: number): void {
    this.look = clamp(this.look + angle, -LOOK_LIMIT, LOOK_LIMIT);
  }

  /** Поворот и приближение внешней камеры мышью. */
  orbitBy(angle: number): void {
    this.orbit = wrapAngle(this.orbit + angle);
  }

  zoomBy(factor: number): void {
    if (this.farewell) this.flight.zoom = clamp(this.flight.zoom * factor, 0.6, 6);
    else this.distance = clamp(this.distance * factor, 5, 90);
  }

  /** Ставит внешнюю камеру сразу за машину, без плавного доворота. */
  snapCamera(heading: number): void {
    this.yaw = heading;
    this.orbit = 0;
    this.look = 0;
    this.bye.to(0, 1, Infinity);
    this.flight.on = false;
  }

  private setPose(pose: Pose): void {
    this.car.setPose(pose);
    this.near.update(pose.x, pose.y);
    this.sky.position.set(pose.x, 0, pose.y);
    this.sun.position.set(pose.x + 60, 110, pose.y + 35);
    this.sun.target.position.set(pose.x, 0, pose.y);
  }

  /** Снимает кадры для нейросети точно в текущий момент симуляции. */
  captureSensors(sim: Simulation): Uint8Array {
    this.prepareCapture(sim);
    return this.rig.captureSensors(this.renderer, this.scene);
  }

  /** Момент тот же, но сами кадры приходят чуть позже, без остановки страницы. */
  captureSensorsSoon(sim: Simulation): Promise<Uint8Array> {
    this.prepareCapture(sim);
    return this.rig.captureSensorsSoon(this.renderer, this.scene);
  }

  private prepareCapture(sim: Simulation): void {
    const v = sim.vehicle;
    this.showCity(sim.city);
    this.setPose(v);
    this.traffic.update(sim.traffic, v.x, v.y, 1);
    this.renderer.shadowMap.needsUpdate = true;
    this.renderer.setScissorTest(false);
    this.captured = true;
  }

  /** main = null, когда главный вид занят 2D-картой. */
  render(sim: Simulation, lidar: Lidar, pose: Pose, alpha: number, dt: number, main: Rect | null, inside: boolean, tiles: Record<CameraId, Rect>): void {
    const { renderer } = this;
    this.showCity(sim.city);
    this.setPose(pose);
    this.traffic.update(sim.traffic, pose.x, pose.y, alpha);
    // В кадре, где уже снимали для нейросети, тени готовы, а окошко камеры обновится в следующем: так тяжёлых кадров нет.
    if (!this.captured) {
      renderer.shadowMap.needsUpdate = true;
      this.rig.renderNext(renderer, this.scene);
    }
    this.captured = false;

    renderer.setScissorTest(false);
    renderer.setClearColor('#15181b');
    renderer.setViewport(0, 0, this.width, this.height);
    renderer.clear();
    renderer.setScissorTest(true);

    if (main) {
      this.updateOverlay(sim, lidar, pose);
      if (inside) this.updateCabin(sim, pose, main);
      else this.updateChase(pose, dt, main);
      this.setRegion(main);
      this.car.cabin.visible = !inside;
      // Из салона крен заметнее, поэтому там он мягче, чтобы не укачивало.
      const lean = inside ? 0.5 : 1.3;
      this.car.tilt(sim.vehicle.roll * lean, sim.vehicle.pitch * lean);
      detail.value = 1;
      renderer.shadowMap.needsUpdate = true; // тени от подробных предметов: камеры сети видят тени от простых
      renderer.render(this.scene, inside ? this.cabin : this.chase);
      this.car.tilt(0, 0); // камеры датчиков закреплены ровно
      detail.value = 0; // камеры машины видят мир без рисунка, как при обучении
      this.car.cabin.visible = true; // камерам датчиков и теням машина нужна целиком
    }
    for (const id of CAMERA_IDS) {
      if (tiles[id].width < 1) continue;
      const { texture, width, height } = this.rig.targets[id];
      cropToFill(texture, width / height, tiles[id].width / tiles[id].height);
      this.blitMaterial.map = texture;
      this.setRegion(tiles[id]);
      renderer.render(this.blitScene, this.blitCamera);
    }
  }

  private setRegion(r: Rect): void {
    const y = this.height - r.y - r.height; // у WebGL ноль внизу
    this.renderer.setViewport(r.x, y, r.width, r.height);
    this.renderer.setScissor(r.x, y, r.width, r.height);
  }

  private updateCabin(sim: Simulation, pose: Pose, main: Rect): void {
    const { cabin } = this;
    this.cockpit?.update(pose.steer, sim.vehicle.speed);
    // Зеркалам нужен весь кадр задней камеры, а окошко снизу обрезает его под себя.
    const { texture } = this.rig.targets.rear;
    texture.repeat.set(1, 1);
    texture.offset.set(0, 0);
    cabin.position.copy(DRIVER_EYE);
    // Камера смотрит вдоль -z, а машина едет вдоль +x. Взгляд чуть вниз и вправо, к экрану.
    cabin.rotation.set(-0.1, -Math.PI / 2 - 0.13 - this.look, 0, 'YXZ');
    cabin.aspect = main.width / main.height;
    cabin.fov = clamp(THREE.MathUtils.radToDeg(2 * Math.atan(Math.tan(CABIN_FOV / 2) / cabin.aspect)), 45, 80);
    cabin.updateProjectionMatrix();
  }

  private updateChase(pose: Pose, dt: number, main: Rect): void {
    this.yaw += wrapAngle(pose.heading - this.yaw) * (1 - Math.exp(-dt * 4));
    const { flight, farewell } = this;
    if (farewell && !flight.on) {
      const { angle, clear } = farewell;
      const turn = wrapAngle(Math.PI + angle + pose.heading - this.yaw - this.orbit);
      this.flight = { turn, side: Math.sign(angle), distance: clamp(clear - 0.7, BYE.near, BYE.far), clock: 0, zoom: 1, on: true };
    }
    if (!farewell) flight.on = false;
    this.bye.to(farewell ? 1 : 0, farewell ? BYE.time : 1.4, dt);
    const { turn, side, distance, clock, zoom } = this.flight;
    this.flight.clock += dt;
    const k = this.bye.value;
    const a = this.yaw + this.orbit + k * (turn - side * BYE.sway * (1 - Math.cos(clock * BYE.pace)));
    const d = lerp(this.distance, distance * zoom, k);
    const z = pose.z ?? 0;
    // Чем теснее, тем выше камера, а в полёте она проходит над соседями.
    const up = lerp(1.2 + this.distance * 0.42, 1.7 + (BYE.far - distance) * 0.5 + (zoom - 1) * 2, k) + 2 * Math.sin(Math.PI * clamp(k, 0, 1));
    const ahead = lerp(3, 0, k);
    this.chase.position.set(pose.x - Math.cos(a) * d, z + Math.max(up, 0.6), pose.y - Math.sin(a) * d);
    this.chase.lookAt(pose.x + Math.cos(a) * ahead, z + lerp(1.2, 0.7, k), pose.y + Math.sin(a) * ahead);
    this.chase.aspect = main.width / main.height;
    this.chase.updateProjectionMatrix();
  }

  private updateOverlay(sim: Simulation, lidar: Lidar, pose: Pose): void {
    const m = new THREE.Matrix4();
    let n = 0;
    let z = pose.z ?? 0;
    sim.route.forEachAhead(100, (x, y) => {
      z = sim.city.roads.heightAt(x, y, z);
      if (n < MAX_DOTS) this.dots.setMatrixAt(n++, m.makeTranslation(x, z + 0.08, y));
    });
    this.dots.count = n;
    this.dots.visible = this.bye.value < 0.5;
    this.dots.instanceMatrix.needsUpdate = true;

    this.rays.visible = this.showLidar;
    if (!this.showLidar) return;
    const position = this.rays.geometry.getAttribute('position');
    for (let i = 0; i < lidar.rays; i++) {
      const a = pose.heading + lidar.angle(i);
      const d = lidar.distances[i];
      position.setXYZ(i * 2, pose.x, (pose.z ?? 0) + 0.7, pose.y);
      position.setXYZ(i * 2 + 1, pose.x + Math.cos(a) * d, (pose.z ?? 0) + 0.7, pose.y + Math.sin(a) * d);
    }
    position.needsUpdate = true;
  }
}

/** Обрезает кадр по центру под форму окошка, чтобы картинка не сплющивалась. */
function cropToFill(texture: THREE.Texture, source: number, tile: number): void {
  texture.repeat.set(Math.min(tile / source, 1), Math.min(source / tile, 1));
  texture.offset.set((1 - texture.repeat.x) / 2, (1 - texture.repeat.y) / 2);
}
