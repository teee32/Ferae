import type { PoolClient } from '../../db.js';
import type { MemoryContext } from '../../memory/bridge.js';
import type { MemoryRequest } from '../../memory/schema.js';
import type { TaskLedger } from '../../research/task-ledger.js';
import type { User } from '../../types.js';

export interface AgentBudget {
  model_calls: number;
  tool_calls: number;
  input_tokens: number;
  output_tokens: number;
  wall_seconds: number;
}

/** An edge orders work. A separate share_from edge permits result transfer. */
export interface TaskSpec {
  key: string;
  goal: string;
  kind: 'model' | 'tool' | 'summary' | 'plan';
  provider_id?: string;
  /** Private background selected for this model node alone. Never delegated. */
  memory?: MemoryRequest;
  /** Reject a draft if the selected profile was revised before admission. */
  expected_provider_revision_id?: string;
  /** Request structured output only from a model endpoint that supports it. */
  plan_format?: 'json_schema' | 'select_roles';
  /** Pause the group after planning, before any proposed task may start. */
  review_plan?: boolean;
  /** Explicit read-only operations the selected model may invoke. */
  model_tools?: ('library.search' | 'csv.stats')[];
  /** An approved, inert SKILL.md expansion, never an execution grant. */
  skill?: {
    installation_id: string; package_id: string; grant_revision: number; name: string;
    arguments?: string[]; sha256: string;
  };
  tool?: string;
  version?: string;
  environment?: string;
  output_kind?: string;
  installation_id?: string;
  mcp?: { action: 'list' } | {
    action: 'call';
    name: string;
    arguments: Record<string, unknown>;
    catalog_digest: string;
  };
  depends_on?: string[];
  share_from?: string[];
  input_version_ids?: string[];
  document_ids?: string[];
  /** Exact excerpts instead of authorizing a search over whole documents. */
  source_blocks?: { source_block_id: string; document_id: string; revision_id: string; content_hash: string }[];
  handoff?: { version: number; fields: ('decisions' | 'todos')[] };
  edit_version_id?: string;
  /** A node confirmation does not authorize a project operation. */
  approval?: boolean;
  /** Exact project execution grant for a static, single-output tool. */
  approval_id?: string;
  budget?: Partial<AgentBudget>;
  context?: string;
}

export interface AgentGroupInput {
  goal: string;
  mode?: 'graph' | 'dynamic';
  max_concurrency?: number;
  budget?: Partial<AgentBudget>;
  tasks: TaskSpec[];
  /** Dynamic planning can only narrow these user-selected task profiles. */
  agents?: TaskSpec[];
}

export type AgentAction = {
  action: 'pause' | 'resume' | 'cancel' | 'retry' | 'approve' | 'amend' | 'add';
  revision: number;
  task_key?: string;
  goal?: string;
  task?: TaskSpec;
};

export interface AgentResult {
  text?: string;
  /** Scheduler receipt for the owner, excluded from downstream context. */
  role_selection?: { selected: string[]; prerequisites: string[]; omitted: string[] };
  citations?: {
    source_block_id: string;
    document_id: string;
    revision_id: string;
    quote: string;
    locator: Record<string, unknown>;
  }[];
  artifact_id?: string;
  version_id?: string;
  version_ids?: string[];
  proposal_id?: string;
}

export type TaskStatus =
  | 'pending' | 'ready' | 'running' | 'waiting_external' | 'waiting_approval'
  | 'paused' | 'unknown' | 'blocked' | 'cancelled' | 'succeeded' | 'failed';
export type GroupStatus =
  | 'running' | 'waiting_approval' | 'paused' | 'unknown'
  | 'cancelled' | 'succeeded' | 'partial' | 'failed';

/** Only meaningful for an unresolved run. A lookup can authorize replay
 * only on a confirmed missing receipt from an idempotent executor. */
export interface Reconciliation {
  mode: 'lookup' | 'lookup_or_replay' | 'unavailable' | 'expired';
  expires_at?: string;
}

export interface AgentTask extends TaskSpec {
  run_id: string;
  status: TaskStatus;
  stage: string;
  attempts: number;
  provider_revision_id: string | null;
  started_at: string | null;
  finished_at: string | null;
  error_code: string | null;
  result: AgentResult | null;
  reconciliation?: Reconciliation;
  retry_blocked_by?: 'budget_exhausted' | 'retry_limit';
  /** Measured values only. Missing fields indicate unknown consumption. */
  usage: Partial<AgentBudget>;
  /** Conservative charges also include outstanding or lost reservations. */
  charged: AgentBudget;
  budget: AgentBudget;
}

