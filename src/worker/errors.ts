// Codex · 2026-12-14T17:35:50Z. Workerd RPC preserves a DOMException's name and message but drops custom properties.
// Expose only explicitly named refusals, including those relayed through multiple Durable Objects.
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
