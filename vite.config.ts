import { defineConfig } from 'vite';
import { trainingServer } from './server/trainingServer.ts';

// Без этих заголовков браузер не даёт нейросети считать на нескольких ядрах.
const headers = { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' };

export default defineConfig({
  plugins: [trainingServer(import.meta.dirname)],
  // Иначе Vite перепакует библиотеку и она не найдёт свой wasm.
  optimizeDeps: { exclude: ['onnxruntime-web'] },
  worker: { format: 'es' },
  preview: { headers },
  server: { headers, watch: { ignored: ['**/data/**', '**/training/**', '**/public/models/**'] } },
});
