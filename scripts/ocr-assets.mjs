// Файлы распознавания скриншотов ростера (tesseract.js) → public/ocr/: сайт отдаёт их сам, без внешних CDN.
import { copyFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);
const pkg = (name) => dirname(require.resolve(`${name}/package.json`));
const out = new URL('../public/ocr/', import.meta.url).pathname;
mkdirSync(out, { recursive: true });

copyFileSync(join(pkg('tesseract.js'), 'dist/worker.min.js'), join(out, 'worker.min.js'));
// Только LSTM-варианты ядра (oem 1); браузер берёт один из трёх по поддержке SIMD.
for (const f of ['tesseract-core-lstm.wasm.js', 'tesseract-core-simd-lstm.wasm.js', 'tesseract-core-relaxedsimd-lstm.wasm.js'])
  copyFileSync(join(pkg('tesseract.js-core'), f), join(out, f));
// Компактная модель английского (цифры, коды аэропортов, время).
copyFileSync(join(pkg('@tesseract.js-data/eng'), '4.0.0_best_int/eng.traineddata.gz'), join(out, 'eng.traineddata.gz'));
console.log('ocr assets →', out);
