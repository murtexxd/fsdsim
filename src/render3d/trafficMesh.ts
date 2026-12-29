import * as THREE from 'three';
import { lerp, lerpAngle } from '../core/math.ts';
import { DEFAULT_VEHICLE } from '../core/vehicle.ts';
import { CARS, COLORS, LIGHTS, PEDESTRIANS, pick } from '../render/palette.ts';
import type { Traffic } from '../traffic/traffic.ts';
import { DIR_X, DIR_Y } from '../world/roadNetwork.ts';
import type { Light } from '../world/signals.ts';
import { carTrim } from './cityDetails.ts';
import { DETAIL_LAYER } from './surface.ts';

const MAX_CARS = 80;
const MAX_PEDESTRIANS = 200;
const MAX_LAMPS = 1500;
/** На каком расстоянии от машины рисуются огни светофоров, м. */
const LAMP_RANGE = 230;
const LAMPS: Light[] = ['red', 'yellow', 'green'];
const LAMP_OFF = new THREE.Color('#1a1c1e');
const LAMP_ON = { red: new THREE.Color(LIGHTS.red), yellow: new THREE.Color(LIGHTS.yellow), green: new THREE.Color(LIGHTS.green) };

type Part = { mesh: THREE.InstancedMesh; local: THREE.Matrix4 };

/** Машины, пешеходы и огни светофоров. Каждая деталь всех машин рисуется одним вызовом. */
export class TrafficMesh {
  readonly root = new THREE.Group();
  private readonly body: Part;
  private readonly brake: Part;
  private readonly roof: Part;
  private readonly carParts: Part[];
  private readonly coat: THREE.InstancedMesh;
  private readonly head: THREE.InstancedMesh;
  private readonly legs: THREE.InstancedMesh;
  private readonly lamps: THREE.InstancedMesh;
  private readonly m = new THREE.Matrix4();
  private readonly frame = new THREE.Matrix4();
  private readonly color = new THREE.Color();

  constructor() {
    const { length: L, width: W, wheelbase } = DEFAULT_VEHICLE;
    const part = (w: number, h: number, d: number, color: string, x: number, y: number): Part => ({
      mesh: this.add(new THREE.BoxGeometry(w, h, d), new THREE.MeshLambertMaterial({ color }), MAX_CARS),
      local: new THREE.Matrix4().makeTranslation(x, y, 0),
    });
    this.body = part(L, 0.55, W, '#ffffff', 0, 0.6);
    this.brake = part(0.06, 0.18, W * 0.9, '#ffffff', -L / 2, 0.7);
    this.carParts = [
      this.body,
      this.brake,
      part(L * 0.48, 0.45, W * 0.84, COLORS.carDark, -0.25, 1.1),
      part(0.06, 0.16, W * 0.85, '#fff6d6', L / 2, 0.68),
      part(0.68, 0.6, W + 0.04, '#17191b', wheelbase / 2, 0.32),
      part(0.68, 0.6, W + 0.04, '#17191b', -wheelbase / 2, 0.32),
    ];
    // Мелочи видит только человек.
    const { roof, trim } = carTrim();
    const extra = (geometry: THREE.BufferGeometry, material: THREE.Material): Part => {
      const mesh = this.add(geometry, material, MAX_CARS);
      mesh.layers.set(DETAIL_LAYER);
      mesh.castShadow = false;
      return { mesh, local: new THREE.Matrix4() };
    };
    this.roof = extra(roof, new THREE.MeshLambertMaterial());
    this.carParts.push(this.roof, extra(trim, new THREE.MeshLambertMaterial({ vertexColors: true })));

    const person = (geometry: THREE.BufferGeometry, color: string) =>
      this.add(geometry, new THREE.MeshLambertMaterial({ color }), MAX_PEDESTRIANS);
    this.legs = person(new THREE.BoxGeometry(0.28, 0.85, 0.3).translate(0, 0.43, 0), '#33383d');
    this.coat = person(new THREE.BoxGeometry(0.36, 0.7, 0.52).translate(0, 1.18, 0), '#ffffff');
    // Фигурки безликие: голова того же цвета, что и одежда.
    this.head = person(new THREE.SphereGeometry(0.17, 10, 8).translate(0, 1.7, 0), '#ffffff');

    const lamp = new THREE.CircleGeometry(0.3, 14).rotateY(-Math.PI / 2);
    this.lamps = this.add(lamp, new THREE.MeshBasicMaterial(), MAX_LAMPS);
    this.lamps.castShadow = false;
  }

