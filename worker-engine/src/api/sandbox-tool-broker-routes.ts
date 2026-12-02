/**
 * Host routes for the MCP tool brokers an in-sandbox (Vercel) or in-Droplet
 * (DigitalOcean) agent calls: templates RAG, project files, the Studio tools
 * (schedule / ask-user / skills / project chats / Trends), site management,
 * video studio, memory and transfer. Every broker derives its session and turn from its own audience-
 * pinned token, never from the request body; this module only maps a path
 * prefix to its broker and hands it the host dependencies it needs.
 */

import type { BrowserTabsToolRuntime } from "@/agent/capabilities/browser-tabs-tool.ts";
import {
  STUDIO_TOOLS_PROXY_PREFIX,
  studioToolsServerFromPath,
} from "@/agent/capabilities/studio-tools-broker-contract.ts";
import type { TrendsSubmitToolRuntime } from "@/agent/capabilities/trends-submit-tool.ts";
import type { ChatEventBus } from "@/agent/chat-event-bus.ts";
import type { AgentQuestionRuntime } from "@/agent/questions.ts";
import type { RunAgentCaller } from "@/agent/run-agent/cross-worker.ts";
import type { AgentSessionStore } from "@/agent/session.ts";
import type { AppsRuntime } from "@/apps/apps-service.ts";
import type { PgPool } from "@/db/pool.ts";
import type { ProjectEventBus } from "@/events/project-event-bus.ts";
import type { EmbedResolvedConfig } from "@/lib/embeddings.ts";
import type { ProjectChatsTurnQueue } from "@/projects/project-chats.ts";
import { searchTemplatesRag } from "@/rag/search-templates-rag.ts";
import type { RuntimeTokenStore } from "@/runtime/runtime-token-store.ts";
import type { RuntimeTokenAudience } from "@/runtime/runtime-wire.ts";
import { hostProjectFileWorkspaceMutator } from "@/sandbox/project-files-workspace-mutator.ts";
import { observeBrokerRequest } from "@/sandbox/proxy/broker-request-log.ts";
import {
  PROJECT_FILES_PROXY_PREFIX,
  SITE_MANAGEMENT_PROXY_PREFIX,
  TEMPLATES_RAG_PROXY_PREFIX,
  VIDEO_STUDIO_PROXY_PREFIX,
} from "@/sandbox/proxy/handler.ts";
import { handleMemoryProxy, MEMORY_PROXY_PREFIX } from "@/sandbox/proxy/memory.ts";
import { handleProjectFilesProxy } from "@/sandbox/proxy/project-files.ts";
import type { ProxyRateLimiter } from "@/sandbox/proxy/rate-limit.ts";
import { handleSiteManagementProxy } from "@/sandbox/proxy/site-management.ts";
import { handleStudioToolsProxy } from "@/sandbox/proxy/studio-tools.ts";
import { handleTemplatesRagProxy } from "@/sandbox/proxy/templates-rag.ts";
import { handleTransferProxy, TRANSFER_PROXY_PREFIX } from "@/sandbox/proxy/transfer.ts";
import { handleVideoStudioProxy } from "@/sandbox/proxy/video-studio.ts";
import type {
  createHostSiteManagementWorkspaceProjector,
  RunningWorkspaceFileReader,
} from "@/sandbox/site-management-workspace-projector.ts";
import type { SchedulingStore } from "@/scheduling/scheduling-service.ts";

export interface SandboxToolBrokerRouteDeps {
  pool: PgPool;
  rateLimiter: ProxyRateLimiter | undefined;
  /** Read per search: null while the server has no OpenRouter key. */
  templatesRagEmbedConfig: () => EmbedResolvedConfig | null;
  /** DB-backed `rt_` verification; undefined when the runtime-server feature is off. */
  verifyRuntimeToken:
    | ((input: {
        token: string;
        audience: RuntimeTokenAudience;
        sessionId: string;
      }) => ReturnType<RuntimeTokenStore["verify"]>)
    | undefined;
  runtimeTokenStore: RuntimeTokenStore | undefined;
  siteManagementWorkspaceProjector: ReturnType<typeof createHostSiteManagementWorkspaceProjector>;
  projectEventBus: ProjectEventBus | undefined;
  agentSessionStore: AgentSessionStore | undefined;
  queue?: ProjectChatsTurnQueue;
  agentQuestionRuntime: AgentQuestionRuntime | undefined;
  schedulingService: SchedulingStore | undefined;
  chatEventBus: Pick<ChatEventBus, "publish"> | undefined;
  notifyProjectChatsChanged: (projectId: string) => Promise<void>;
  trendsSubmit: Omit<TrendsSubmitToolRuntime, "currentMessageId"> | undefined;
  readRunningWorkspaceFile: RunningWorkspaceFileReader;
  /** Connected apps; null when Composio is not configured on this server. */
  apps: AppsRuntime | null;
  /** Reaches the worker that owns a live turn for `run_agent`. */
  runAgent: RunAgentCaller | undefined;
  /** The agent's `browser_tabs` tool host; absent when the in-app browser is not mounted. */
  browserTabs?: BrowserTabsToolRuntime;
}

