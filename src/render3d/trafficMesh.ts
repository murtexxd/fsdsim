import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { lerp, lerpAngle } from '../core/math.ts';
import { DEFAULT_VEHICLE } from '../core/vehicle.ts';
import { CARS, COLORS, LIGHTS, PEDESTRIANS, pick } from '../render/palette.ts';
import type { Traffic } from '../traffic/traffic.ts';
import { DIR_X, DIR_Y } from '../world/roadNetwork.ts';
import type { Light } from '../world/signals.ts';
import { BODIES, bodyFor, carShape, glassMaterial, paintMaterial, underShade, wheelSet } from './carShape.ts';
import { DETAIL_LAYER, SENSOR_LAYER } from './surface.ts';

const MAX_CARS = 220;
const MAX_PEDESTRIANS = 220;
const MAX_LAMPS = 1500;
/** Дальше подробных машин и людей не рисуем: их там всё равно не разглядеть, м. */
const CAR_RANGE = 320;
const PERSON_RANGE = 170;
/** Радиан взмаха ноги на метр пути и размах шага. */
const STRIDE = 4.4;
const SWING = 0.55;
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
  private readonly carParts: Part[];
  private readonly fineCars: { paint: THREE.InstancedMesh; brake: THREE.InstancedMesh; rest: THREE.InstancedMesh[] }[];
  /** Туловище с головой, потом ноги и руки: где крепится и в какую сторону машет. */
  private readonly torso: THREE.InstancedMesh;
  private readonly limbs: { mesh: THREE.InstancedMesh; height: number; side: number; way: number; painted: boolean }[];
  private readonly limb = new THREE.Matrix4();
  private readonly coat: THREE.InstancedMesh;
  private readonly head: THREE.InstancedMesh;
  private readonly legs: THREE.InstancedMesh;
  private readonly lamps: THREE.InstancedMesh;
  private readonly m = new THREE.Matrix4();
  private readonly frame = new THREE.Matrix4();
  private readonly tilt = new THREE.Euler();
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
    for (const { mesh } of this.carParts) mesh.layers.set(SENSOR_LAYER);

    // Человек видит другие машины: округлые, трёх видов.
    const wheels = wheelSet();
    const matte = new THREE.MeshLambertMaterial({ vertexColors: true });
    const paint = paintMaterial();
    const glass = glassMaterial();
    const shade = underShade();
    this.fineCars = BODIES.map((kind) => {
      const { body, roof, glass: panes, trim, mirrors, brake } = carShape(kind);
      const below = this.fine(shade.geometry, shade.material, MAX_CARS);
      below.castShadow = below.receiveShadow = false;
      return {
        paint: this.fine(mergeGeometries([body, roof]), paint, MAX_CARS),
        brake: this.fine(brake, new THREE.MeshLambertMaterial(), MAX_CARS),
        rest: [below, this.fine(panes, glass, MAX_CARS), this.fine(mergeGeometries([trim, mirrors, wheels]), matte, MAX_CARS)],
      };
    });

    const person = (geometry: THREE.BufferGeometry, color: string) =>
      this.add(geometry, new THREE.MeshLambertMaterial({ color }), MAX_PEDESTRIANS);
    this.legs = person(new THREE.BoxGeometry(0.28, 0.85, 0.3).translate(0, 0.43, 0), '#33383d');
    this.coat = person(new THREE.BoxGeometry(0.36, 0.7, 0.52).translate(0, 1.18, 0), '#ffffff');
    // Фигурки безликие: голова того же цвета, что и одежда.
    this.head = person(new THREE.SphereGeometry(0.17, 10, 8).translate(0, 1.7, 0), '#ffffff');
    for (const mesh of [this.legs, this.coat, this.head]) mesh.layers.set(SENSOR_LAYER);

    const cloth = new THREE.MeshLambertMaterial();
    const trousers = new THREE.MeshLambertMaterial({ color: '#33383d' });
    this.torso = this.fine(
      mergeGeometries([
        new THREE.CapsuleGeometry(0.17, 0.36, 4, 10).scale(0.82, 1, 1.18).translate(0, 1.17, 0),
        new THREE.CapsuleGeometry(0.055, 0.06, 2, 8).translate(0, 1.52, 0),
        new THREE.SphereGeometry(0.135, 12, 10).scale(1, 1.18, 0.95).translate(0, 1.69, 0),
      ]),
      cloth,
      MAX_PEDESTRIANS,
    );
    const leg = mergeGeometries([new THREE.CapsuleGeometry(0.078, 0.66, 3, 8).translate(0, -0.4, 0), new THREE.CapsuleGeometry(0.055, 0.13, 2, 6).rotateZ(Math.PI / 2).translate(0.05, -0.82, 0)]);
    const arm = new THREE.CapsuleGeometry(0.052, 0.5, 3, 8).translate(0, -0.27, 0);
    this.limbs = [-1, 1].flatMap((side) => [
      { mesh: this.fine(leg, trousers, MAX_PEDESTRIANS), height: 0.9, side: side * 0.1, way: side, painted: false },
      { mesh: this.fine(arm, cloth, MAX_PEDESTRIANS), height: 1.38, side: side * 0.255, way: -side * 0.8, painted: true },
    ]);

    const lamp = new THREE.CircleGeometry(0.3, 14).rotateY(-Math.PI / 2);
    this.lamps = this.add(lamp, new THREE.MeshBasicMaterial(), MAX_LAMPS);
    this.lamps.castShadow = false;
  }

  /** alpha: доля шага физики между прошлым и текущим положением, для плавности. */
  update(traffic: Traffic, centerX: number, centerY: number, alpha: number): void {
    const { m, frame, color } = this;
    const counts = this.fineCars.map(() => 0);
    traffic.cars.slice(0, MAX_CARS).forEach((car, i) => {
      const v = car.vehicle;
      this.tilt.set(0, -lerpAngle(car.prevHeading, v.heading, alpha), lerp(car.prevSlope, v.slope, alpha), 'YZX');
      frame.makeRotationFromEuler(this.tilt);
      frame.setPosition(lerp(car.prevX, v.x, alpha), lerp(car.prevZ, v.z, alpha), lerp(car.prevY, v.y, alpha));
      for (const { mesh, local } of this.carParts) mesh.setMatrixAt(i, m.multiplyMatrices(frame, local));
      this.body.mesh.setColorAt(i, color.set(pick(CARS, car.tint)));
      const near = Math.hypot(v.x - centerX, v.y - centerY) < CAR_RANGE;
      const kind = bodyFor(car.tint);
      const fine = this.fineCars[kind];
      const k = counts[kind];
      if (near) {
        counts[kind]++;
        for (const mesh of [fine.paint, fine.brake, ...fine.rest]) mesh.setMatrixAt(k, frame);
        fine.paint.setColorAt(k, color);
      }
      this.brake.mesh.setColorAt(i, color.set(car.action.throttle < -0.02 || v.speed < 0.3 ? '#ff2a1a' : '#6b1512'));
      if (near) fine.brake.setColorAt(k, color);
    });
    this.fineCars.forEach(({ paint, brake, rest }, kind) => [paint, brake, ...rest].forEach((mesh) => commit(mesh, counts[kind])));
    for (const { mesh } of this.carParts) commit(mesh, Math.min(traffic.cars.length, MAX_CARS));

    let people = 0;
    traffic.pedestrians.slice(0, MAX_PEDESTRIANS).forEach((p, i) => {
      const speed = Math.hypot(p.vx, p.vy);
      if (speed > 0) frame.makeRotationY(-Math.atan2(p.vy, p.vx));
      else frame.identity();
      const x = lerp(p.prevX, p.x, alpha);
      const y = lerp(p.prevY, p.y, alpha);
      frame.setPosition(x, 0.05, y);
      color.set(pick(PEDESTRIANS, p.tint));
      for (const mesh of [this.legs, this.coat, this.head]) mesh.setMatrixAt(i, frame);
      this.coat.setColorAt(i, color);
      this.head.setColorAt(i, color);
      if (Math.hypot(x - centerX, y - centerY) > PERSON_RANGE) return;
      this.torso.setMatrixAt(people, frame);
      this.torso.setColorAt(people, color);
      // Шаг считается по пройденному пути, поэтому ноги не скользят и замирают вместе с человеком.
      const walked = speed > 0 ? (x * p.vx + y * p.vy) / speed : 0;
      const swing = Math.sin(walked * STRIDE + p.tint * 6) * SWING * Math.min(speed / 1.2, 1.3);
      for (const { mesh, height, side, way, painted } of this.limbs) {
        this.limb.makeRotationZ(swing * way).setPosition(0, height, side);
        mesh.setMatrixAt(people, m.multiplyMatrices(frame, this.limb));
        if (painted) mesh.setColorAt(people, color);
      }
      people++;
    });
    for (const mesh of [this.legs, this.coat, this.head]) commit(mesh, Math.min(traffic.pedestrians.length, MAX_PEDESTRIANS));

    for (const mesh of [this.torso, ...this.limbs.map((l) => l.mesh)]) commit(mesh, people);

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

  /** Деталь, которую видит только человек. */
  private fine(geometry: THREE.BufferGeometry, material: THREE.Material, count: number): THREE.InstancedMesh {
    const mesh = this.add(geometry, material, count);
    mesh.layers.set(DETAIL_LAYER);
    mesh.receiveShadow = true;
    return mesh;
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
