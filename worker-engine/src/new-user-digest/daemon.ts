// Not in the open-source edition. Private source: same path.
export interface NewUserDigestDaemon {
  start(): void;
  stop(): Promise<void>;
}
