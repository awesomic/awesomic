import type { DriveFolderLeftBehind } from "@/project-files/drive-write-through.ts";
import { filesSizeLimitText, listedPaths } from "@/queue/turn-workspace-export.ts";
import { MAX_BRIDGE_DIRECTORIES, MAX_BRIDGE_SCANNED_ENTRIES } from "@/sandbox/bridge-limits.ts";

/**
 * What the agent reads when a folder publish could not copy the folder whole:
 * each file under the one reason that left it behind, with the one action
 * that brings it in. A copy that named no file says why a listing can stop
 * short instead.
 */
export function sitePublishFolderIncompleteMessage(folder: string, left: DriveFolderLeftBehind): string {
  const reasons: string[] = [];
  if (left.unreadable.length > 0) {
    reasons.push(
      `Studio was not allowed to read ${listedPaths(left.unreadable)} (a path ending in / is a whole folder): the chat that wrote them keeps them private until its turn ends. If this chat wrote them there is nothing to fix; if another chat did, rebuild ${folder} in this chat or wait until that chat has finished`,
    );
  }
  if (left.tooLarge.length > 0) {
    reasons.push(
      `${listedPaths(left.tooLarge)} ${left.tooLarge.length === 1 ? "is" : "are"} over ${filesSizeLimitText()}: make ${left.tooLarge.length === 1 ? "it" : "each"} smaller or move it out of ${folder}`,
    );
  }
  if (left.caseTwins.length > 0) {
    reasons.push(
      `${listedPaths(left.caseTwins)} differ${left.caseTwins.length === 1 ? "s" : ""} from another file in the folder only by letter case: rename or remove one of each pair`,
    );
  }
  if (left.unsafeNames.length > 0) {
    reasons.push(
      `${listedPaths(left.unsafeNames)} ha${left.unsafeNames.length === 1 ? "s" : "ve"} a backslash in the name: rename it`,
    );
  }
  if (left.changing.length > 0) {
    reasons.push(
      `${listedPaths(left.changing)} kept changing while Studio copied ${left.changing.length === 1 ? "it" : "them"} (a build or another chat was still writing): wait until that writing finishes`,
    );
  }
  if (reasons.length === 0) {
    reasons.push(
      `files in it appeared or vanished while Studio listed it (a build, dev server or another chat was still writing there), or it holds more than ${MAX_BRIDGE_SCANNED_ENTRIES.toLocaleString("en-US")} files or ${MAX_BRIDGE_DIRECTORIES.toLocaleString("en-US")} folders: wait until the build finishes`,
    );
  }
  return `The folder ${folder} could not be copied from the project computer completely, so nothing was published and the live site is unchanged. ${reasons.join(". ")}. Then publish again.`;
}
