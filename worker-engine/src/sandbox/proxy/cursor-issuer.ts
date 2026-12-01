import type { SandboxTokenIssuer } from "./tokens.ts";

/** The exact raw proxy credential that minted a derived Cursor JWT. */
export type CursorJwtIssuer =
  | ({ kind: "sandbox" } & SandboxTokenIssuer)
  | {
      kind: "runtime";
      tokenId: string;
      serverId: string;
      sessionId: string | null;
    };

/** Stable, secret-free identity shared by the JWT store and turn cleanup. */
export function cursorJwtIssuerKey(issuer: CursorJwtIssuer): string {
  return issuer.kind === "sandbox" ? `sandbox:${issuer.tokenIdentity}` : `runtime:${issuer.tokenId}`;
}
