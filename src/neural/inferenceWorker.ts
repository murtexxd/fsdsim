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
    feeds[name] = data instanceof Float32Array ? new Tensor('float32', data, dims) : new Tensor('uint8', data, dims);
  }
  const results = await session.run(feeds);
  return Object.fromEntries(Object.entries(results).map(([name, t]) => [name, t.data as Float32Array]));
}

self.onmessage = ({ data: { id, model, bytes, inputs } }: MessageEvent<Request>) => {
  queue = queue
    .then<Outputs | void>(() => (bytes ? load(model, bytes) : run(model, inputs!)))
    .then(
      (outputs) => self.postMessage({ id, outputs: outputs ?? undefined } satisfies Response),
      (e: Error) => self.postMessage({ id, error: e.message } satisfies Response),
    );
};
