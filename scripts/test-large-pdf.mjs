#!/usr/bin/env node
// Generates a real image-heavy PDF and optionally checks a disposable PDF service.
// It never modifies an existing file or contacts a service without an explicit URL.
import { createHash, randomFillSync } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, readFile, stat, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const MIB = 1024 * 1024;
function argument(name) { const index = process.argv.indexOf(name); return index < 0 ? undefined : process.argv[index + 1]; }
function integer(value, label, minimum, maximum) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < minimum || number > maximum) throw new Error(`Invalid ${label}`);
  return number;
}

// Reproducible RGB noise for benchmark fixtures only. Each piece contains
// a whole number of four-byte words, written in a fixed byte order.
function imageFiller(seed) {
  if (seed === undefined) return randomFillSync;
  let state = integer(seed, 'seed', 1, 0xffffffff);
  return bytes => {
    for (let index = 0; index < bytes.length; index += 4) {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      bytes.writeUInt32LE(state >>> 0, index);
    }
  };
}

export async function createLargePdf(filename, targetBytes = 2 * 1024 * MIB, seed) {
  const fillImage = imageFiller(seed);
  integer(targetBytes, 'target PDF size', 16 * MIB, 2 * 1024 * MIB);
  const pages = Math.max(1, Math.floor(targetBytes / (2048 * 1365 * 3)));
  const width = 2048;
  const heights = Array(pages).fill(1365);
  function layout(padding = 0) {
    const parts = [];
    const offsets = [0];
    let length = 0;
    const text = value => { const bytes = Buffer.from(value, 'latin1'); parts.push(bytes); length += bytes.length; };
    const object = (id, value) => { offsets[id] = length; text(`${id} 0 obj\n${value}\nendobj\n`); };
    text('%PDF-1.7\n%\xff\xff\xff\xff\n');
    object(1, '<< /Type /Catalog /Pages 2 0 R >>');
    object(2, `<< /Type /Pages /Count ${pages} /Kids [${heights.map((_, index) => `${4 + index * 3} 0 R`).join(' ')}] >>`);
    object(3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
    for (let page = 0; page < pages; page++) {
      const base = 4 + page * 3;
      const content = `q 570 0 0 380 21 210 cm /Scan Do Q\nBT /F1 18 Tf 36 750 Td (Ferae large PDF page ${page + 1} of ${pages}) Tj 0 -28 Td /F1 12 Tf (Blade cooling protects turbine materials. Source page ${page + 1}.) Tj ET`;
      object(base, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> /XObject << /Scan ${base + 2} 0 R >> >> /Contents ${base + 1} 0 R >>`);
      object(base + 1, `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`);
      offsets[base + 2] = length;
      const imageBytes = width * heights[page] * 3;
      text(`${base + 2} 0 obj\n<< /Type /XObject /Subtype /Image /Width ${width} /Height ${heights[page]} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length ${imageBytes} >>\nstream\n`);
      parts.push({ imageBytes }); length += imageBytes;
      text('\nendstream\nendobj\n');
    }
    if (padding) text(`%${' '.repeat(padding - 2)}\n`);
    const xref = length;
    text(`xref\n0 ${offsets.length}\n0000000000 65535 f \n${offsets.slice(1).map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
    return { parts, length };
  }
  let planned = layout();
  heights[pages - 1] += Math.floor((targetBytes - planned.length - 32) / (width * 3));
  if (heights[pages - 1] < 1) throw new Error('Target is too small for this PDF layout.');
  planned = layout();
  let padding = targetBytes - planned.length;
  if (padding < 2) { heights[pages - 1]--; planned = layout(); padding = targetBytes - planned.length; }
  planned = layout(padding);
  // The final startxref may gain a decimal digit when padding is added.
  if (planned.length !== targetBytes) { padding += targetBytes - planned.length; planned = layout(padding); }
  if (planned.length !== targetBytes) throw new Error('Could not produce the exact requested PDF size.');
  await mkdir(dirname(filename), { recursive: true, mode: 0o700 });
  const file = await open(filename, 'wx', 0o600);
  const hash = createHash('sha256');
  let position = 0;
  let imageBytes = 0;
  const buffer = Buffer.alloc(256 * 1024);
  const write = async bytes => {
    let written = 0;
    while (written < bytes.length) {
      const result = await file.write(bytes, written, bytes.length - written, position + written);
      if (!result.bytesWritten) throw new Error('PDF write stopped unexpectedly.');
      written += result.bytesWritten;
    }
    hash.update(bytes); position += bytes.length;
  };
  try {
    for (const part of planned.parts) {
      if (Buffer.isBuffer(part)) await write(part);
      else {
        imageBytes += part.imageBytes;
        for (let remaining = part.imageBytes; remaining > 0;) {
          const piece = buffer.subarray(0, Math.min(remaining, buffer.length));
          fillImage(piece);
          await write(piece);
          remaining -= piece.length;
        }
      }
    }
    await file.sync();
  } finally { await file.close(); }
  return { path: filename, bytes: position, sha256: hash.digest('hex'), pages, image_bytes: imageBytes, padding_bytes: padding, ...(seed !== undefined && { seed: Number(seed) }) };
}

async function hashFile(filename) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filename)) hash.update(chunk);
  return hash.digest('hex');
}

export async function verifyLargePdf({ filename, url, token, summary }) {
  const size = (await stat(filename)).size;
  const sha256 = summary?.sha256 ?? await hashFile(filename);
  const start = Date.now();
  const source = await new Promise((resolveSource, reject) => {
    const target = new URL('/sources', url);
    const transport = target.protocol === 'https:' ? httpsRequest : httpRequest;
    const request = transport(target, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/pdf', 'content-length': size, 'x-content-sha256': sha256 } }, response => {
      const chunks = []; let received = 0;
      response.on('data', chunk => { received += chunk.length; if (received > MIB) response.destroy(new Error('Service response is too large.')); else chunks.push(chunk); });
      response.on('error', reject);
      response.on('end', () => {
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString());
          if (![200, 201].includes(response.statusCode)) throw new Error(`Source transfer failed: ${response.statusCode} ${body.error?.code}`);
          resolveSource(body);
        } catch (error) { reject(error); }
      });
    });
    request.on('error', reject);
    request.setTimeout(15 * 60_000, () => request.destroy(new Error('Source transfer timed out.')));
    const stream = createReadStream(filename);
    stream.on('error', error => request.destroy(error));
    request.on('close', () => stream.destroy());
    stream.pipe(request);
  });
  async function get(path, binary = false) {
    const response = await fetch(new URL(path, url), { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(90_000) });
    if (!response.ok) throw new Error(`Service request failed: ${response.status} ${await response.text()}`);
    return binary ? Buffer.from(await response.arrayBuffer()) : response;
  }
  const metadata = await (await get(`/sources/${source.source_id}`)).json();
  if (summary && metadata.pages !== summary.pages) throw new Error('Page count differs from generated sample');
  const pages = [];
  for (const page of [...new Set([1, metadata.pages])]) {
    const rawText = await get(`/sources/${source.source_id}/pages/${page}/text?priority=preview`, true);
    const text = rawText.toString('utf8');
    if (!text.includes('Blade') || !text.includes('cooling') || !text.includes('turbine')) throw new Error(`Expected selectable text missing from page ${page}.`);
    const image = await get(`/sources/${source.source_id}/pages/${page}/image?priority=preview`, true);
    if (image[0] !== 0xff || image[1] !== 0xd8) throw new Error(`Invalid page image: ${page}.`);
    pages.push({ page, text_bytes: rawText.length, image_bytes: image.length,
      text_sha256: createHash('sha256').update(rawText).digest('hex'),
      image_sha256: createHash('sha256').update(image).digest('hex') });
  }
  return { bytes: size, sha256, source_id: source.source_id, page_count: metadata.pages, engine_version: metadata.engine_version, pages, elapsed_ms: Date.now() - start };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const output = argument('--output');
  const filename = output ? resolve(output) : argument('--file') ? resolve(argument('--file')) : undefined;
  if (!filename) throw new Error('Usage: node scripts/test-large-pdf.mjs --output <new.pdf> [--bytes 2147483648] [--seed 20261228] OR --file <existing.pdf> --url <disposable-service-url> --token-file <file>');
  let summary;
  if (output) {
    summary = await createLargePdf(filename, integer(argument('--bytes') ?? 2 * 1024 * MIB, 'bytes', 16 * MIB, 2 * 1024 * MIB), argument('--seed'));
    await writeFile(`${filename}.json`, JSON.stringify(summary, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    console.log(JSON.stringify({ generated: summary }));
  }
  const url = argument('--url');
  if (url) {
    const tokenFile = argument('--token-file');
    if (!tokenFile) throw new Error('--token-file is required for service verification.');
    const token = (await readFile(tokenFile, 'utf8')).trim();
    console.log(JSON.stringify({ verified: await verifyLargePdf({ filename, url, token, summary }) }));
  }
}
