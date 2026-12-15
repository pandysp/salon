// UserError on its own, import-free, so modules the tests load in Node (transcribers.ts) can throw
// it; platform.ts re-exports it, so every other import stays as it was.
// Codex 01a274f1 · 2026-12-14T17:27:03Z. Workerd RPC drops custom Error properties (including status and cause)
// but preserves a DOMException's name and message, even across Room -> Platform -> Worker. Only this named
// refusal may expose its message. Never infer a status from a provider's error, its text or a plain object.
export class UserError extends DOMException {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message, `SalonUserError/${status}`);
    this.status = status;
  }

  static statusOf(error: unknown): number | undefined {
    if (error instanceof UserError) return error.status;
    if (!(error instanceof Error && "remote" in error && error.remote === true)) return;
    const match = /^SalonUserError\/([45]\d{2})$/.exec(error.name);
    if (match) return Number(match[1]);
  }
}
