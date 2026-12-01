// Not in the open-source edition. Private source: same path.
import { notInstalledResponse } from "@/ee/not-installed.ts";

/** `POST /waitlist` keeps its route and answers the not-installed 404; nothing is stored. */
export function createWaitlistHandler(..._deps: unknown[]): (req: Request) => Promise<Response> {
  return async () => notInstalledResponse();
}
