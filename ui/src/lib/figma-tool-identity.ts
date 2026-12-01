export function figmaConnectedIdentity(settings: Record<string, unknown>): string | null {
  const label = settingString(settings, "connectedByLabel") ?? settingString(settings, "connected_by_label");
  if (label) return label;

  const handle = settingString(settings, "figmaUserHandle") ?? settingString(settings, "figma_user_handle");
  if (handle) return handle.startsWith("@") ? handle : `@${handle}`;

  return settingString(settings, "figmaUserId") ?? settingString(settings, "figma_user_id");
}

function settingString(settings: Record<string, unknown>, key: string): string | null {
  const value = settings[key];
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed || null;
}
