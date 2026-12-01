import { afterEach } from "bun:test";
import { apiNetworkBackoff, apiPathBackoff } from "./lib/api-network-backoff";

afterEach(() => {
  apiNetworkBackoff.reset();
  apiPathBackoff.reset();
});
