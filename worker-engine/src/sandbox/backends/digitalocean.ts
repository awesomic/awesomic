// Not in the open-source edition. Private source: same path.
// The DigitalOcean droplet backend is not here; core constructs it only for an attached paid server.
import { EditionUnavailableError } from "../../ee/edition-unavailable.ts";

export class DigitalOceanDropletBackend {
  [key: string]: any;
  constructor(..._args: any[]) {
    throw new EditionUnavailableError("ee-cloud-runtime", "DigitalOceanDropletBackend");
  }
  acquireRevocable(..._args: any[]): Promise<any> {
    throw new EditionUnavailableError("ee-cloud-runtime", "DigitalOceanDropletBackend.acquireRevocable");
  }
}
