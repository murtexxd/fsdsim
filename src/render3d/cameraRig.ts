import * as THREE from 'three';
import type { FrameSpec } from '../env/dataset.ts';
import { SENSOR_LAYER } from './surface.ts';

export const CAMERA_IDS = ['front', 'rear', 'left', 'right'] as const;
export type CameraId = (typeof CAMERA_IDS)[number];

/**
 * Положение на машине (вперёд, вверх, вправо), поворот вправо и наклон вниз, обзор по горизонтали в градусах и форма кадра.
 * Передняя стоит под крышей за лобовым стеклом. Обзоры соседних камер перекрываются, поэтому слепых зон вокруг машины нет.
 */
const MOUNTS: Record<CameraId, { pos: [number, number, number]; yaw: number; pitch: number; across: number; aspect: number }> = {
  front: { pos: [0.62, 1.38, 0], yaw: 0, pitch: 2, across: 92, aspect: 256 / 112 },
  rear: { pos: [-2.15, 1.1, 0], yaw: 180, pitch: 7, across: 100, aspect: 2 },
  left: { pos: [0.5, 1.15, -1], yaw: -90, pitch: 9, across: 106, aspect: 2 },
  right: { pos: [0.5, 1.15, 1], yaw: 90, pitch: 9, across: 106, aspect: 2 },
};

/** Ширина картинок для окошек и зеркал, пикселей. */
const TILE_WIDTH = 360;

interface SensorFrame extends FrameSpec {
  name: CameraId | 'far';
  camera: CameraId;
  /** Вырезка из кадра, увеличенного в zoom раз: левый верхний угол в его пикселях. */
  crop?: { zoom: number; x: number; y: number };
}

/**
 * Кадры, которые видит нейросеть. Передняя камера важнее, поэтому подробнее, а задняя должна заметить того, кто догоняет.
 * far это не пятая камера, а середина переднего кадра с четверной чёткостью: там дальние машины и изгиб дороги.
 */
export const SENSOR_FRAMES: SensorFrame[] = [
  { name: 'front', camera: 'front', width: 256, height: 112 },
  { name: 'rear', camera: 'rear', width: 192, height: 96 },
  { name: 'left', camera: 'left', width: 96, height: 48 },
  { name: 'right', camera: 'right', width: 96, height: 48 },
  { name: 'far', camera: 'front', width: 256, height: 96, crop: { zoom: 4, x: 384, y: 164 } },
];
export const SENSOR_BYTES = SENSOR_FRAMES.reduce((n, f) => n + f.width * f.height * 3, 0);

const radians = THREE.MathUtils.degToRad;
/** Обзор по вертикали, градусы. */
const fovOf = ({ across, aspect }: { across: number; aspect: number }) => THREE.MathUtils.radToDeg(2 * Math.atan(Math.tan(radians(across) / 2) / aspect));

/** Где стоят камеры: сеть учится по этим числам переносить картинку на вид сверху. */
export const SENSOR_CAMERAS = SENSOR_FRAMES.map(({ name, camera, width, height, crop }) => {
  const mount = MOUNTS[camera];
  const share = crop ? width / (SENSOR_FRAMES.find((f) => f.name === camera)!.width * crop.zoom) : 1;
  return { name, forward: mount.pos[0], right: mount.pos[2], yaw: mount.yaw, across: THREE.MathUtils.radToDeg(2 * Math.atan(Math.tan(radians(mount.across) / 2) * share)), width, height };
});

/** Устройство каждого кадра: где камера, куда смотрит (рад) и как точка мира попадает в пиксель. По нему краска с кадров ложится на дорогу. */
export const SENSOR_LENSES = SENSOR_FRAMES.map(({ name, camera, width, height, crop }) => {
  const { pos, yaw, pitch, across } = MOUNTS[camera];
  const whole = SENSOR_FRAMES.find((f) => f.name === camera)!;
  const zoom = crop?.zoom ?? 1;
  return {
    name,
    forward: pos[0],
    up: pos[1],
    right: pos[2],
    yaw: radians(yaw),
    pitch: radians(pitch),
    focus: (whole.width * zoom) / 2 / Math.tan(radians(across) / 2),
    centerX: (whole.width * zoom) / 2 - (crop?.x ?? 0),
    centerY: (whole.height * zoom) / 2 - (crop?.y ?? 0),
    width,
    height,
  };
});

const SHEET = { width: Math.max(...SENSOR_FRAMES.map((f) => f.width)), height: SENSOR_FRAMES.reduce((sum, f) => sum + f.height, 0) };

function target(width: number, height: number, samples = 4): THREE.WebGLRenderTarget {
  const t = new THREE.WebGLRenderTarget(width, height, { samples });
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
    lens: new THREE.PerspectiveCamera(),
  }));
  private next = 0;
  /** Все кадры друг под другом: одно чтение с видеокарты вместо пяти, каждое из которых её останавливает. */
  private readonly sheet = target(SHEET.width, SHEET.height, 0);
  private readonly sheetBytes = new Uint8Array(SHEET.width * SHEET.height * 4);

  constructor(car: THREE.Object3D) {
    for (const id of CAMERA_IDS) {
      const { pos, yaw, pitch, aspect } = MOUNTS[id];
      const camera = new THREE.PerspectiveCamera(fovOf(MOUNTS[id]), aspect, 0.1, 400);
      camera.position.set(...pos);
      // Камера three.js смотрит вдоль -z, а машина едет вдоль +x.
      camera.rotation.set(-THREE.MathUtils.degToRad(pitch), -THREE.MathUtils.degToRad(90 + yaw), 0, 'YXZ');
      camera.layers.enable(SENSOR_LAYER);
      car.add(camera);
      this.cameras[id] = camera;
      this.targets[id] = target(TILE_WIDTH, Math.round(TILE_WIDTH / aspect));
    }
    for (const s of this.sensors) {
      const whole = this.cameras[s.camera];
      if (!s.crop) {
        s.lens = whole;
        continue;
      }
      const { width, height } = SENSOR_FRAMES.find((f) => f.name === s.camera)!;
      s.lens = whole.clone();
      s.lens.setViewOffset(width * s.crop.zoom, height * s.crop.zoom, s.crop.x, s.crop.y, s.width, s.height);
      car.add(s.lens);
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
    renderer.initRenderTarget(this.sheet);
    const at = new THREE.Vector2();
    for (const { target: t, height } of this.sensors) {
      renderer.copyTextureToTexture(t.texture, this.sheet.texture, null, at);
      at.y += height;
    }
    renderer.readRenderTargetPixels(this.sheet, 0, 0, SHEET.width, SHEET.height, this.sheetBytes);
    let from = 0;
    for (const { rgba, width, height } of this.sensors) {
      for (let y = 0; y < height; y++, from += SHEET.width * 4) rgba.set(this.sheetBytes.subarray(from, from + width * 4), y * width * 4);
    }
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
      renderer.render(scene, s.lens);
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
