// Expected HTTP and MCP refusals, kept import-free so Node tests (transcribers.ts) can load it.
// workerd RPC drops custom Error properties (including status and cause) but preserves a
// DOMException's name and message across Durable Object calls. Only this named refusal exposes its
// message; never infer a status from upstream error text or plain objects.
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
