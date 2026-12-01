export class SandboxStopSessionMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SandboxStopSessionMismatchError";
  }
}

export class SandboxStopLifecycleTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SandboxStopLifecycleTimeoutError";
  }
}

export function isFailClosedSandboxStopError(error: unknown): boolean {
  return error instanceof SandboxStopSessionMismatchError || error instanceof SandboxStopLifecycleTimeoutError;
}
