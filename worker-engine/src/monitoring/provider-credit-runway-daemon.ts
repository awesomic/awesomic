// Not in the open-source edition. Private source: same path.
// The open-source edition watches no Studio-funded provider credit: start and stop do nothing.
export interface ProviderCreditRunwayDaemon {
  start(): void;
  stop(): void;
}

export function createProviderCreditRunwayDaemon(_pool: unknown): ProviderCreditRunwayDaemon {
  return { start() {}, stop() {} };
}
