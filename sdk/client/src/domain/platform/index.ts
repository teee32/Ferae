/**
 * Ferae's hosted frontend protocol. Bundle a single classic worker script.
 * No imports from the Ferae server or host session are needed at runtime.
 */
/** Protocol v1 limits. Byte counts use UTF-8. Lengths use UTF-16 code units
 * (String.length). The message cap accounts for JSON control-character
 * escaping plus a bounded request envelope. */
export const frontendLimits = Object.freeze({
  fieldBytes: 512 * 1024,
  formBytes: 1024 ** 2,
  messageBytes: 6 * 512 * 1024 + 16 * 1024,
  messagesPerSecond: 10,
  burstMessages: 32,
  bytesPerSecond: 4 * 1024 ** 2,
  burstBytes: 16 * 1024 ** 2,
  blocks: 100,
  fields: 16,
  idLength: 64,
  labelLength: 128,
  placeholderLength: 512,
  textareaMinRows: 2,
  textareaMaxRows: 25,
  textareaDefaultRows: 6,
  selectOptions: 128,
  optionLength: 256, // Each option's label and value, separately.
  figureLabelLength: 256,
  cachedFigures: 8,
  tableRows: 100, // Data rows per table, excluding the header.
  tableColumns: 32,
  cellLength: 1024,
  // All tables in one render share this budget, including their headers.
  cells: 3200,
});

export type Binding = { tool: string; version: string; environment: string };
export type Context = {
  protocol: 1;
  locale: string;
  theme: 'dark' | 'light';
  width: number;
  canWrite: boolean;
  tools: Binding[];
  inputs: string[];
  outputs: string[];
};

/** Only the capabilities returned by pick(), save(), or a completed run are usable. */
export type FileVersion = {
  id: string;
  artifact_id: string;
  kind: string;
  byte_size: number;
  sha256: string;
};
export type Task = {
  id: string;
  status: string;
  stage: string;
  event_cursor: string;
  error_code: string | null;
  result: { artifact_id: string; version_id: string } | null;
};
export type Target = {
  kind: string;
  base_id?: string | null;
  input_version_ids?: string[];
};
export type Action = { id: string; fields: Record<string, string> };
export type Field = { id: string; label: string; value: string; disabled?: boolean };

/** All text is plain text. There is no HTML, CSS, URL, or script sink. */
export type Block =
  | { type: 'title' | 'text' | 'code' | 'status'; text: string }
  | { type: 'input' | 'textarea'; rows?: number; placeholder?: string } & Field
  | { type: 'select'; options: { value: string; label: string }[] } & Field
  | { type: 'button'; id: string; label: string; primary?: boolean; disabled?: boolean }
  | { type: 'table'; headers: string[]; rows: string[][] }
  | { type: 'figure'; version_id: string; label: string };

export interface PluginSDK {
  /** First message from the approved host. Subsequent changes arrive via onContext. */
  readonly ready: Promise<Context>;
  onContext(listener: (context: Context) => void): () => void;
  onAction(listener: (action: Action) => void): () => void;
  /** Optional v1 extension. Call with the original action after a successful
   * selection, before changing a non-text field. Consumes that gesture. Only
   * the host can clear the warning, after explicit review and a verified save. */
  markDraftChanged?(action: Action): Promise<void>;
  /** Replace the form. Retain your working state and stable field IDs. */
  render(blocks: Block[]): void;
  pick(kinds?: string[]): Promise<FileVersion>;
  read(version_id: string): Promise<{ version: FileVersion; text: string }>;
  save(input: Target & { text: string }): Promise<FileVersion>;
  run(input: Target & Binding): Promise<Task>;
  task(run_id: string): Promise<Task>;
  cancel(run_id: string): Promise<Task>;
  /** Stop watching with the signal. Cancel the actual job separately. */
  subscribe(run_id: string, signal?: AbortSignal): AsyncIterable<Task>;
}

/** The host supplies the implementation inside each isolated worker. */
export function connect(): PluginSDK {
  const host = globalThis as typeof globalThis & { Ferae?: PluginSDK; Vibe?: PluginSDK };
  const sdk = host.Ferae ?? host.Vibe;
  if (!sdk) throw new Error('A Ferae frontend host is required');
  return sdk;
}
