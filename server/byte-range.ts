import type { FastifyReply } from 'fastify';

/** Single inclusive HTTP byte range. Resolve only after the caller has checked access. */
export function resolveRange(reply: FastifyReply, size: number, range: string) {
  const invalid = () => {
    reply.code(416).header('Content-Range', `bytes */${size}`);
    return null;
  };
  const match = /^bytes=(\d*)-(\d*)$/.exec(range);
  if (!match || (!match[1] && !match[2])) return invalid();
  let start = 0;
  let end = size - 1;
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return invalid();
    start = Math.max(0, size - suffix);
  } else {
    start = Number(match[1]);
    if (match[2]) end = Math.min(Number(match[2]), size - 1);
  }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= size || start < 0 || end < start)
    return invalid();
  reply.code(206).header('Content-Range', `bytes ${start}-${end}/${size}`).header('Content-Length', end - start + 1);
  return { start, end };
}
