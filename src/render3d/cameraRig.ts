import * as THREE from 'three';
import type { FrameSpec } from '../env/dataset.ts';
import { SENSOR_LAYER } from './surface.ts';

export const CAMERA_IDS = ['front', 'rear', 'left', 'right'] as const;
export type CameraId = (typeof CAMERA_IDS)[number];

/** Положение на машине (вперёд, вверх, вправо), поворот вправо и наклон вниз в градусах. */
const MOUNTS: Record<CameraId, { pos: [number, number, number]; yaw: number; pitch: number; fov: number }> = {
  front: { pos: [2, 1.2, 0], yaw: 0, pitch: 3, fov: 50 },
  rear: { pos: [-2.15, 1.1, 0], yaw: 180, pitch: 8, fov: 58 },
  left: { pos: [0.5, 1.15, -1], yaw: -75, pitch: 6, fov: 58 },
  right: { pos: [0.5, 1.15, 1], yaw: 75, pitch: 6, fov: 58 },
};

const VIEW = { width: 320, height: 180 };

/** Кадры, которые видит нейросеть. Передняя камера важнее, поэтому подробнее. */
export const SENSOR_FRAMES: (FrameSpec & { name: CameraId })[] = [
  { name: 'front', width: 160, height: 90 },
  { name: 'rear', width: 64, height: 36 },
  { name: 'left', width: 64, height: 36 },
  { name: 'right', width: 64, height: 36 },
];
export const SENSOR_BYTES = SENSOR_FRAMES.reduce((n, f) => n + f.width * f.height * 3, 0);

/** Где стоят камеры: сеть учится по этим числам переносить картинку на вид сверху. */
export const SENSOR_CAMERAS = SENSOR_FRAMES.map(({ name, width, height }) => {
  const { pos, yaw, fov } = MOUNTS[name];
  return { name, forward: pos[0], right: pos[2], yaw, fov, aspect: width / height };
});

function target(width: number, height: number): THREE.WebGLRenderTarget {
  const t = new THREE.WebGLRenderTarget(width, height, { samples: 4 });
  // Пишем и читаем в sRGB, чтобы байты кадра совпадали с тем, что видно на экране.
  t.texture.colorSpace = THREE.SRGBColorSpace;
  return t;
}

/**
 * Камеры на машине. Каждая рисуется в маленькую текстуру, по одной за кадр,
 * поэтому четыре камеры стоят примерно как одна.
 */
export class CameraRig {
  readonly cameras = {} as Record<CameraId, THREE.PerspectiveCamera>;
  readonly targets = {} as Record<CameraId, THREE.WebGLRenderTarget>;
  private readonly sensors = SENSOR_FRAMES.map((f) => ({
    ...f,
    target: target(f.width, f.height),
    rgba: new Uint8Array(f.width * f.height * 4),
  }));
  private next = 0;

  constructor(car: THREE.Object3D) {
    for (const id of CAMERA_IDS) {
      const { pos, yaw, pitch, fov } = MOUNTS[id];
      const camera = new THREE.PerspectiveCamera(fov, VIEW.width / VIEW.height, 0.1, 400);
      camera.position.set(...pos);
      // Камера three.js смотрит вдоль -z, а машина едет вдоль +x.
      camera.rotation.set(-THREE.MathUtils.degToRad(pitch), -THREE.MathUtils.degToRad(90 + yaw), 0, 'YXZ');
      camera.layers.enable(SENSOR_LAYER);
      car.add(camera);
      this.cameras[id] = camera;
      this.targets[id] = target(VIEW.width, VIEW.height);
    }
  }

  renderNext(renderer: THREE.WebGLRenderer, scene: THREE.Scene): void {
    const id = CAMERA_IDS[this.next];
    this.next = (this.next + 1) % CAMERA_IDS.length;
    renderer.setRenderTarget(this.targets[id]);
    renderer.render(scene, this.cameras[id]);
    renderer.setRenderTarget(null);
  }

  /** Снимает все камеры для нейросети: RGB, строки сверху вниз, кадры подряд как в SENSOR_FRAMES. */
  captureSensors(renderer: THREE.WebGLRenderer, scene: THREE.Scene): Uint8Array {
    this.shoot(renderer, scene);
    for (const { target: t, rgba, width, height } of this.sensors) renderer.readRenderTargetPixels(t, 0, 0, width, height, rgba);
    return this.pack();
  }

  /** То же самое, но кадры забираются, когда видеокарта их дорисует: страница её не ждёт и не подтормаживает. */
  async captureSensorsSoon(renderer: THREE.WebGLRenderer, scene: THREE.Scene): Promise<Uint8Array> {
    this.shoot(renderer, scene);
    // У каждой съёмки свои буферы: следующая может начаться раньше, чем дочитается эта.
    const frames = this.sensors.map(({ width, height }) => new Uint8Array(width * height * 4));
    await Promise.all(this.sensors.map(({ target: t, width, height }, i) => renderer.readRenderTargetPixelsAsync(t, 0, 0, width, height, frames[i])));
    return this.pack(frames);
  }

  /** Сначала рисуем всё, потом читаем: так видеокарту приходится ждать один раз, а не четыре. */
  private shoot(renderer: THREE.WebGLRenderer, scene: THREE.Scene): void {
    for (const s of this.sensors) {
      renderer.setRenderTarget(s.target);
      renderer.render(scene, this.cameras[s.name]);
    }
    renderer.setRenderTarget(null);
  }

  /** Из RGBA снизу вверх, как отдаёт видеокарта, в RGB сверху вниз. */
  private pack(frames = this.sensors.map((s) => s.rgba)): Uint8Array {
    const rgb = new Uint8Array(SENSOR_BYTES);
    let to = 0;
    for (const [i, { width, height }] of this.sensors.entries()) {
      const rgba = frames[i];
      for (let y = height - 1; y >= 0; y--) {
        for (let from = y * width * 4; from < (y + 1) * width * 4; from += 4) {
          rgb[to++] = rgba[from];
          rgb[to++] = rgba[from + 1];
          rgb[to++] = rgba[from + 2];
        }
      }
    }
    return rgb;
  }
}
