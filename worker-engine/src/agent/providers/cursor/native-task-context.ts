// Not in the open-source edition. Private source: same path.
// Same answer as the private resolver: only an image attachment needs native media tools.

export interface NativeTaskMcpContext {
  requiresNativeMediaTools: boolean;
  nativeMediaReason?: "native_media" | "attachment_delivery_unproven";
}

export function resolveNativeTaskMcpRequirements(
  turnInput: { attachments: readonly { type: string }[] },
  _promptSkills: readonly unknown[],
): NativeTaskMcpContext {
  return turnInput.attachments.some((attachment) => attachment.type === "image")
    ? { requiresNativeMediaTools: true, nativeMediaReason: "attachment_delivery_unproven" }
    : { requiresNativeMediaTools: false };
}

export const NO_DECLARED_NATIVE_TASK_MCP_CONTEXT: NativeTaskMcpContext = Object.freeze(
  resolveNativeTaskMcpRequirements({ attachments: [] }, []),
);
