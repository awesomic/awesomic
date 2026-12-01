import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ProjectFile } from "../../api/files";
import type { FileUploadManager } from "../use-file-upload";

type CoordinatorOptions = {
  parentFolderId?: string | null;
  signal?: AbortSignal;
  onProgress?: (loaded: number, total: number) => void;
  onVerifying?: () => void;
  onRetryFrom?: (offset: number) => void;
};
type CoordinatorCall = {
  projectId: string;
  file: File;
  options: CoordinatorOptions;
  resolve: (file: ProjectFile) => void;
  reject: (error: Error) => void;
};

const calls: CoordinatorCall[] = [];
mock.module("../../lib/upload-file", () => ({
  clampTransferProgress: (bytes: number, total: number) =>
    total > 0 ? Math.max(0, Math.min(bytes, Math.floor(total * 0.99))) : 0,
  uploadFileToProject: (projectId: string, file: File, options: CoordinatorOptions) =>
    new Promise<ProjectFile>((resolve, reject) => {
      calls.push({ projectId, file, options, resolve, reject });
      options.signal?.addEventListener("abort", () => reject(new Error("upload_aborted")), { once: true });
    }),
}));

const { useFileUpload } = await import("../use-file-upload");
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let manager: FileUploadManager;

function Harness() {
  manager = useFileUpload({ projectId: "project-1", parentFolderId: "folder-default" });
  return null;
}

function currentState() {
  return Object.values(manager.uploads)[0];
}

function currentCall(): CoordinatorCall {
  const call = calls[0];
  if (!call) throw new Error("coordinator_not_called");
  return call;
}

function resultFor(file: File): ProjectFile {
  return {
    id: "file-1",
    projectId: "project-1",
    parentFolderId: "folder-explicit",
    kind: "file",
    name: file.name,
    mimeType: file.type,
    sizeBytes: file.size,
    storagePath: "projects/project-1/file-1",
    externalUrl: null,
    purpose: null,
    labels: [],
    metadata: {},
    uploadStatus: "active",
    currentVersionId: null,
    sourceRunId: null,
    uploadedBy: "user-1",
    uploadedByName: "Test User",
    uploadedByEmail: "test@example.com",
    createdAt: "2026-09-08T00:00:00.000Z",
    updatedAt: "2026-09-08T00:00:00.000Z",
    deletedAt: null,
  };
}

beforeEach(async () => {
  calls.length = 0;
  const { window, document } = parseHTML("<html><body><div id='root'></div></body></html>");
  globalThis.window = window as unknown as Window & typeof globalThis;
  globalThis.document = document as unknown as Document;
  globalThis.HTMLElement = window.HTMLElement as typeof HTMLElement;
  root = createRoot(document.getElementById("root") as HTMLElement);
  await act(async () => root.render(<Harness />));
});

afterEach(async () => {
  await act(async () => root.unmount());
});

describe("useFileUpload chunk coordinator seam", () => {
  test("keeps transfer below Ready and exposes retry and Verifying states", async () => {
    const file = new File([new Uint8Array(100)], "brief.pdf", { type: "application/pdf" });
    let upload!: Promise<ProjectFile | null>;
    await act(async () => {
      upload = manager.startUpload(file, { parentFolderId: "folder-explicit" });
    });

    expect(calls).toHaveLength(1);
    const call = currentCall();
    expect(call.projectId).toBe("project-1");
    expect(call.file).toBe(file);
    expect(call.options.parentFolderId).toBe("folder-explicit");
    expect(call.options.signal).toBeInstanceOf(AbortSignal);

    await act(async () => call.options.onProgress?.(100, 100));
    expect(currentState()).toMatchObject({ status: "uploading", progress: 0.99 });

    await act(async () => call.options.onRetryFrom?.(40));
    expect(currentState()).toMatchObject({ status: "uploading", progress: 0.4, etaLabel: null });

    await act(async () => call.options.onRetryFrom?.(100));
    expect(currentState()).toMatchObject({ status: "uploading", progress: 0.99, etaLabel: null });

    await act(async () => call.options.onVerifying?.());
    expect(currentState()).toMatchObject({ status: "processing", progress: 0.99 });

    const ready = resultFor(file);
    await act(async () => call.resolve(ready));
    expect(await upload).toBe(ready);
    expect(currentState()).toMatchObject({ status: "done", progress: 1, result: ready });
  });

  test("cancel aborts the coordinator signal and removes the Files row", async () => {
    const file = new File([new Uint8Array(10)], "cancel.pdf", { type: "application/pdf" });
    let upload!: Promise<ProjectFile | null>;
    await act(async () => {
      upload = manager.startUpload(file);
    });
    const call = currentCall();
    const id = Object.keys(manager.uploads)[0];
    if (!id) throw new Error("upload_row_missing");

    await act(async () => manager.cancel(id));

    expect(call.options.signal?.aborted).toBe(true);
    expect(manager.uploads).toEqual({});
    expect(await upload).toBeNull();
  });
});
