import { WasmUnavailableError } from './wasm.js';
import { digestFile } from './uploads/hash-core.js';

self.onmessage = (event: MessageEvent<{ file: File; chunkBytes: number }>): void => {
  void digestFile(event.data.file, event.data.chunkBytes, bytes => self.postMessage({ kind: 'progress', bytes }))
    .then(result => self.postMessage({ kind: 'result', result }))
    .catch(error => self.postMessage(error instanceof WasmUnavailableError
      ? { kind: 'wasm-unavailable' }
      : { kind: 'error', message: '无法读取文件，请重新选择原文件后继续。' }));
};
