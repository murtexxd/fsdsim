/** Плагин Vite: принимает записи из браузера и запускает обучение на Python. Работает только в `npm run dev`. */
import { spawn, type ChildProcess } from 'node:child_process';
import { createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, renameSync, statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { basename, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { Plugin } from 'vite';
import type { TrainingStatus } from '../src/neural/api.ts';

const SOURCES = ['human', 'autopilot', 'model'] as const;

export function trainingServer(root: string): Plugin {
  const dataDir = join(root, 'data');
  const modelsDir = join(root, 'public/models');
  let child: ChildProcess | null = null;
  let stopped = false;
  const job: TrainingStatus['job'] = { state: 'idle', message: '', progress: 0, log: [] };

  const status = (): TrainingStatus => {
    const megabytes = { human: 0, autopilot: 0, model: 0 };
    for (const name of existsSync(dataDir) ? readdirSync(dataDir) : []) {
      const source = SOURCES.find((s) => name.startsWith(s) && name.endsWith('.nrec'));
      if (source) megabytes[source] += statSync(join(dataDir, name)).size / 1e6;
    }
    return { megabytes, job };
  };

  const save = async (req: IncomingMessage, source: string): Promise<void> => {
    if (!SOURCES.some((s) => s === source)) throw new Error('Неизвестный источник записи');
    mkdirSync(dataDir, { recursive: true });
    const name = `${source}-${new Date().toISOString().replace(/[:.]/g, '-')}.nrec`;
    // Недописанный файл не должен попасть в обучение.
    const partial = join(dataDir, `${name}.part`);
    await pipeline(req, createWriteStream(partial));
    renameSync(partial, join(dataDir, name));
  };

  const train = (profile: string): void => {
    if (profile !== 'rules' && profile !== 'mine') throw new Error('Неизвестная модель');
    if (child) throw new Error('Обучение уже идёт');
    stopped = false;
    Object.assign(job, { state: 'running', message: 'Готовлю Python (в первый раз скачивается PyTorch)', progress: 0, log: [] });
    const proc = spawn('uv', ['run', '--project', 'training', 'python', '-u', 'training/train.py', '--profile', profile], { cwd: root });
    child = proc;
    let errors = '';
    let buffer = '';
    proc.stdout.on('data', (chunk) => {
      buffer += chunk;
      const lines = buffer.split('\n');
      buffer = lines.pop()!;
      for (const line of lines) {
        if (line.startsWith('{')) {
          Object.assign(job, JSON.parse(line));
          if (job.message.startsWith('Эпоха')) job.log!.push(job.message);
        }
        console.log(`[train] ${line}`);
      }
    });
    proc.stderr.on('data', (chunk) => (errors = (errors + chunk).slice(-1500)));
    const finish = (state: 'done' | 'failed' | 'idle', message: string) => {
      child = null;
      Object.assign(job, { state, message });
    };
    proc.on('error', (e) => finish('failed', `Не запустился uv: ${e.message}`));
    proc.on('close', (code) => {
      if (stopped) finish('idle', 'Обучение остановлено');
      else if (code === 0) finish('done', job.message);
      else finish('failed', errors.trim().split('\n').pop() || `Обучение прервалось, код ${code}`);
    });
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url!, 'http://localhost');
    const route = `${req.method} ${url.pathname}`;
    // Чужой сайт, открытый в том же браузере, не должен писать файлы и запускать обучение.
    const { origin, host } = req.headers;
    if (req.method !== 'GET' && (!origin || new URL(origin).host !== host)) {
      res.statusCode = 403;
      res.end();
      return;
    }
    if (route === 'POST /recordings') await save(req, url.searchParams.get('source') ?? '');
    else if (route === 'POST /train') train(url.searchParams.get('profile') ?? '');
    else if (route === 'POST /stop') {
      stopped = true;
      child?.kill();
    } else if (route !== 'GET /status') {
      res.statusCode = 404;
      res.end();
      return;
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(status()));
  };

  return {
    name: 'neuroracing-training',
    apply: 'serve',
    configureServer(server) {
      // Vite запоминает список файлов public при старте и не заметил бы только что обученную модель.
      server.middlewares.use('/models/', (req, res) => {
        const model = join(modelsDir, basename(new URL(req.url!, 'http://localhost').pathname));
        res.statusCode = model.endsWith('.onnx') && existsSync(model) ? 200 : 404;
        if (res.statusCode === 404) return res.end();
        res.setHeader('content-type', 'application/octet-stream');
        createReadStream(model).pipe(res);
      });
      server.middlewares.use('/api', (req, res) => {
        handle(req, res).catch((e: Error) => {
          res.statusCode = 500;
          res.end(e.message);
        });
      });
      server.httpServer?.once('close', () => child?.kill());
    },
  };
}
