/**
 * Cost tracker: in-memory ledger of per-call costs for the imagegen MCP server.
 *
 * Costs are supplied by the upstream APIs (OpenRouter response.usage.cost for
 * images and video). No local price estimation —
 * upstream is the source of truth.
 */

/** A single cost entry for an image/video generation call. */
export interface CostEntry {
  id: string;
  model: string;
  cost_usd: number;
  timestamp: string;
}

/** Aggregated cost statistics. */
export interface CostStats {
  total_calls: number;
  total_cost_usd: number;
  entries: CostEntry[];
}

/**
 * In-memory cost tracker for media generation calls.
 * Source of truth for dashboard/DB is `CostAggregator` in monitoring/; this
 * tracker only echoes cost back in the MCP tool response.
 */
export class CostTracker {
  private entries: CostEntry[] = [];

  /** Record a cost entry. `costUsd` must come from the provider API. */
  record(model: string, costUsd: number): CostEntry {
    const entry: CostEntry = {
      id: `cost-${Date.now().toString(36)}-${Math.random().toString(36).substring(2, 6)}`,
      model,
      cost_usd: Math.round(costUsd * 1_000_000) / 1_000_000,
      timestamp: new Date().toISOString(),
    };
    this.entries.push(entry);
    return entry;
  }

  getStats(): CostStats {
    let total = 0;
    for (const entry of this.entries) total += entry.cost_usd;
    return {
      total_calls: this.entries.length,
      total_cost_usd: Math.round(total * 1_000_000) / 1_000_000,
      entries: [...this.entries],
    };
  }

  getRecent(count: number): CostEntry[] {
    return this.entries.slice(-count);
  }

  reset(): void {
    this.entries = [];
  }
}
