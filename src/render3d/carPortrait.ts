import * as THREE from 'three';
import { DEFAULT_VEHICLE } from '../core/vehicle.ts';
import type { CarId } from '../render/cars.ts';
import type { Eye, OwnCar } from '../render2d/perceptionView.ts';
import { CarMesh } from './carMesh.ts';
import { DETAIL_LAYER } from './surface.ts';

/** Сторона картинки, пикселей. */
const SIZE = 512;
const NEAR = 0.3;
/** Углы коробки, в которую помещается любая машина с тенью, м. */
const CORNERS = [-2.6, 2.6].flatMap((x) => [-1.35, 1.35].flatMap((z) => [0, 1.5].map((y) => [x, y, z] as const)));

/** Наша машина на экране «Глазами сети»: та же модель, что и в 3D, снятая ровно оттуда, откуда смотрит экран. */
export class CarPortrait implements OwnCar {
  private readonly renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true });
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.PerspectiveCamera();
  private readonly car: CarMesh;

  constructor(model: CarId) {
    this.renderer.setSize(SIZE, SIZE, false);
    this.car = new CarMesh(DEFAULT_VEHICLE, model);
    const sun = new THREE.DirectionalLight('#fff3df', 2.4);
    sun.position.set(-20, 50, 30);
    this.scene.add(this.car.root, sun, new THREE.HemisphereLight('#e6f1f8', '#8a8f7a', 1.9));
    this.camera.layers.set(DETAIL_LAYER);
    for (const o of this.scene.children) if (o instanceof THREE.Light) o.layers.enable(DETAIL_LAYER);
  }

  show(model: CarId): void {
    this.car.show(model);
  }

  /** x и y: где на экране ось взгляда. */
  draw(ctx: CanvasRenderingContext2D, eye: Eye, x: number, y: number, steer: number): void {
    const { camera, car, renderer, scene } = this;
    const { back, height, side, cos, sin, yaw, focus } = eye;
    const [c, s] = [Math.cos(yaw), Math.sin(yaw)];
    camera.position.set(-back * c - side * s, height, -back * s + side * c);
    camera.up.set(c * sin, cos, s * sin);
    camera.lookAt(camera.position.x + c * cos, height - sin, camera.position.z + s * cos);
    camera.updateMatrixWorld();

    // Снимаем только квадрат вокруг машины. Координаты: наклоны лучей от оси взгляда.
    let [left, right, low, high] = [Infinity, -Infinity, Infinity, -Infinity];
    const p = new THREE.Vector3();
    for (const corner of CORNERS) {
      p.set(...corner).applyMatrix4(camera.matrixWorldInverse);
      const depth = Math.max(-p.z, 0.5);
      [left, right] = [Math.min(left, p.x / depth), Math.max(right, p.x / depth)];
      [low, high] = [Math.min(low, p.y / depth), Math.max(high, p.y / depth)];
    }
    const half = Math.max(right - left, high - low) / 2;
    const [mx, my] = [(left + right) / 2, (low + high) / 2];
    camera.projectionMatrix.makePerspective((mx - half) * NEAR, (mx + half) * NEAR, (my + half) * NEAR, (my - half) * NEAR, NEAR, 200);
    camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();

    car.setPose({ x: 0, y: 0, heading: 0, steer });
    renderer.render(scene, camera);
    ctx.drawImage(renderer.domElement, x + (mx - half) * focus, y - (my + half) * focus, half * 2 * focus, half * 2 * focus);
  }
}
