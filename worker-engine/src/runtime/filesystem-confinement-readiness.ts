import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import {
  AGENT_FILESYSTEM_CONFINEMENT_ERROR_CODE,
  AgentFilesystemConfinementUnavailableError,
  SOMIC_FS_CONFINEMENT_EXECUTABLE,
  SOMIC_FS_CONFINEMENT_SOURCE_SHA256,
  SOMIC_FS_CONFINEMENT_VERSION,
} from "./agent-filesystem-policy.ts";

export const FILESYSTEM_CONFINEMENT_READINESS_SCHEMA_VERSION = 1 as const;
export const FILESYSTEM_CONFINEMENT_MINIMUM_LANDLOCK_ABI = 3 as const;
export const SOMIC_FS_CONFINEMENT_READINESS_PATH = "/etc/awesomic/fs-confinement-readiness-v1.json" as const;

export interface FilesystemConfinementReadiness {
  schema_version: typeof FILESYSTEM_CONFINEMENT_READINESS_SCHEMA_VERSION;
  helper_version: typeof SOMIC_FS_CONFINEMENT_VERSION;
  source_sha256: typeof SOMIC_FS_CONFINEMENT_SOURCE_SHA256;
  executable_sha256: string;
  landlock_abi_minimum: typeof FILESYSTEM_CONFINEMENT_MINIMUM_LANDLOCK_ABI;
  self_test_passed: true;
  denial_smoke_passed: true;
}

export const EXPECTED_FILESYSTEM_CONFINEMENT_READINESS = {
  schema_version: FILESYSTEM_CONFINEMENT_READINESS_SCHEMA_VERSION,
  helper_version: SOMIC_FS_CONFINEMENT_VERSION,
  source_sha256: SOMIC_FS_CONFINEMENT_SOURCE_SHA256,
  landlock_abi_minimum: FILESYSTEM_CONFINEMENT_MINIMUM_LANDLOCK_ABI,
  self_test_passed: true,
  denial_smoke_passed: true,
} as const;

const READINESS_FIELDS = [
  "schema_version",
  "helper_version",
  "source_sha256",
  "executable_sha256",
  "landlock_abi_minimum",
  "self_test_passed",
  "denial_smoke_passed",
] as const;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function topLevelJsonObjectKeys(source: string): string[] {
  const keys: string[] = [];
  let depth = 0;
  let expectKey = false;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (char === "{") {
      depth += 1;
      if (depth === 1) expectKey = true;
      continue;
    }
    if (char === "}") {
      depth -= 1;
      continue;
    }
    if (char === "[" && depth > 0) {
      depth += 1;
      continue;
    }
    if (char === "]" && depth > 1) {
      depth -= 1;
      continue;
    }
    if (char === "," && depth === 1) {
      expectKey = true;
      continue;
    }
    if (char !== '"') continue;
    const start = index;
    let escaped = false;
    for (index += 1; index < source.length; index += 1) {
      const stringChar = source[index];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (stringChar === "\\") {
        escaped = true;
        continue;
      }
      if (stringChar === '"') break;
    }
    if (expectKey && depth === 1) {
      keys.push(JSON.parse(source.slice(start, index + 1)) as string);
      expectKey = false;
    }
  }
  return keys;
}

export function parseFilesystemConfinementReadinessJson(source: string): FilesystemConfinementReadiness {
  const value = JSON.parse(source) as unknown;
  const keys = topLevelJsonObjectKeys(source);
  if (keys.length !== new Set(keys).size) {
    throw new Error("filesystem confinement readiness JSON contains duplicate fields");
  }
  return parseFilesystemConfinementReadiness(value);
}

export function parseFilesystemConfinementReadiness(value: unknown): FilesystemConfinementReadiness {
  if (!isRecord(value)) throw new Error("filesystem confinement readiness must be an object");
  const fields = Object.keys(value).sort();
  const expectedFields = [...READINESS_FIELDS].sort();
  if (fields.length !== expectedFields.length || fields.some((field, index) => field !== expectedFields[index])) {
    throw new Error("filesystem confinement readiness fields are invalid");
  }
  if (value.schema_version !== FILESYSTEM_CONFINEMENT_READINESS_SCHEMA_VERSION) {
    throw new Error("filesystem confinement readiness schema version is invalid");
  }
  if (value.helper_version !== SOMIC_FS_CONFINEMENT_VERSION) {
    throw new Error("filesystem confinement helper version is invalid");
  }
  if (value.source_sha256 !== SOMIC_FS_CONFINEMENT_SOURCE_SHA256) {
    throw new Error("filesystem confinement source digest is invalid");
  }
  if (typeof value.executable_sha256 !== "string" || !SHA256_PATTERN.test(value.executable_sha256)) {
    throw new Error("filesystem confinement executable digest is invalid");
  }
  if (value.landlock_abi_minimum !== FILESYSTEM_CONFINEMENT_MINIMUM_LANDLOCK_ABI) {
    throw new Error("filesystem confinement Landlock ABI attestation is invalid");
  }
  if (value.self_test_passed !== true || value.denial_smoke_passed !== true) {
    throw new Error("filesystem confinement runtime smoke attestation is invalid");
  }
  return value as unknown as FilesystemConfinementReadiness;
}

