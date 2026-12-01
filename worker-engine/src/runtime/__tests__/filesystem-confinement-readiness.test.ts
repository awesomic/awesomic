import { describe, expect, test } from "bun:test";
import {
  assertFilesystemConfinementFileMetadata,
  EXPECTED_FILESYSTEM_CONFINEMENT_READINESS,
  type FilesystemConfinementReadiness,
  parseFilesystemConfinementReadiness,
  parseFilesystemConfinementReadinessJson,
  requireFilesystemConfinementReadiness,
} from "../filesystem-confinement-readiness.ts";

const validReadiness = {
  ...EXPECTED_FILESYSTEM_CONFINEMENT_READINESS,
  executable_sha256: "a".repeat(64),
} satisfies FilesystemConfinementReadiness;

describe("filesystem confinement readiness", () => {
  test("parses the exact attestation and preserves the executable digest", () => {
    expect(parseFilesystemConfinementReadiness(validReadiness)).toEqual(validReadiness);
    expect(EXPECTED_FILESYSTEM_CONFINEMENT_READINESS).toMatchObject({
      schema_version: 1,
      helper_version: validReadiness.helper_version,
      source_sha256: validReadiness.source_sha256,
      landlock_abi_minimum: 3,
      self_test_passed: true,
      denial_smoke_passed: true,
    });
  });

  test("fails closed on missing, old, malformed, or tampered attestations", () => {
    for (const value of [
      null,
      {},
      { ...validReadiness, schema_version: 0 },
      { ...validReadiness, helper_version: "somic-fs-confinement-v0" },
      { ...validReadiness, source_sha256: "b".repeat(64) },
      { ...validReadiness, executable_sha256: "not-a-digest" },
      { ...validReadiness, landlock_abi_minimum: 2 },
      { ...validReadiness, self_test_passed: false },
      { ...validReadiness, denial_smoke_passed: false },
      { ...validReadiness, unexpected: true },
    ]) {
      expect(() => requireFilesystemConfinementReadiness(value)).toThrow("AGENT_FILESYSTEM_CONFINEMENT_UNAVAILABLE");
    }
  });

  test("rejects malformed, extra, and duplicate JSON fields before exact parsing", () => {
    const validJson = JSON.stringify(validReadiness);
    expect(parseFilesystemConfinementReadinessJson(validJson)).toEqual(validReadiness);
    for (const value of [
      "{",
      validJson.replace(/}$/, ',"unexpected":true}'),
      validJson.replace(/"schema_version":1/, '"schema_version":1,"schema_version":1'),
      validJson.replace(/"schema_version":1/, '"schema_version":1,"\\u0073chema_version":1'),
    ]) {
      expect(() => parseFilesystemConfinementReadinessJson(value)).toThrow();
    }
  });

  test("rejects setuid, setgid, writable, and symlinked helper metadata", () => {
    const helper = (mode: number, symbolicLink = false) => ({
      uid: 0,
      gid: 0,
      mode,
      isFile: () => true,
      isSymbolicLink: () => symbolicLink,
    });
    const attestation = helper(0o100444);
    expect(() => assertFilesystemConfinementFileMetadata(helper(0o100755), attestation)).not.toThrow();
    for (const candidate of [
      helper(0o104755),
      helper(0o102755),
      helper(0o100775),
      helper(0o100757),
      helper(0o120755, true),
    ]) {
      expect(() => assertFilesystemConfinementFileMetadata(candidate, attestation)).toThrow(
        "root ownership or mode is invalid",
      );
    }
  });
});
