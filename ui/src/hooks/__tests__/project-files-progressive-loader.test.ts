import { describe, expect, test } from "bun:test";
import type { ProjectFile } from "../../api/files";
import { loadProjectFilesProgressively, type ProjectFilesPageLoader } from "../project-files-progressive-loader";

function file(id: string, projectId = "project-a"): ProjectFile {
  return { id, projectId, name: `${id}.txt` } as ProjectFile;
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

describe("loadProjectFilesProgressively", () => {
  test("publishes the first non-empty page before the full catalog settles", async () => {
    const result = deferred<ProjectFile[]>();
    let onProgress: ((files: readonly ProjectFile[]) => void) | undefined;
    const loader: ProjectFilesPageLoader = async (_params, _maxPages, callback) => {
      onProgress = callback;
      return result.promise;
    };
    const published: ProjectFile[][] = [];
    let settled = false;
    const loading = loadProjectFilesProgressively({
      projectId: "project-a",
      revealFirstPage: true,
      loadAllFiles: loader,
      isCurrent: () => true,
      publishFirstPage: (files) => published.push(files),
    }).then((files) => {
      settled = true;
      return files;
    });

    await Promise.resolve();
    onProgress?.([file("first")]);
    expect(published.map((files) => files.map((item) => item.id))).toEqual([["first"]]);
    expect(settled).toBe(false);

    result.resolve([file("first"), file("last")]);
    await expect(loading).resolves.toEqual([file("first"), file("last")]);
  });

  test("publishes at most one early page and never exposes the loader's array identity", async () => {
    const source = [file("first")];
    const published: ProjectFile[][] = [];
    const loader: ProjectFilesPageLoader = async (_params, _maxPages, onProgress) => {
      onProgress(source);
      source.push(file("second"));
      onProgress(source);
      return source;
    };

    await loadProjectFilesProgressively({
      projectId: "project-a",
      revealFirstPage: true,
      loadAllFiles: loader,
      isCurrent: () => true,
      publishFirstPage: (files) => published.push(files),
    });

    expect(published).toHaveLength(1);
    expect(published[0]).not.toBe(source);
    expect(published[0]?.map((item) => item.id)).toEqual(["first"]);
  });

  test("keeps an existing settled catalog atomic during refresh", async () => {
    const published: ProjectFile[][] = [];
    const loader: ProjectFilesPageLoader = async (_params, _maxPages, onProgress) => {
      onProgress([file("partial")]);
      return [file("updated")];
    };

    await expect(
      loadProjectFilesProgressively({
        projectId: "project-a",
        revealFirstPage: false,
        loadAllFiles: loader,
        isCurrent: () => true,
        publishFirstPage: (files) => published.push(files),
      }),
    ).resolves.toEqual([file("updated")]);
    expect(published).toEqual([]);
  });

  test("ignores progressive and final results after the request becomes stale", async () => {
    let current = true;
    const published: ProjectFile[][] = [];
    const loader: ProjectFilesPageLoader = async (_params, _maxPages, onProgress) => {
      current = false;
      onProgress([file("stale")]);
      return [file("stale")];
    };

    await expect(
      loadProjectFilesProgressively({
        projectId: "project-a",
        revealFirstPage: true,
        loadAllFiles: loader,
        isCurrent: () => current,
        publishFirstPage: (files) => published.push(files),
      }),
    ).resolves.toBeNull();
    expect(published).toEqual([]);
  });

  test("leaves an already-published page available when a later page fails", async () => {
    const published: ProjectFile[][] = [];
    const loader: ProjectFilesPageLoader = async (_params, _maxPages, onProgress) => {
      onProgress([file("first")]);
      throw new Error("page two failed");
    };

    await expect(
      loadProjectFilesProgressively({
        projectId: "project-a",
        revealFirstPage: true,
        loadAllFiles: loader,
        isCurrent: () => true,
        publishFirstPage: (files) => published.push(files),
      }),
    ).rejects.toThrow("page two failed");
    expect(published.map((files) => files.map((item) => item.id))).toEqual([["first"]]);
  });

  test("threads the caller's abort signal through the page-loader contract", async () => {
    const controller = new AbortController();
    let receivedSignal: AbortSignal | undefined;
    const loader: ProjectFilesPageLoader = async (_params, _maxPages, _onProgress, options) => {
      receivedSignal = options?.signal;
      return [];
    };

    await expect(
      loadProjectFilesProgressively({
        projectId: "project-a",
        revealFirstPage: true,
        loadAllFiles: loader,
        signal: controller.signal,
        isCurrent: () => true,
        publishFirstPage: () => {},
      }),
    ).resolves.toEqual([]);
    expect(receivedSignal).toBe(controller.signal);
  });
});
