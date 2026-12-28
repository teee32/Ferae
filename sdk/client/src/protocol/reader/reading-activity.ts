type SendActivity = (revisionId: string, operationId: string, signal: AbortSignal) => Promise<unknown>;

/** One opening per rendered revision and reader lifetime, including response-loss retries. */
export class ReadingActivitySession {
  private readonly entries = new Map<string, { operationId: string; complete: boolean; running?: Promise<void> }>();
  private readonly abort = new AbortController();

  private readonly send: SendActivity;
  private readonly newId: () => string;
  constructor(send: SendActivity, newId: () => string = () => crypto.randomUUID()) { this.send = send; this.newId = newId; }

  record(revisionId: string, foreground: boolean): Promise<void> {
    if (!foreground || this.abort.signal.aborted) return Promise.resolve();
    let entry = this.entries.get(revisionId);
    if (!entry) { entry = { operationId: this.newId(), complete: false }; this.entries.set(revisionId, entry); }
    if (entry.complete) return Promise.resolve();
    if (entry.running) return entry.running;
    const selected = entry;
    selected.running = this.send(revisionId, selected.operationId, this.abort.signal)
      .then(() => { selected.complete = true; })
      .finally(() => { delete selected.running; });
    return selected.running;
  }

  dispose(): void { this.abort.abort(); }
}
