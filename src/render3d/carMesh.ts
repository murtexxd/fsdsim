import * as THREE from 'three';
import type { Pose, VehicleParams } from '../core/vehicle.ts';
import { CARS, type CarId } from '../render/cars.ts';
import { COLORS } from '../render/palette.ts';
import { carShape, glassMaterial, paintMaterial, underShade, WHEEL, wheelShape } from './carShape.ts';
import { caliper, sportShape, sportWheel } from './sportShape.ts';
import { DETAIL_LAYER, SENSOR_LAYER } from './surface.ts';

const WHEEL_RADIUS = WHEEL;

/** Наша машина: подробная для человека и из простых коробок для камер сети. Локальная ось +x это направление движения. */
export class CarMesh {
  readonly root = new THREE.Group();
  /** Кузов на пружинах, вместе с салоном. Колёса в нём не участвуют. */
  readonly body = new THREE.Group();
  /** Кабина снаружи. Из салона её не рисуем, иначе крыша закрывает дорогу. */
  readonly cabin = new THREE.Group();
  private readonly steered: THREE.Object3D[] = [];
  private readonly wheels: THREE.Object3D[] = [];
  /** Стойки колёс: поворачиваются, но не крутятся. */
  private readonly pivots: { group: THREE.Group; wheel: THREE.Group; side: number }[] = [];
  /** То, что видит человек: меняется вместе с выбранной машиной. Камеры сети всегда видят простую. */
  private readonly shown: THREE.Mesh[] = [];
  private readonly paint = paintMaterial();
  private readonly glass = glassMaterial();
  private readonly matte = new THREE.MeshLambertMaterial({ vertexColors: true });
  private readonly brake = new THREE.MeshLambertMaterial({ color: '#a81414' });
  private lastX = 0;
  private lastZ = 0;

  constructor(params: VehicleParams, model: CarId) {
    const { length: L, width: W, wheelbase } = params;
    const box = (w: number, h: number, d: number, color: string, x: number, y: number, z = 0, parent: THREE.Group = this.body) => {
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), new THREE.MeshLambertMaterial({ color }));
      mesh.position.set(x, y, z);
      mesh.castShadow = true;
      mesh.layers.set(SENSOR_LAYER);
      parent.add(mesh);
    };
    box(L, 0.55, W, COLORS.car, 0, 0.6);
    box(L * 0.48, 0.42, W * 0.84, COLORS.carDark, -0.25, 1.08, 0, this.cabin);
    box(L * 0.4, 0.06, W * 0.8, COLORS.car, -0.25, 1.32, 0, this.cabin);
    this.body.add(this.cabin);
    this.root.add(this.body);
    box(L * 0.27, 0.02, 0.4, COLORS.marking, 1.4, 0.885);
    for (const side of [-1, 1]) {
      box(0.06, 0.16, 0.4, '#fff6d6', L / 2, 0.68, side * 0.6);
      box(0.06, 0.16, 0.4, '#a81414', -L / 2, 0.68, side * 0.6);
    }

    const shade = underShade();
    const below = fine(shade.geometry, shade.material);
    below.castShadow = false;
    this.root.add(below);

    const tire = new THREE.CylinderGeometry(WHEEL_RADIUS, WHEEL_RADIUS, 0.24, 14).rotateX(Math.PI / 2);
    const rim = new THREE.BoxGeometry(WHEEL_RADIUS * 1.3, 0.1, 0.26);
    const dark = new THREE.MeshLambertMaterial({ color: '#17191b' });
    const light = new THREE.MeshLambertMaterial({ color: '#b8bcc0' });
    for (const front of [1, -1]) {
      for (const side of [-1, 1]) {
        const pivot = new THREE.Group();
        pivot.position.set((front * wheelbase) / 2, WHEEL_RADIUS, side * (W / 2 - 0.08));
        const wheel = new THREE.Group();
        const simple = [new THREE.Mesh(tire, dark), new THREE.Mesh(rim, light)];
        for (const mesh of simple) mesh.layers.set(SENSOR_LAYER);
        wheel.add(...simple);
        pivot.add(wheel);
        this.root.add(pivot);
        this.wheels.push(wheel);
        this.pivots.push({ group: pivot, wheel, side });
        if (front > 0) this.steered.push(pivot);
      }
    }
    this.show(model);
  }

  /** Меняет машину для человека. Размеры для столкновений и кадры сети остаются прежними. */
  show(model: CarId): void {
    for (const mesh of this.shown) {
      mesh.removeFromParent();
      mesh.geometry.dispose();
    }
    this.shown.length = 0;
    const put = (parent: THREE.Object3D, geometry: THREE.BufferGeometry, material: THREE.Material) => {
      const mesh = fine(geometry, material);
      parent.add(mesh);
      this.shown.push(mesh);
      return mesh;
    };
    this.paint.color.set(CARS[model].color);
    const sport = model === 'classic' ? null : sportShape(model);
    const shape = sport ?? carShape('sedan');
    put(this.body, sport ? shape.body : openTop(shape.body), this.paint);
    put(this.body, shape.trim, this.matte);
    put(this.body, shape.brake, this.brake);
    put(this.cabin, shape.roof, this.paint);
    put(this.cabin, shape.glass, this.glass);
    put(this.cabin, shape.mirrors, this.matte);
    for (const { group, wheel, side } of this.pivots) {
      if (!sport) {
        put(wheel, wheelShape(side, 40), this.matte);
        continue;
      }
      // Стойка стоит на месте простого колеса, а подробное сдвигается к краю арки.
      const out = side * sport.wheel.track - group.position.z;
      put(wheel, sportWheel(side, sport.wheel), this.matte).position.z = out;
      put(group, caliper(side, sport.wheel.caliper), this.matte).position.z = out;
    }
  }

  /** Крен вправо и подъём носа, рад. */
  tilt(roll: number, pitch: number): void {
    this.body.rotation.set(roll, 0, pitch);
    this.root.updateMatrixWorld();
  }

  setPose(pose: Pose): void {
    const forward = (pose.x - this.lastX) * Math.cos(pose.heading) + (pose.y - this.lastZ) * Math.sin(pose.heading);
    this.lastX = pose.x;
    this.lastZ = pose.y;
    this.root.position.set(pose.x, pose.z ?? 0, pose.y);
    this.root.rotation.set(0, -pose.heading, pose.slope ?? 0, 'YZX');
    for (const p of this.steered) p.rotation.y = -pose.steer;
    for (const w of this.wheels) w.rotation.z -= (forward / WHEEL_RADIUS) % (Math.PI * 2);
    this.root.updateMatrixWorld();
  }
}

/** Деталь, которую видит только человек. */
function fine(geometry: THREE.BufferGeometry, material: THREE.Material): THREE.Mesh {
  const mesh = new THREE.Mesh(geometry, material);
  mesh.layers.set(DETAIL_LAYER);
  mesh.castShadow = true;
  return mesh;
}

/** Убирает крышку кузова под кабиной: снаружи её не видно, а в салоне она закрывала бы пол. */
function openTop(body: THREE.BufferGeometry): THREE.BufferGeometry {
  const at = body.getAttribute('position');
  const normal = body.getAttribute('normal');
  const keep: number[] = [];
  for (let i = 0; i < at.count; i += 3) {
    const x = (at.getX(i) + at.getX(i + 1) + at.getX(i + 2)) / 3;
    if (normal.getY(i) < 0.7 || at.getY(i) < 0.8 || Math.abs(x + 0.2) > 0.85) keep.push(i, i + 1, i + 2);
  }
  body.setIndex(keep);
  return body;
}
