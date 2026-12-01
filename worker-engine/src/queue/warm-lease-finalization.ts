// Not in the open-source edition. Private source: same path.
// Warm-lease finalization runs only after a Vercel sandbox turn, which this edition never starts.
import { EditionUnavailableError } from "../ee/edition-unavailable.ts";

export function buildWorkerWarmLeaseParkingFacts(_evidence: unknown): any {
  throw new EditionUnavailableError("ee-cloud-runtime", "buildWorkerWarmLeaseParkingFacts");
}

export async function finishWarmLeaseTimeoutHandoff(_input: {
  leaseManager: {
    finish(checkout: any, facts: any, options?: any): Promise<any>;
    quarantine(checkout: any, options?: any): Promise<any>;
  };
  onFinishError: (error: unknown) => void;
  onQuarantineError: (error: unknown) => void;
  [key: string]: any;
}): Promise<"parked" | "deferred" | "destroyed" | "not_owned" | "fail_closed"> {
  throw new EditionUnavailableError("ee-cloud-runtime", "finishWarmLeaseTimeoutHandoff");
}
