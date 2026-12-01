// Not in the open-source edition. Private source: same path.
// The DigitalOcean runner RPC client is not here; core reaches it only for an attached paid server.
// The transport keeps its one method so callers that pass a transport stay typed.
import { EditionUnavailableError } from "../../ee/edition-unavailable.ts";

export interface RunnerRpcTransport {
  fetch(url: string, init: RequestInit): Promise<Response>;
}
/** Largest project file a runner read returns (the private client's 100 MiB transport bound). */
export const RUNNER_PROJECT_FILE_READ_MAX_BYTES = 100 * 1024 * 1024;
export type AppRuntimeProvisioningAuthority = any;
export type AppRuntimeProvisioningOperation = any;

export class RunnerRpcError extends Error {
  [key: string]: any;
  constructor(message = "RunnerRpcError") {
    super(message);
    this.name = "RunnerRpcError";
  }
}

export class RunnerProjectFileReadError extends RunnerRpcError {
  constructor(readonly reason: string = "unavailable") {
    super("Runner project file authority is unavailable");
    this.name = "RunnerProjectFileReadError";
  }
}

export type RunnerRpcClient = any;
export const RunnerRpcClient: any = class RunnerRpcClient {
  constructor(..._args: any[]) {
    throw new EditionUnavailableError("ee-cloud-runtime", "RunnerRpcClient");
  }
};

export function parseAppRuntimeProvisioningAuthority(_value: unknown): AppRuntimeProvisioningAuthority {
  throw new EditionUnavailableError("ee-cloud-runtime", "parseAppRuntimeProvisioningAuthority");
}

export function parseAppRuntimeProvisioningOperation(_value: unknown): AppRuntimeProvisioningOperation {
  throw new EditionUnavailableError("ee-cloud-runtime", "parseAppRuntimeProvisioningOperation");
}
