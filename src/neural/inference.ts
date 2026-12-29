export type Inputs = Record<string, { data: Float32Array | Uint8Array; dims: number[] }>;
export type Outputs = Record<string, Float32Array>;

/** bytes загружает модель, inputs считает ответ. */
export interface Request {
  id: number;
  model: string;
  bytes?: Uint8Array;
  inputs?: Inputs;
}

export interface Response {
  id: number;
  outputs?: Outputs;
  error?: string;
}

interface Waiting {
  resolve: (outputs: Outputs) => void;
  reject: (e: Error) => void;
}

let worker: Worker | null = null;
let lastId = 0;
const waiting = new Map<number, Waiting>();

/** Нейросеть считает в отдельном потоке: один ответ занимает десятки миллисекунд, и в главном картинка дёргалась бы. */
function ask(request: Omit<Request, 'id'>): Promise<Outputs> {
  if (!worker) {
    worker = new Worker(new URL('./inferenceWorker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = ({ data }: MessageEvent<Response>) => {
      const w = waiting.get(data.id);
      waiting.delete(data.id);
      if (data.error !== undefined) w?.reject(new Error(data.error));
      else w?.resolve(data.outputs ?? {});
    };
    worker.onerror = (e) => {
      for (const w of waiting.values()) w.reject(new Error(e.message || 'поток нейросети не запустился'));
      waiting.clear();
    };
  }
  const id = ++lastId;
  return new Promise((resolve, reject) => {
    waiting.set(id, { resolve, reject });
    worker!.postMessage({ id, ...request } satisfies Request);
  });
}

/** Новая модель с тем же именем заменяет старую. */
export async function loadModel(model: string, bytes: Uint8Array): Promise<void> {
  await ask({ model, bytes });
}

export function runModel(model: string, inputs: Inputs): Promise<Outputs> {
  return ask({ model, inputs });
}
