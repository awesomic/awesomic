import { mock } from "bun:test";
import * as directoryFd from "../../../agent/directory-fd.ts";

/**
 * Makes the attestor's descriptor-bound delete report success while leaving the
 * leaf in place, so the attestor's own post-delete re-read is the only thing
 * standing between a delete that silently did nothing and a `workspace_deleted`
 * proof. Loaded with `bun run --preload` into a child process, so the module mock
 * never reaches any other test file.
 */
const real = { ...directoryFd };
mock.module(new URL("../../../agent/directory-fd.ts", import.meta.url).href, () => ({
  ...real,
  replaceFileInDirectoryIfBound: () => true,
}));