/** The broker response for `pathname`, or null when no tool broker owns that path. */
export function routeSandboxToolBroker(
  req: Request,
  pathname: string,
  deps: SandboxToolBrokerRouteDeps,
): Promise<Response> | null {
  // Templates MCP runs its RAG search on the host (DB + embedding key stay host-side).
  if (pathname.startsWith(TEMPLATES_RAG_PROXY_PREFIX)) {
    return handleTemplatesRagProxy(req, {
      search: (params) => searchTemplatesRag({ pool: deps.pool, embedConfig: deps.templatesRagEmbedConfig() }, params),
      rateLimiter: deps.rateLimiter,
      verifyRuntimeToken: deps.verifyRuntimeToken,
    });
  }

  // project_files MCP lists/copies files from other accessible projects; the
  // sandbox receives only authorized metadata or selected file bytes.
  if (pathname.startsWith(PROJECT_FILES_PROXY_PREFIX)) {
    return observeBrokerRequest(req, PROJECT_FILES_PROXY_PREFIX, (identifyRequest) =>
      handleProjectFilesProxy(req, {
        pool: deps.pool,
        rateLimiter: deps.rateLimiter,
        verifyRuntimeToken: deps.verifyRuntimeToken,
        mutateWorkspace: hostProjectFileWorkspaceMutator,
        identifyRequest,
      }),
    );
  }

  // Schedule, ask-user, skills, project chats, Trends, apps and sub-agent tools (DB, live chat bus and the Composio key stay host-side).
  // Session/turn come from the `studio.tools` token, never the request.
  if (deps.agentSessionStore && pathname.startsWith(STUDIO_TOOLS_PROXY_PREFIX)) {
    const server = studioToolsServerFromPath(pathname);
    const store = deps.agentSessionStore;
    return observeBrokerRequest(
      req,
      server ? `${STUDIO_TOOLS_PROXY_PREFIX}/${server}` : STUDIO_TOOLS_PROXY_PREFIX,
      (identifyRequest) =>
        handleStudioToolsProxy(req, {
          pool: deps.pool,
          store,
          queue: deps.queue,
          questionRuntime: deps.agentQuestionRuntime,
          scheduling: deps.schedulingService,
          chatEventBus: deps.chatEventBus,
          notifyProjectChatsChanged: deps.notifyProjectChatsChanged,
          trendsSubmit: deps.trendsSubmit,
          readRunningWorkspaceFile: deps.readRunningWorkspaceFile,
          apps: deps.apps ?? undefined,
          runAgent: deps.runAgent,
          runtimeTokenStore: deps.runtimeTokenStore,
          rateLimiter: deps.rateLimiter,
          ...(deps.browserTabs ? { browserTabs: deps.browserTabs } : {}),
          identifyRequest,
        }),
    );
  }

  if (pathname.startsWith(SITE_MANAGEMENT_PROXY_PREFIX)) {
    return observeBrokerRequest(req, SITE_MANAGEMENT_PROXY_PREFIX, (identifyRequest) =>
      handleSiteManagementProxy(req, {
        pool: deps.pool,
        rateLimiter: deps.rateLimiter,
        verifyRuntimeToken: deps.verifyRuntimeToken,
        projectWorkspaceFile: deps.siteManagementWorkspaceProjector,
        identifyRequest,
      }),
    );
  }

  // Agent graph inspection and semantic edits execute on the host with
  // task-scoped authorization; DB and Redis never enter the VM.
  if (pathname.startsWith(VIDEO_STUDIO_PROXY_PREFIX)) {
    return handleVideoStudioProxy(req, {
      pool: deps.pool,
      eventBus: deps.projectEventBus,
      rateLimiter: deps.rateLimiter,
      verifyRuntimeToken: deps.verifyRuntimeToken,
    });
  }

  if (pathname.startsWith(MEMORY_PROXY_PREFIX)) {
    return handleMemoryProxy(req, { pool: deps.pool, runtimeTokenStore: deps.runtimeTokenStore });
  }

  if (pathname.startsWith(TRANSFER_PROXY_PREFIX)) {
    return handleTransferProxy(req, { pool: deps.pool, runtimeTokenStore: deps.runtimeTokenStore });
  }

  return null;
}
