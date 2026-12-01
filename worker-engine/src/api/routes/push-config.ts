import type { WebPushConfig } from "@/push/web-push-config.ts";

export function createPushConfigRoutes(config: WebPushConfig) {
  return {
    async get(): Promise<Response> {
      return Response.json({
        enabled: config.enabled,
        application_server_key: config.enabled ? config.publicKey : null,
      });
    },
  };
}
