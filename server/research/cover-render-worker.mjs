import { parentPort } from 'node:worker_threads';
import { createCanvas, loadImage } from '@napi-rs/canvas';

const MAX_PIXELS = 16_000_000;

// Check compressed image dimensions before the native decoder allocates pixels.
export function imageSize(bytes) {
  const data = Buffer.from(bytes);
  if (data.length >= 24 && data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    return [data.readUInt32BE(16), data.readUInt32BE(20)];
  }
  if (data.length >= 4 && data[0] === 255 && data[1] === 216) {
    let offset = 2;
    while (offset + 4 <= data.length) {
      if (data[offset++] !== 255) break;
      while (data[offset] === 255) offset++;
      const marker = data[offset++];
      if (marker === 217 || marker === 218) break;
      if (marker === 1 || (marker >= 208 && marker <= 215)) continue;
      if (offset + 2 > data.length) break;
      const length = data.readUInt16BE(offset);
      if (length < 2 || offset + length > data.length) break;
      if ([192,193,194,195,197,198,199,201,202,203,205,206,207].includes(marker) && length >= 7) {
        return [data.readUInt16BE(offset + 5), data.readUInt16BE(offset + 3)];
      }
      offset += length;
    }
  }
  throw new Error('cover_image_unsupported');
}

function size(width, height) {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 1 || height < 1 || width * height > MAX_PIXELS) throw new Error('cover_dimensions');
  const scale = Math.min(384 / width, 512 / height, 1);
  return [Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale)), scale];
}

export async function renderCover(bytes, format) {
  if (format === 'image') {
    if (bytes.byteLength > 8 * 1024 * 1024) throw new Error('cover_image_too_large');
    const [width, height] = imageSize(bytes);
    const [w, h] = size(width, height);
    const image = await loadImage(Buffer.from(bytes));
    const canvas = createCanvas(w, h);
    const context = canvas.getContext('2d');
    context.fillStyle = '#ffffff'; context.fillRect(0, 0, w, h);
    context.drawImage(image, 0, 0, w, h);
    return canvas.toBuffer('image/png');
  }
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const loading = getDocument({ data: Uint8Array.from(bytes), useSystemFonts: true, isEvalSupported: false, maxImageSize: MAX_PIXELS });
  try {
    const pdf = await loading.promise;
    const page = await pdf.getPage(1);
    const original = page.getViewport({ scale: 1 });
    const [w, h, scale] = size(original.width, original.height);
    const canvas = createCanvas(w, h);
    const context = canvas.getContext('2d');
    await page.render({ canvas, canvasContext: context, viewport: page.getViewport({ scale }), background: 'rgb(255,255,255)' }).promise;
    return canvas.toBuffer('image/png');
  } finally { await loading.destroy(); }
}

if (parentPort) parentPort.once('message', async ({ data, format }) => {
  try {
    const image = Uint8Array.from(await renderCover(data, format));
    parentPort.postMessage({ image }, [image.buffer]);
  } catch { parentPort.postMessage({ error: 'cover_render_failed' }); }
});