  /** alpha: доля шага физики между прошлым и текущим положением, для плавности. */
  update(traffic: Traffic, centerX: number, centerY: number, alpha: number): void {
    const { m, frame, color } = this;
    traffic.cars.slice(0, MAX_CARS).forEach((car, i) => {
      const v = car.vehicle;
      frame.makeRotationY(-lerpAngle(car.prevHeading, v.heading, alpha));
      frame.setPosition(lerp(car.prevX, v.x, alpha), 0, lerp(car.prevY, v.y, alpha));
      for (const { mesh, local } of this.carParts) mesh.setMatrixAt(i, m.multiplyMatrices(frame, local));
      this.body.mesh.setColorAt(i, color.set(pick(CARS, car.tint)));
      this.roof.mesh.setColorAt(i, color);
      this.brake.mesh.setColorAt(i, color.set(car.action.throttle < -0.02 || v.speed < 0.3 ? '#ff2a1a' : '#6b1512'));
    });
    for (const { mesh } of this.carParts) commit(mesh, Math.min(traffic.cars.length, MAX_CARS));

    traffic.pedestrians.slice(0, MAX_PEDESTRIANS).forEach((p, i) => {
      if (p.vx !== 0 || p.vy !== 0) frame.makeRotationY(-Math.atan2(p.vy, p.vx));
      else frame.identity();
      frame.setPosition(lerp(p.prevX, p.x, alpha), 0.05, lerp(p.prevY, p.y, alpha));
      color.set(pick(PEDESTRIANS, p.tint));
      for (const mesh of [this.legs, this.coat, this.head]) mesh.setMatrixAt(i, frame);
      this.coat.setColorAt(i, color);
      this.head.setColorAt(i, color);
    });
    for (const mesh of [this.legs, this.coat, this.head]) commit(mesh, Math.min(traffic.pedestrians.length, MAX_PEDESTRIANS));

    this.updateLamps(traffic, centerX, centerY);
  }

  private updateLamps(traffic: Traffic, x: number, y: number): void {
    const { signals, time } = traffic;
    let n = 0;
    for (const node of signals.near(x, y, LAMP_RANGE)) {
      for (const h of signals.heads(node)) {
        const light = signals.light(node, h.dir, time);
        this.m.makeRotationY((-h.dir * Math.PI) / 2);
        LAMPS.forEach((lamp, k) => {
          if (n >= MAX_LAMPS) return;
          this.m.setPosition(h.x - DIR_X[h.dir] * 0.52, 4.12 - k * 0.72, h.y - DIR_Y[h.dir] * 0.52);
          this.lamps.setMatrixAt(n, this.m);
          this.lamps.setColorAt(n++, lamp === light ? LAMP_ON[lamp] : LAMP_OFF);
        });
      }
    }
    commit(this.lamps, n);
  }

  private add(geometry: THREE.BufferGeometry, material: THREE.Material, count: number): THREE.InstancedMesh {
    const mesh = new THREE.InstancedMesh(geometry, material, count);
    mesh.frustumCulled = false;
    mesh.castShadow = true;
    mesh.count = 0;
    this.root.add(mesh);
    return mesh;
  }
}

function commit(mesh: THREE.InstancedMesh, count: number): void {
  mesh.count = count;
  mesh.instanceMatrix.needsUpdate = true;
  if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
}
