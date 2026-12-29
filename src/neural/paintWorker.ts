import type { Pose } from '../core/vehicle.ts';
import type { Inputs } from './inference.ts';
import { PaintMap, type Lens } from './paintMap.ts';
import type { Blob } from './perception.ts';

/** Что нужно, чтобы дополнить карту разметки: кадры, слои дороги и разметки из ответа сети и то, что её закрывает. */
export interface PaintRequest {
  lenses: Lens[];
  inputs: Inputs;
  view: Float32Array;
  pose: Pose;
  things: Blob[];
  /** Номер поездки: с новой карта начинается заново. */
  trip: number;
}

/** Готовая картинка линий и её левый верхний угол в клетках карты города. */
export interface PaintPicture {
  bitmap: ImageBitmap;
  column: number;
  row: number;
  trip: number;
}

let map: PaintMap | null = null;
let trip = -1;

self.onmessage = ({ data }: MessageEvent<PaintRequest>) => {
  map ??= new PaintMap(data.lenses);
  if (data.trip !== trip) map.clear();
  trip = data.trip;
  map.look(data.inputs, data.view, data.pose, data.things);
  const { pixels, width, height, column, row } = map.picture(data.pose);
  const canvas = new OffscreenCanvas(width, height);
  canvas.getContext('2d')!.putImageData(new ImageData(pixels, width, height), 0, 0);
  const bitmap = canvas.transferToImageBitmap();
  self.postMessage({ bitmap, column, row, trip } satisfies PaintPicture, { transfer: [bitmap] });
};