export interface AgentGroupSummary {
  id: string;
  project_id: string;
  goal: string;
  mode: 'graph' | 'dynamic';
  max_concurrency: number;
  status: GroupStatus;
  revision: number;
  event_cursor: string;
  created_at: string;
  updated_at: string;
}

export interface AgentGroup extends AgentGroupSummary {
  /** A completed plan is waiting for the owner's group-level resume. */
  review_pending?: boolean;
  tasks: AgentTask[];
  budget: AgentBudget;
  charged: AgentBudget;
}

export interface AgentEvent {
  cursor: string;
  task_key: string | null;
  kind: string;
  stage: string | null;
  created_at: string;
}

/** Private adapter pins. Do not persist provider credentials, paths or process handles. */
export interface AgentPin {
  provider_revision_id?: string;
  installation_digest?: string;
  skill_binding?: string;
  /** Only the reviewed frontend broker may set this package-bound pin. */
  frontend_sha256?: string;
  plugin_revision?: number;
  package_id?: string;
  grant_id?: string;
  /** True only if a replay with this run_id is safe even after a lost receipt. */
  idempotent: boolean;
  external: boolean;
  /** Populated by the scheduler for explicitly granted project documents. */
  selection_digest?: string;
  /** Only a newly admitted, standalone text model may use user defaults. */
  auto_memory?: boolean;
  sources?: { document_id: string; revision_id: string; fingerprint: string }[];
}

export interface AgentSelection {
  user: User;
  project_id: string;
  task: TaskSpec;
}

export interface AgentAuthorization extends AgentSelection {
  pin: AgentPin;
  run_id: string;
  /** Set only by the scheduler in the transaction writing the initial intent. */
  reserveOperation?: boolean;
  upstream?: AgentRequest['upstream'];
  /** Use this connection to lock current grants in the publication transaction. */
  client?: PoolClient;
}

export interface AgentHandle {
  user_id: string;
  project_id: string;
  group_id: string;
  run_id: string;
  signal: AbortSignal;
  task: TaskSpec;
  pin: AgentPin;
}

export type AgentProposal = Pick<TaskSpec, 'key' | 'goal' | 'depends_on' | 'share_from'>;

/** Attempt-local counters known to the trusted model adapter. A pending
 * request has no verified usage yet and is excluded from these counters. */
export type ModelCheckpoint = Omit<AgentBudget, 'wall_seconds'> & { pending_model: boolean };

export interface AgentRequest extends AgentHandle {
  user: User;
  /** Bound to this attempt and lease. The host never hands this to a plugin. */
  steps?: Pick<TaskLedger, 'run'>;
  checkpointModelUsage?(checkpoint: ModelCheckpoint): void;
  /** Recheck this attempt and reserve its private result before model I/O. */
  beforeMemorySend?(context: MemoryContext): Promise<void>;
  upstream: { key: string; result: AgentResult }[];
  /** Planner sees a restricted role catalogue, never another agent's context. */
  agents?: AgentProposal[];
  budget: AgentBudget;
  assertActive(): Promise<void>;
  progress(stage: string): Promise<void>;
}

export interface AgentSuccess {
  status: 'succeeded';
  result: AgentResult;
  usage?: Partial<AgentBudget>;
  output?: Uint8Array;
  outputs?: Record<string, Uint8Array>;
  execution?: Record<string, unknown>;
  proposals?: AgentProposal[];
  /** Exact model-selected keys. Only the scheduler may resolve the pinned graph. */
  selected_roles?: string[];
}

export type AgentReport = AgentSuccess | {
  status: 'missing' | 'unknown' | 'running' | 'failed';
  error_code?: string;
  usage?: Partial<AgentBudget>;
  execution?: Record<string, unknown>;
};

export interface AgentHost {
  /** Stable meaning of omitted fields on the host's own tool requests.
   * Never used for plugin, MCP or model tasks. */
  readonly builtinDefaults?: Readonly<Required<Pick<TaskSpec, 'version' | 'environment'>>>;
  pin(request: AgentSelection): Promise<AgentPin>;
  authorize(request: AgentAuthorization): Promise<void>;
  execute(request: AgentRequest): Promise<AgentReport>;
  /** Synchronous capability check, without network access or side effects.
   * A host serving both queryable and one-shot adapters must distinguish them. */
  canLookup?(task: TaskSpec, pin: AgentPin): boolean;
  lookup?(request: AgentRequest): Promise<AgentReport>;
  cancel?(request: AgentHandle): Promise<void>;
  /** Persist sanitized execution diagnostics for an explicit success or failure. */
  record?(client: PoolClient, request: AgentRequest, report: AgentReport): Promise<void>;
  /** Only here may the host seal output, on the supplied fenced transaction. */
  publish?(client: PoolClient, request: AgentRequest, report: AgentSuccess): Promise<AgentResult>;
}
