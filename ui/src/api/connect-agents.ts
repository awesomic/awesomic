import { request } from "./client";

export type ConnectScope = "read" | "chat";
export interface ConnectEntry {
  id: string;
  kind: "oauth" | "personal_key";
  label: string;
  scopes: ConnectScope[];
  resource: string;
  createdAt: string;
  lastUsedAt: string | null;
  redirectHost?: string | null;
  last4?: string;
}

export function listConnectGrants(): Promise<{ grants: ConnectEntry[] }> {
  return request("/connect/grants");
}
export function listConnectKeys(): Promise<{ keys: ConnectEntry[] }> {
  return request("/connect/keys");
}
export function createConnectKey(input: {
  label: string;
  scopes: ConnectScope[];
}): Promise<{ key: ConnectEntry; token: string }> {
  return request("/connect/keys", { method: "POST", body: input, retry: false });
}
export function revokeConnectEntry(entry: ConnectEntry): Promise<void> {
  return request(`/connect/${entry.kind === "oauth" ? "grants" : "keys"}/${entry.id}`, {
    method: "DELETE",
    retry: false,
  });
}
