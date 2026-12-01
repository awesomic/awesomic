/**
 * A Files write-through whose bootstrap gate and per-path refresh record
 * whether the caller still held its transaction locks at that moment. Both run
 * on other connections in production, so either one under the caller's locks
 * hangs the project (C1).
 */
import { createFakeProjectDriveAccess } from "@/sandbox/__tests__/fake-project-drive-access.ts";
import { PROJECT_DRIVE_LEASE_REASONS } from "@/sandbox/project-drive-access.ts";
import { configureDriveWriteThrough } from "../drive-write-through.ts";

export interface DriveWriteProbeStep {
  step: "bootstrap" | "refresh";
  locked: boolean;
}

export function configureProbedDriveWrite(isLocked: () => boolean | Promise<boolean>) {
  const fake = createFakeProjectDriveAccess({ bootstrapped: true });
  const steps: DriveWriteProbeStep[] = [];
  // The streamed fetch lands its temp file on the fake Drive, as `curl -o` would.
  fake.state.runAsApp = async (command) => {
    const out = command.args[3];
    const projectId = fake.state.commands.at(-1)?.projectId;
    if (out && projectId) {
      const side = await fake.access.open({ projectId, reason: PROJECT_DRIVE_LEASE_REASONS.FilesWrite });
      await side.writeFile(out, new TextEncoder().encode("streamed"));
      await side.release();
    }
    return { exitCode: 0, stdout: "", stderr: "" };
  };
  configureDriveWriteThrough({
    access: {
      ...fake.access,
      readBootstrappedDriveId: async (projectId) => {
        steps.push({ step: "bootstrap", locked: await isLocked() });
        return fake.access.readBootstrappedDriveId(projectId);
      },
    },
    isProjectOnDrive: async () => true,
    holdStoreWrite: async () => ({ [Symbol.asyncDispose]: async () => {} }),
    refreshMirror: async () => {
      steps.push({ step: "refresh", locked: await isLocked() });
    },
    proxyOrigin: "https://worker.somic.test",
  });
  return { fake, steps };
}
