// Распознавание скриншотов ростера прямо на устройстве (tesseract.js): картинка с фамилиями экипажа никуда не отправляется.
// Файлы распознавания (~7 МБ) лежат на своём сайте в /ocr/ и грузятся только при первом импорте.
import type { OcrPage } from './calc/roster';

type Worker = import('tesseract.js').Worker;
let worker: Promise<Worker> | null = null;

function base(): string {
  return new URL('./ocr/', document.baseURI).href;
}

async function getWorker(onProgress?: (p: number) => void): Promise<Worker> {
  worker ??= (async () => {
    const { createWorker } = await import('tesseract.js');
    return createWorker('eng', 1, {
      workerPath: `${base()}worker.min.js`,
      corePath: base(),
      langPath: base(),
      workerBlobURL: false,
      logger: (m) => m.status === 'recognizing text' && onProgress?.(m.progress),
    });
  })();
  try {
    return await worker;
  } catch (e) {
    worker = null;
    throw e;
  }
}

function imageSize(file: Blob): Promise<{ width: number; height: number }> {
  return createImageBitmap(file).then((b) => {
    const r = { width: b.width, height: b.height };
    b.close();
    return r;
  });
}

/** Скриншот → строки текста и слова левой колонки с датами. */
export async function ocrPage(file: Blob, onProgress?: (p: number) => void): Promise<OcrPage> {
  const w = await getWorker(onProgress);
  const { width, height } = await imageSize(file);
  await w.setParameters({ tessedit_pageseg_mode: '3' as never });
  const full = await w.recognize(file, {}, { blocks: true, text: false });
  const lines = (full.data.blocks ?? []).flatMap((b) =>
    b.paragraphs.flatMap((p) => p.lines.map((l) => ({ text: l.text.trim(), y: (l.bbox.y0 + l.bbox.y1) / 2 }))),
  );
  // Левая колонка (день недели, число, месяц) — отдельно: крупные цифры в общем тексте теряются.
  await w.setParameters({ tessedit_pageseg_mode: '11' as never });
  const top = Math.round(height * 0.12);
  const strip = await w.recognize(file, { rectangle: { left: 0, top, width: Math.round(width * 0.14), height: height - top } }, { blocks: true, text: false });
  const dates = (strip.data.blocks ?? []).flatMap((b) =>
    b.paragraphs.flatMap((p) => p.lines.flatMap((l) => l.words.map((x) => ({ text: x.text, y: (x.bbox.y0 + x.bbox.y1) / 2, confidence: x.confidence })))),
  );
  return { width, height, lines, dates };
}