export function requireFilesystemConfinementReadiness(value: unknown): FilesystemConfinementReadiness {
  try {
    return parseFilesystemConfinementReadiness(value);
  } catch (cause) {
    throw new AgentFilesystemConfinementUnavailableError(
      `${AGENT_FILESYSTEM_CONFINEMENT_ERROR_CODE}: filesystem confinement readiness attestation is unavailable`,
      { cause },
    );
  }
}

interface FilesystemConfinementFileMetadata {
  uid: number;
  gid: number;
  mode: number;
  isFile(): boolean;
  isSymbolicLink(): boolean;
}

export function assertFilesystemConfinementFileMetadata(
  executableMetadata: FilesystemConfinementFileMetadata,
  attestationMetadata: FilesystemConfinementFileMetadata,
): void {
  if (
    !executableMetadata.isFile() ||
    executableMetadata.isSymbolicLink() ||
    executableMetadata.uid !== 0 ||
    executableMetadata.gid !== 0 ||
    (executableMetadata.mode & 0o111) === 0 ||
    (executableMetadata.mode & 0o6022) !== 0 ||
    !attestationMetadata.isFile() ||
    attestationMetadata.isSymbolicLink() ||
    attestationMetadata.uid !== 0 ||
    attestationMetadata.gid !== 0 ||
    (attestationMetadata.mode & 0o7777) !== 0o444
  ) {
    throw new Error("filesystem confinement root ownership or mode is invalid");
  }
}

export async function probeFilesystemConfinementReadiness(): Promise<FilesystemConfinementReadiness> {
  try {
    const [executableMetadata, attestationMetadata, executableBytes, attestationBytes] = await Promise.all([
      lstat(SOMIC_FS_CONFINEMENT_EXECUTABLE),
      lstat(SOMIC_FS_CONFINEMENT_READINESS_PATH),
      readFile(SOMIC_FS_CONFINEMENT_EXECUTABLE),
      readFile(SOMIC_FS_CONFINEMENT_READINESS_PATH),
    ]);
    assertFilesystemConfinementFileMetadata(executableMetadata, attestationMetadata);

    const attestation = parseFilesystemConfinementReadinessJson(attestationBytes.toString("utf8"));
    const executableSha256 = createHash("sha256").update(executableBytes).digest("hex");
    if (attestation.executable_sha256 !== executableSha256) {
      throw new Error("filesystem confinement executable digest does not match its attestation");
    }

    const version = Bun.spawn([SOMIC_FS_CONFINEMENT_EXECUTABLE, "--version"], {
      env: {},
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [versionExitCode, versionStdout, _versionStderr] = await Promise.all([
      version.exited,
      new Response(version.stdout).text(),
      new Response(version.stderr).text(),
    ]);
    if (versionExitCode !== 0 || versionStdout.trim() !== SOMIC_FS_CONFINEMENT_VERSION) {
      throw new Error("filesystem confinement helper version probe failed");
    }

    const selfTest = Bun.spawn([SOMIC_FS_CONFINEMENT_EXECUTABLE, "--self-test"], {
      env: {},
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [selfTestExitCode, selfTestStdout, _selfTestStderr] = await Promise.all([
      selfTest.exited,
      new Response(selfTest.stdout).text(),
      new Response(selfTest.stderr).text(),
    ]);
    if (selfTestExitCode !== 0 || selfTestStdout.trim() !== `${SOMIC_FS_CONFINEMENT_VERSION} landlock-abi-ok`) {
      throw new Error("filesystem confinement Landlock ABI self-test failed");
    }
    return attestation;
  } catch (cause) {
    if (cause instanceof AgentFilesystemConfinementUnavailableError) throw cause;
    throw new AgentFilesystemConfinementUnavailableError(
      `${AGENT_FILESYSTEM_CONFINEMENT_ERROR_CODE}: filesystem confinement runtime probe failed`,
      { cause },
    );
  }
}
