import { randomUUID } from "node:crypto";
import { closeSync } from "node:fs";
import { mkdtemp, open } from "node:fs/promises";
import { basename, join } from "node:path";
import { resolveChatContextRoot } from "../chat-context.ts";
import { resolveExternalChatContextPaths } from "../chat-context-paths.ts";
import {
  openSafeExternalContextParent,
  prepareChatContextPublication,
  publishPreparedChatContext,
} from "../chat-context-store.ts";
import { DIRECTORY_OPEN_FLAGS } from "../directory-fd.ts";

export async function publishTestChatContext(
  cwdPath: string,
  slug: string,
  taskId: string = randomUUID(),
): Promise<string> {
  const projectId = basename(cwdPath);
  const paths = resolveExternalChatContextPaths(cwdPath, projectId, slug);
  const contextParent = await openSafeExternalContextParent(cwdPath, projectId);
  const stagingRoot = await mkdtemp(join(paths.storeProjectRoot, `.chat-context-init-${taskId}-`));
  const stagingHandle = await open(stagingRoot, DIRECTORY_OPEN_FLAGS);
  try {
    prepareChatContextPublication({
      parentFd: contextParent.parentFd,
      taskId,
      projectId,
      slug,
      stagingName: basename(stagingRoot),
      stagingFd: stagingHandle.fd,
    });
    await publishPreparedChatContext({ parentFd: contextParent.parentFd, taskId, projectId, slug });
    return resolveChatContextRoot(cwdPath, slug);
  } finally {
    await stagingHandle.close();
    closeSync(contextParent.parentFd);
    closeSync(contextParent.storeFd);
    await contextParent.artifactsHandle.close();
  }
}
