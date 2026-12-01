import { type AccountDeletionService, guardAccountDeletionRequest } from "@/account-deletion/service.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { refuseCanary } from "@/auth/canary.ts";

type AccountDeletionRequestHandler = (req: Request) => Promise<Response>;

export function withAccountDeletionPreAuthGuard(handler: AccountDeletionRequestHandler): AccountDeletionRequestHandler {
  return async (req) => guardAccountDeletionRequest(req) ?? handler(req);
}

export function createAccountDeletionRoutes(service: AccountDeletionService) {
  return {
    preview: (req: Request, ctx: AuthContext) => service.preview(req, ctx),
    confirm: (req: Request, ctx: AuthContext) => {
      // The release QA canary is shared infrastructure; it must not remove itself.
      refuseCanary(ctx, "delete_account");
      return service.confirm(req, ctx);
    },
    status: (req: Request) => service.status(req),
  };
}
