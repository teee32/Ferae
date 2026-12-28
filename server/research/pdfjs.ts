// Use the paired, minified ESM distributions from the same pinned pdfjs-dist
// package. Both source and compiled servers must load the same worker. The
// separate isolated service for large PDFs has its own pinned source identity.
const moduleName: string = 'pdfjs-dist/legacy/build/pdf.min.mjs';
export async function pdfjs(): Promise<typeof import('pdfjs-dist/legacy/build/pdf.mjs')> {
  const pdf: typeof import('pdfjs-dist/legacy/build/pdf.mjs') = await import(moduleName);
  if (pdf.GlobalWorkerOptions.workerSrc === './pdf.worker.mjs') {
    pdf.GlobalWorkerOptions.workerSrc = import.meta.resolve('pdfjs-dist/legacy/build/pdf.worker.min.mjs');
  }
  return pdf;
}
