import { request } from "./client";

export async function saveNativePushToken(token: string, hidePreview: boolean): Promise<void> {
  await request("/native-push-tokens", {
    method: "POST",
    body: { token, hidePreview },
    retry: false,
  });
}

export async function deleteNativePushToken(token: string): Promise<void> {
  await request("/native-push-tokens", {
    method: "DELETE",
    body: { token },
    retry: false,
  });
}
