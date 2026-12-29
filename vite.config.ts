import { defineConfig } from 'vite';
import { trainingServer } from './server/trainingServer.ts';

export default defineConfig({
  plugins: [trainingServer(import.meta.dirname)],
  // Иначе Vite перепакует библиотеку и она не найдёт свой wasm.
  optimizeDeps: { exclude: ['onnxruntime-web'] },
  worker: { format: 'es' },
  server: { watch: { ignored: ['**/data/**', '**/training/**', '**/public/models/**'] } },
});
