import * as v from "valibot";
import { request } from "./client";

/** Where this account is signed in on this Studio host. Tokens never leave the server. */
const SessionSchema = v.object({
  id: v.pipe(v.string(), v.minLength(1)),
  deviceLabel: v.nullable(v.string()),
  createdAt: v.pipe(
    v.string(),
    v.transform((value) => Date.parse(value)),
    v.check((value) => Number.isFinite(value), "Invalid date"),
  ),
  current: v.boolean(),
});
const SessionsSchema = v.object({ sessions: v.array(SessionSchema) });
const SignOutOthersSchema = v.object({ revoked: v.number() });

export type AccountSession = v.InferOutput<typeof SessionSchema>;

export async function listAccountSessions(): Promise<AccountSession[]> {
  const result = await request<v.InferOutput<typeof SessionsSchema>>("/auth/sessions", { schema: SessionsSchema });
  return result.sessions;
}

export async function signOutAccountSession(sessionId: string): Promise<void> {
  await request(`/auth/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE", retry: false });
}

/** Signs out every other device; returns how many were signed out. */
export async function signOutOtherAccountSessions(): Promise<number> {
  const result = await request<v.InferOutput<typeof SignOutOthersSchema>>("/auth/sessions/sign-out-others", {
    method: "POST",
    body: {},
    retry: false,
    schema: SignOutOthersSchema,
  });
  return result.revoked;
}
