// Not in the open-source edition. Private source: same path.
export interface LifecycleEmailDaemon {
  start(): void;
  stop(): Promise<void>;
}
