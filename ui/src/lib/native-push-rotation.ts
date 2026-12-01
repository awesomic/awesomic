/**
 * The one serialization authority for a native token while an auth identity is
 * current. Closing it is synchronous: no later bind can start, an in-flight
 * bind is drained, and every known server token is retired before it reopens.
 */
export class NativePushMutationCoordinator {
  private currentToken: string | null = null;
  private readonly retirementDebt = new Set<string>();
  private readonly inFlightTokens = new Set<string>();
  private chain: Promise<void> = Promise.resolve();
  private closed = false;
  private readonly bind: (token: string, hidePreview: boolean) => Promise<void>;
  private readonly retire: (token: string) => Promise<void>;

  constructor(bind: (token: string, hidePreview: boolean) => Promise<void>, retire: (token: string) => Promise<void>) {
    this.bind = bind;
    this.retire = retire;
  }

  reconcile(readToken: () => Promise<string | null>, hidePreview: boolean, isCurrent: () => boolean): Promise<boolean> {
    if (this.closed) return Promise.reject(new Error("Native push identity is retired."));
    return this.enqueue(async () => {
      if (!this.canMutate(isCurrent)) return false;
      const token = await readToken();
      if (!token || !this.canMutate(isCurrent)) return false;
      this.inFlightTokens.add(token);
      // A rejected request is ambiguous: the server may have committed the
      // bind before its response was lost. Retire it unless this exact bind
      // later becomes the current authoritative binding.
      this.retirementDebt.add(token);
      try {
        if (!this.canMutate(isCurrent)) return false;
        await this.bind(token, hidePreview);
        if (!this.canMutate(isCurrent)) {
          this.retirementDebt.add(token);
          return false;
        }
        const previous = this.currentToken;
        this.currentToken = token;
        this.retirementDebt.delete(token);
        if (previous && previous !== token) this.retirementDebt.add(previous);
        await this.retireDebt(isCurrent);
        return true;
      } finally {
        this.inFlightTokens.delete(token);
      }
    });
  }

  /** Closes immediately, then drains prior binds before authoritative retirement. */
  close(readToken: () => Promise<string | null>): Promise<void> {
    this.closed = true;
    const job = this.chain
      .catch(() => {})
      .then(async () => {
        const tokens = new Set<string>([
          ...(this.currentToken ? [this.currentToken] : []),
          ...this.retirementDebt,
          ...this.inFlightTokens,
        ]);
        try {
          const token = await readToken();
          if (token) tokens.add(token);
        } catch (error) {
          // A plugin read supplements tracked server tokens; it must not stop
          // their authoritative retirement. With no known token, though, the
          // failed read is the only outcome we have and must remain visible.
          if (tokens.size === 0) throw error;
        }
        const failures: unknown[] = [];
        for (const current of tokens) {
          try {
            await this.retire(current);
          } catch (error) {
            this.retirementDebt.add(current);
            failures.push(error);
          }
        }
        if (failures.length > 0) throw failures[0];
        this.currentToken = null;
        this.retirementDebt.clear();
      });
    this.chain = job.catch(() => {});
    return job;
  }

  snapshot(): { currentToken: string | null; retirementDebt: string[]; closed: boolean } {
    return { currentToken: this.currentToken, retirementDebt: [...this.retirementDebt], closed: this.closed };
  }

  private canMutate(isCurrent: () => boolean): boolean {
    return !this.closed && isCurrent();
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const job = this.chain.catch(() => {}).then(operation);
    this.chain = job.then(
      () => {},
      () => {},
    );
    return job;
  }

  private async retireDebt(isCurrent: () => boolean): Promise<void> {
    for (const token of [...this.retirementDebt]) {
      if (!this.canMutate(isCurrent)) return;
      try {
        await this.retire(token);
        if (this.canMutate(isCurrent)) this.retirementDebt.delete(token);
      } catch {
        // Debt is retried by a later reconciliation or the mandatory close.
      }
    }
  }
}
