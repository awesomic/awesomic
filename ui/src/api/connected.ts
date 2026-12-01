import * as v from "valibot";
import { disconnectApp, removeAppScope, setAppScope } from "./apps";
import { request } from "./client";
import { bindMcpInstallation, unbindMcpInstallation } from "./mcp";
import { bindSkill, unbindSkill } from "./skills";

const ConnectedManageSchema = v.object({
  kind: v.picklist(["app_scope", "app_connection", "skill_binding", "mcp_binding"]),
  id: v.string(),
});

const ConnectedItemSchema = v.object({
  kind: v.picklist(["app", "mcp", "skill", "prompt"]),
  id: v.string(),
  ref: v.string(),
  name: v.string(),
  logoUrl: v.nullable(v.string()),
  scopeType: v.picklist(["user", "project", "team"]),
  scopeId: v.nullable(v.string()),
  owner: v.nullable(v.object({ id: v.string(), displayName: v.string() })),
  mine: v.boolean(),
  status: v.string(),
  manage: v.nullable(ConnectedManageSchema),
});
const ConnectedResponseSchema = v.object({ items: v.array(ConnectedItemSchema) });
export type ConnectedItem = v.InferOutput<typeof ConnectedItemSchema>;
export type ConnectedScope = "user" | "project" | "team";
export type ConnectedAccessScope =
  | { type: "user"; id: string }
  | { type: "team"; id: string }
  | { type: "project"; id: string; name: string };
type ConnectedResponse = v.InferOutput<typeof ConnectedResponseSchema>;

export interface ConnectedMutationApi {
  disconnectApp: typeof disconnectApp;
  removeAppScope: typeof removeAppScope;
  setAppScope: (input: { toolkit: string; scopeType: "project" | "team"; scopeId: string }) => Promise<void>;
  bindSkill: typeof bindSkill;
  unbindSkill: typeof unbindSkill;
  bindMcpInstallation: typeof bindMcpInstallation;
  unbindMcpInstallation: typeof unbindMcpInstallation;
}

const connectedMutationApi: ConnectedMutationApi = {
  disconnectApp,
  removeAppScope,
  setAppScope: async (input) => {
    await setAppScope(input);
  },
  bindSkill,
  unbindSkill,
  bindMcpInstallation,
  unbindMcpInstallation,
};

export function listConnected(scope: ConnectedScope = "user", scopeId?: string | null): Promise<ConnectedResponse> {
  const qs = new URLSearchParams({ scope });
  if (scopeId) qs.set("scope_id", scopeId);
  return request<ConnectedResponse>(`/connected?${qs.toString()}`, { schema: ConnectedResponseSchema });
}

function currentMcpScope(item: ConnectedItem) {
  return { scopeType: item.scopeType, scopeId: item.scopeType === "team" ? null : item.scopeId } as const;
}

export async function removeConnectedItem(
  item: ConnectedItem,
  api: ConnectedMutationApi = connectedMutationApi,
): Promise<void> {
  if (!item.manage) throw new Error("This connection is managed elsewhere");
  switch (item.manage.kind) {
    case "app_scope":
      await api.removeAppScope(item.manage.id);
      return;
    case "app_connection":
      await api.disconnectApp(item.manage.id);
      return;
    case "skill_binding":
      await api.unbindSkill(item.ref, item.scopeType, item.scopeId);
      return;
    case "mcp_binding":
      await api.unbindMcpInstallation(item.manage.id, currentMcpScope(item));
  }
}

export async function changeConnectedItemScope(
  item: ConnectedItem,
  next: ConnectedAccessScope,
  api: ConnectedMutationApi = connectedMutationApi,
): Promise<void> {
  if (!item.manage) throw new Error("This connection is managed elsewhere");
  if (item.scopeType === next.type && (next.type !== "project" || item.scopeId === next.id)) return;

  if (item.manage.kind === "app_connection" || item.manage.kind === "app_scope") {
    if (next.type === "user") {
      if (item.manage.kind === "app_scope") await api.removeAppScope(item.manage.id);
      return;
    }
    await api.setAppScope({ toolkit: item.ref, scopeType: next.type, scopeId: next.id });
    return;
  }

  if (item.manage.kind === "skill_binding") {
    await api.unbindSkill(item.ref, item.scopeType, item.scopeId);
    try {
      await api.bindSkill(item.ref, next.type, next.type === "project" ? next.id : null);
    } catch (error) {
      try {
        await api.bindSkill(item.ref, item.scopeType, item.scopeType === "project" ? item.scopeId : null);
      } catch (restoreError) {
        throw new AggregateError([error, restoreError], "Could not change access or restore the previous skill access");
      }
      throw error;
    }
    return;
  }

  await api.unbindMcpInstallation(item.manage.id, currentMcpScope(item));
  try {
    await api.bindMcpInstallation(item.manage.id, {
      scopeType: next.type,
      scopeId: next.type === "team" ? null : next.id,
    });
  } catch (error) {
    try {
      await api.bindMcpInstallation(item.manage.id, currentMcpScope(item));
    } catch (restoreError) {
      throw new AggregateError([error, restoreError], "Could not change access or restore the previous app access");
    }
    throw error;
  }
}
