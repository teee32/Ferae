import { choice, obj, str, type JsonSchema } from './api-schema.js';

// Pointers are relative to this host's OpenAPI document. A pointer to
// the HTTP schema keeps REST and streamed snapshots on one data model.
const resume = { header: 'Last-Event-ID', query: 'cursor', precedence: 'header', type: 'decimal_string' };
const snapshot = (path: string) => '#/paths/~1api~1v1~1' + path + '/get/responses/200/content/application~1json/schema';
const error = obj({ code: str, message: str }, ['code', 'message']);
const complete = (states: string[]) => obj({ id: str, status: choice(...states) }, ['id', 'status']);
const end = complete(['succeeded', 'failed', 'cancelled']);
const contracts: Record<string, JsonSchema> = {
  'GET /memory/jobs/:id/events': {
    mode: 'snapshot', resume, id_field: 'event_cursor', replay_terminal: true,
    events: { memory_job: { $ref: snapshot('memory~1jobs~1{id}') }, complete: end, error },
  },
  'GET /jobs/:id/events': {
    mode: 'snapshot', resume, id_field: 'event_cursor', replay_terminal: true,
    events: { job: { $ref: '#/components/schemas/Job' }, complete: end, error },
  },
  'GET /runs/:id/events': {
    mode: 'snapshot', resume, id_field: 'event_cursor', replay_terminal: true,
    events: { run: { $ref: snapshot('runs~1{id}') }, complete: end, error },
  },
  'GET /agent-groups/:id/events': {
    mode: 'ordered', resume, id_field: 'cursor', page_size: 200, replay_terminal: true,
    events: {
      agent: { $ref: snapshot('agent-groups~1{id}~1history') + '/properties/items/items' },
      complete: complete(['succeeded', 'partial', 'failed', 'cancelled']),
      error: obj({ code: str }, ['code']),
    },
  },
  'POST /conversations/stream': {
    mode: 'live', resume: null, replay_terminal: false,
    events: {
      progress: obj({ stage: choice('retrieving', 'generating', 'validating') }, ['stage']),
      complete: { $ref: '#/components/schemas/Conversation' }, error,
    },
  },
  'POST /external/mcp': {
    mode: 'mcp', resume: null, protocol: 'MCP Streamable HTTP', transport: 'stateless',
    response_mode: 'json', subscriptions: false,
  },
};

export function eventContract(key: string) {
  const value = contracts[key];
  return value ? { 'x-ferae-events': value } : {};
}
