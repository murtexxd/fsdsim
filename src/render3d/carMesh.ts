import * as THREE from 'three';
import type { Pose, VehicleParams } from '../core/vehicle.ts';
import { COLORS } from '../render/palette.ts';
import { Model } from './model.ts';
import { DETAIL_LAYER } from './surface.ts';

const WHEEL_RADIUS = 0.34;

/** Мелочи снаружи: стёкла, зеркала, бамперы, номера. Видны только человеку и только снаружи. */
function exterior(L: number, W: number): THREE.Mesh {
  const glass = '#54707f';
  const trim = '#202428';
  const m = new Model()
    .box(trim, 0.14, 0.2, W + 0.03, L / 2 + 0.01, 0.42, 0)
    .box(trim, 0.14, 0.2, W + 0.03, -L / 2 - 0.01, 0.42, 0)
    .box('#15181a', 0.04, 0.13, 0.7, L / 2 + 0.01, 0.68, 0)
    .box('#f0f1ee', 0.03, 0.12, 0.5, L / 2 + 0.09, 0.44, 0)
    .box('#f0f1ee', 0.03, 0.12, 0.5, -L / 2 - 0.09, 0.44, 0)
    .box(glass, 0.03, 0.3, W * 0.76, -0.25 + L * 0.24 + 0.005, 1.1, 0)
    .box(glass, 0.03, 0.26, W * 0.76, -0.25 - L * 0.24 - 0.005, 1.11, 0)
    .box(COLORS.car, 0.12, 0.05, W * 0.86, -L / 2 + 0.05, 0.91, 0)
    .box('#ff5a45', 0.04, 0.04, 0.5, -1.27, 1.33, 0);
  for (const side of [-1, 1]) {
    for (const x of [-0.72, 0.2]) m.box(glass, 0.8, 0.26, 0.02, x, 1.11, side * W * 0.421);
    m.box(COLORS.car, 0.2, 0.13, 0.2, 0.72, 0.98, side * (W / 2 + 0.08));
    m.box('#a8371c', 0.015, 0.42, 0.01, 0.62, 0.62, side * (W / 2 + 0.003));
    m.box('#a8371c', 0.015, 0.42, 0.01, -0.35, 0.62, side * (W / 2 + 0.003));
    m.box(trim, 0.16, 0.03, 0.03, -0.18, 0.76, side * (W / 2 + 0.01));
    m.box(trim, 2, 0.1, 0.04, 0, 0.36, side * (W / 2 + 0.01));
  }
  const mesh = new THREE.Mesh(m.build(), new THREE.MeshLambertMaterial({ vertexColors: true }));
  mesh.layers.set(DETAIL_LAYER);
  return mesh;
}

/** Машина из простых форм. Локальная ось +x это направление движения. */
export class CarMesh {
  readonly root = new THREE.Group();
  /** Кузов на пружинах, вместе с салоном. Колёса в нём не участвуют. */
  readonly body = new THREE.Group();
  /** Кабина снаружи. Из салона её не рисуем, иначе крыша закрывает дорогу. */
  readonly cabin = new THREE.Group();
  private readonly steered: THREE.Object3D[] = [];
  private readonly wheels: THREE.Object3D[] = [];
  private lastX = 0;
  private lastZ = 0;

  constructor(params: VehicleParams) {
    const { length: L, width: W, wheelbase } = params;
    const box = (w: number, h: number, d: number, color: string, x: number, y: number, z = 0, parent: THREE.Group = this.body) => {
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), new THREE.MeshLambertMaterial({ color }));
      mesh.position.set(x, y, z);
      mesh.castShadow = true;
      parent.add(mesh);
    };
    box(L, 0.55, W, COLORS.car, 0, 0.6);
    box(L * 0.48, 0.42, W * 0.84, COLORS.carDark, -0.25, 1.08, 0, this.cabin);
    box(L * 0.4, 0.06, W * 0.8, COLORS.car, -0.25, 1.32, 0, this.cabin);
    this.body.add(this.cabin);
    this.root.add(this.body);
    this.cabin.add(exterior(L, W));
    box(L * 0.27, 0.02, 0.4, COLORS.marking, 1.4, 0.885);
    for (const side of [-1, 1]) {
      box(0.06, 0.16, 0.4, '#fff6d6', L / 2, 0.68, side * 0.6);
      box(0.06, 0.16, 0.4, '#a81414', -L / 2, 0.68, side * 0.6);
    }

    const tire = new THREE.CylinderGeometry(WHEEL_RADIUS, WHEEL_RADIUS, 0.24, 14).rotateX(Math.PI / 2);
    const rim = new THREE.BoxGeometry(WHEEL_RADIUS * 1.3, 0.1, 0.26);
    const dark = new THREE.MeshLambertMaterial({ color: '#17191b' });
    const light = new THREE.MeshLambertMaterial({ color: '#b8bcc0' });
    for (const front of [1, -1]) {
      for (const side of [-1, 1]) {
        const pivot = new THREE.Group();
        pivot.position.set((front * wheelbase) / 2, WHEEL_RADIUS, side * (W / 2 - 0.08));
        const wheel = new THREE.Group();
        wheel.add(new THREE.Mesh(tire, dark), new THREE.Mesh(rim, light));
        pivot.add(wheel);
        this.root.add(pivot);
        this.wheels.push(wheel);
        if (front > 0) this.steered.push(pivot);
      }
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
    this.root.position.set(pose.x, 0, pose.y);
    this.root.rotation.y = -pose.heading;
    for (const p of this.steered) p.rotation.y = -pose.steer;
    for (const w of this.wheels) w.rotation.z -= (forward / WHEEL_RADIUS) % (Math.PI * 2);
    this.root.updateMatrixWorld();
  }
}
