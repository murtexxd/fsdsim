import { InferenceSession, Tensor, env } from 'onnxruntime-web/wasm';
import wasmUrl from 'onnxruntime-web/ort-wasm-simd-threaded.wasm?url';
import type { Inputs, Outputs, Request, Response } from './inference.ts';

env.wasm.wasmPaths = { wasm: wasmUrl };
// Двух ядер хватает, чтобы сеть отвечала вовремя, остальные нужны странице и физике.
env.wasm.numThreads = self.crossOriginIsolated ? 2 : 1;

const sessions = new Map<string, InferenceSession>();
/** Запросы идут строго по очереди: сессия не умеет считать два сразу. */
let queue: Promise<unknown> = Promise.resolve();

async function load(model: string, bytes: Uint8Array): Promise<void> {
  const session = await InferenceSession.create(bytes);
  await sessions.get(model)?.release();
  sessions.set(model, session);
}

async function run(model: string, inputs: Inputs): Promise<Outputs> {
  const feeds: Record<string, Tensor> = {};
  const session = sessions.get(model)!;
  for (const [name, { data, dims }] of Object.entries(inputs)) {
    if (!session.inputNames.includes(name)) continue; // модель обучена до появления стиля езды
    const meta = session.inputMetadata.find((m) => m.name === name);
    const wanted = meta?.isTensor ? Number(meta.shape[1]) : dims[1];
    // Модель, обученная до того, как кадры стали подробнее, получает их прежнего размера.
    if (data instanceof Uint8Array && dims.length === 4 && wanted * 2 === dims[1]) {
      feeds[name] = new Tensor('uint8', halve(data, dims[1], dims[2]), [1, dims[1] / 2, dims[2] / 2, 3]);
      continue;
    }
    feeds[name] = data instanceof Float32Array ? new Tensor('float32', data, dims) : new Tensor('uint8', data, dims);
  }
  const results = await session.run(feeds);
  return Object.fromEntries(Object.entries(results).map(([name, t]) => [name, t.data as Float32Array]));
}

/** Уменьшает кадр вдвое: каждые четыре пикселя в один. */
function halve(data: Uint8Array, height: number, width: number): Uint8Array {
  const out = new Uint8Array((height * width * 3) / 4);
  const line = width * 3;
  for (let y = 0, to = 0; y < height; y += 2) {
    for (let x = 0; x < width; x += 2) {
      for (let c = 0; c < 3; c++) {
        const i = y * line + x * 3 + c;
        out[to++] = (data[i] + data[i + 3] + data[i + line] + data[i + line + 3] + 2) >> 2;
      }
    }
  }
  return out;
}

self.onmessage = ({ data: { id, model, bytes, inputs } }: MessageEvent<Request>) => {
  queue = queue
    .then<Outputs | void>(() => (bytes ? load(model, bytes) : run(model, inputs!)))
    .then(
      (outputs) => self.postMessage({ id, outputs: outputs ?? undefined } satisfies Response),
      (e: Error) => self.postMessage({ id, error: e.message } satisfies Response),
    );
};
