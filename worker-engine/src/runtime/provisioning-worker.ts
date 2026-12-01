// Not in the open-source edition. Private source: same path.
// DigitalOcean provisioning runs only with a DigitalOcean token, which this edition cannot serve.
import { EditionUnavailableError } from "../ee/edition-unavailable.ts";

export type ProvisioningWorker = any;

export function createProvisioningWorker(_deps: {
  onProvisionFailed?: (serverId: string) => Promise<void> | void;
  [key: string]: any;
}): ProvisioningWorker {
  throw new EditionUnavailableError("ee-cloud-runtime", "createProvisioningWorker");
}
