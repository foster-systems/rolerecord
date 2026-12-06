// A refusal keeps `parameter` and `reason` apart so callers compose them and
// tests compare the reason alone. `reason` must not repeat the parameter:
// `message` is `<parameter>: <reason>`.

export class RoleRecordRefusal extends Error {
  /** The argument the caller has to change: `organization`, `events[3].date`. */
  readonly parameter: string;
  /** One sentence. */
  readonly reason: string;

  constructor(parameter: string, reason: string) {
    super(`${parameter}: ${reason}`);
    this.name = 'RoleRecordRefusal';
    this.parameter = parameter;
    this.reason = reason;
  }
}

export function refuse(parameter: string, reason: string): never {
  throw new RoleRecordRefusal(parameter, reason);
}

export function isRefusal(error: unknown): error is RoleRecordRefusal {
  return error instanceof RoleRecordRefusal;
}

/** `events[1].date`, not `events.1.date`: the spelling a caller can paste back. Both halves of a refusal must use it. */
export function formatPath(path: readonly PropertyKey[]): string {
  let written = '';
  for (const segment of path) {
    if (typeof segment === 'number') written += `[${segment}]`;
    else written += written === '' ? String(segment) : `.${String(segment)}`;
  }
  return written;
}
