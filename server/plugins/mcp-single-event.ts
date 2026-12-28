// This is a finite, response-only subset of Streamable HTTP. No EventSource,
// cursor, server requests, progress messages, polling, or reconnection.
export const responseByteLimit = 2 * 1024 * 1024;
export const eventContentType = /^text\/event-stream(?:[ \t]*;[ \t]*charset[ \t]*=[ \t]*(?:utf-8|"utf-8"))?$/i;

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

// JSON.parse keeps the last duplicate key. Count the outer members too,
// so a second id/result cannot disappear during parsing. Bound nesting before
// the SDK and the secret-reflection guard traverse the object.
function boundedEnvelope(data: string) {
  let depth = 0, fields = 0, quoted = false;
  for (let i = 0; i < data.length; i++) {
    const c = data[i];
    if (quoted && c === '\\') { i++; continue; }
    if (c === '"') quoted = !quoted;
    if (quoted) continue;
    if (c === '{' || c === '[') depth++;
    if (c === '}' || c === ']') depth--;
    if (depth > 64 || depth < 0) return false;
    if (c === ':' && depth === 1) fields++;
  }
  return fields === 3;
}

/** Call only after HTTP EOF. Undefined means reject the complete response. */
export function decodeMcpEvent(bytes: Uint8Array, requestId: unknown) {
  if (!bytes.length || bytes.length > responseByteLimit ||
      (typeof requestId !== 'string' && !Number.isSafeInteger(requestId))) return;
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { return; }
  // EOF alone does not terminate an SSE event. Reject comments, id, retry,
  // extra events and unconsumed bytes, even after a complete first reply.
  // Split at most the permitted fields, two terminators and one
  // overflow item. Avoid expanding large runs of CR into many strings.
  const fieldLimit = 1024;
  const lines = text.split(/\r\n?|\n/, fieldLimit + 3);
  if (lines.length > fieldLimit + 2 || lines.pop() !== '' || lines.pop() !== '') return;
  let named = false;
  const parts: string[] = [];
  for (const line of lines) {
    if (!named && (line === 'event: message' || line === 'event:message')) named = true;
    else if (line.startsWith('data:')) parts.push(line.slice(line[5] === ' ' ? 6 : 5));
    else return;
  }
  // Omitted event type means "message" in the SSE grammar.
  const data = parts.join('\n');
  if (!boundedEnvelope(data)) return;
  let reply: unknown;
  try { reply = JSON.parse(data); } catch { return; }
  if (!object(reply) || reply.jsonrpc !== '2.0' || reply.id !== requestId || Object.keys(reply).length !== 3) return;
  if (Object.hasOwn(reply, 'result')) {
    if (!object(reply.result)) return;
  } else {
    const error = reply.error;
    if (!object(error) || !Number.isSafeInteger(error.code) || typeof error.message !== 'string' ||
        Object.keys(error).some(key => !['code', 'message', 'data'].includes(key))) return;
  }
  return { data, reply };
}
