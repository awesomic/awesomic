import { describe, expect, test } from "bun:test";
import { removeComposioAccount } from "./app-connection-revoke.ts";
import { type ComposioClient, ComposioError } from "./composio-client.ts";

type Step = "revoke" | "delete";

/** A client whose revoke and delete answer the given HTTP status (200 when unset), recording each call. */
function clientAnswering(answers: Partial<Record<Step, number>>) {
  const calls: Step[] = [];
  const answer = (step: Step) => async () => {
    calls.push(step);
    const status = answers[step];
    if (status) throw new ComposioError(`${step} failed`, status, `http_${status}`, null, "untrusted detail");
  };
  const client = {
    revokeConnectedAccount: answer("revoke"),
    deleteConnectedAccount: answer("delete"),
  } as unknown as ComposioClient;
  return { client, calls };
}

describe("removeComposioAccount", () => {
  test("an account Composio no longer knows (404) counts as gone at either step", async () => {
    for (const step of ["revoke", "delete"] as const) {
      const { client, calls } = clientAnswering({ [step]: 404 });
      await removeComposioAccount(client, "ca_1");
      expect(calls).toEqual(["revoke", "delete"]);
    }
  });

  test("a toolkit with no upstream revoke (400 on revoke) is still deleted", async () => {
    const { client, calls } = clientAnswering({ revoke: 400 });
    await removeComposioAccount(client, "ca_1");
    expect(calls).toEqual(["revoke", "delete"]);
  });

  // The route tests cover a revoke 409 (still deleted) and a 5xx at either step (kept).
  test("any other refusal throws, and a delete 409 is never taken for done", async () => {
    const cases: Array<[Partial<Record<Step, number>>, Step[]]> = [
      [{ revoke: 403 }, ["revoke"]],
      [{ delete: 409 }, ["revoke", "delete"]],
      [{ delete: 400 }, ["revoke", "delete"]],
    ];
    for (const [answers, expectedCalls] of cases) {
      const { client, calls } = clientAnswering(answers);
      const error = await removeComposioAccount(client, "ca_1").catch((err) => err);
      expect(error).toBeInstanceOf(ComposioError);
      expect(calls).toEqual(expectedCalls);
    }
  });
});
