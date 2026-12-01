import { afterEach, describe, expect, mock, test } from "bun:test";
import * as Sentry from "@sentry/react";
import { clearQrFragment, peekQrFragment, scrubQrFragment, stashQrFragmentFromLocation } from "../qr-login-fragment";
import { scrubQrFragmentsDeep } from "../sentry";

const CODE = "b".repeat(43);

afterEach(clearQrFragment);

function history() {
  return { state: { idx: 0 }, replaceState: mock((_data: unknown, _unused: string, _url?: string) => {}) };
}

describe("QR fragment stash", () => {
  test("moves the code into memory and strips it from the address", () => {
    const h = history();
    stashQrFragmentFromLocation({ pathname: "/qr", hash: `#o.${CODE}` }, h);
    expect(peekQrFragment()).toEqual({ kind: "offer", code: CODE });
    expect(h.replaceState).toHaveBeenCalledWith({ idx: 0 }, "", "/qr");
    clearQrFragment();
    expect(peekQrFragment()).toBeNull();
  });

  test("strips a malformed code too, but keeps nothing", () => {
    const h = history();
    stashQrFragmentFromLocation({ pathname: "/qr", hash: "#r.short" }, h);
    expect(peekQrFragment()).toBeNull();
    expect(h.replaceState).toHaveBeenCalledTimes(1);
  });

  test("leaves every other address alone", () => {
    const h = history();
    stashQrFragmentFromLocation({ pathname: "/login", hash: `#o.${CODE}` }, h);
    stashQrFragmentFromLocation({ pathname: "/qr", hash: "#section" }, h);
    expect(h.replaceState).not.toHaveBeenCalled();
    expect(peekQrFragment()).toBeNull();
  });
});

describe("observability scrubbing", () => {
  test("masks a /qr fragment in any string", () => {
    expect(scrubQrFragment(`https://studio.example.test/qr#o.${CODE} rest`)).toBe(
      `https://studio.example.test/qr#[redacted] rest`,
    );
    expect(scrubQrFragment(`https://studio.example.test/tasks#x`)).toBe(`https://studio.example.test/tasks#x`);
  });

  test("walks a Sentry event and its breadcrumbs", () => {
    const event = {
      request: { url: `https://super.example.test/qr#r.${CODE}` },
      breadcrumbs: [{ category: "navigation", data: { from: `/qr#o.${CODE}`, to: "/qr" } }],
    };
    const scrubbed = scrubQrFragmentsDeep(event);
    expect(JSON.stringify(scrubbed)).not.toContain(CODE);
    expect(scrubbed.breadcrumbs[0]?.data.to).toBe("/qr");
  });

  test("leaves getter-only and frozen values alone when they hold no code", () => {
    // Sentry's own transport buffer is `{ get $() }` and a transaction event reaches it through
    // sdkProcessingMetadata.capturedSpanScope._client._promiseBuffer; writing to it threw in production.
    const promiseBuffer = {
      get $() {
        return [];
      },
    };
    const event = {
      request: { url: `https://studio.example.com/qr#o.${CODE}` },
      sdkProcessingMetadata: { capturedSpanScope: { _client: { _promiseBuffer: promiseBuffer } } },
      tags: Object.freeze({ route: "/tasks" }),
    };
    const scrubbed = scrubQrFragmentsDeep(event);
    expect(scrubbed?.request.url).toBe("https://studio.example.com/qr#[redacted]");
    expect(scrubbed?.tags.route).toBe("/tasks");
  });

  test("drops the whole value when a code sits where it cannot be masked", () => {
    const frozen = { request: Object.freeze({ url: `https://studio.example.com/qr#o.${CODE}` }) };
    expect(scrubQrFragmentsDeep(frozen)).toBeNull();

    const getterOnly = {
      data: {
        get url() {
          return `/qr#r.${CODE}`;
        },
      },
    };
    expect(scrubQrFragmentsDeep(getterOnly)).toBeNull();
    expect(scrubQrFragmentsDeep({ list: Object.freeze([`/qr#o.${CODE}`]) })).toBeNull();

    const freshCopy = {
      get data() {
        return { url: `/qr#o.${CODE}` };
      },
    };
    expect(scrubQrFragmentsDeep(freshCopy)).toBeNull();

    const ignoredWrite = {
      data: {
        get url() {
          return `/qr#o.${CODE}`;
        },
        set url(_next: string) {},
      },
    };
    expect(scrubQrFragmentsDeep(ignoredWrite)).toBeNull();

    const throwingRead = {
      get data() {
        throw new Error("unreadable");
      },
    };
    expect(scrubQrFragmentsDeep(throwingRead)).toBeNull();
  });
});

describe("Sentry delivery through the scrubber", () => {
  async function deliveredItems(run: () => void) {
    const sent: string[] = [];
    const client = new Sentry.BrowserClient({
      dsn: "https://public@o1.ingest.sentry.io/1",
      integrations: [],
      stackParser: Sentry.defaultStackParser,
      tracesSampleRate: 1,
      transport: (options) =>
        Sentry.createTransport(options, async (request) => {
          sent.push(typeof request.body === "string" ? request.body : new TextDecoder().decode(request.body));
          return { statusCode: 200 };
        }),
      beforeSend: (event) => scrubQrFragmentsDeep(event),
      beforeSendTransaction: (event) => scrubQrFragmentsDeep(event),
      beforeBreadcrumb: (breadcrumb) => scrubQrFragmentsDeep(breadcrumb),
    });
    client.init();
    await Sentry.withScope(async (scope) => {
      scope.setClient(client);
      run();
      await client.flush(2000);
    });
    return sent.join("\n");
  }

  test("a real transaction, error and breadcrumb arrive with the code masked", async () => {
    const payload = await deliveredItems(() => {
      Sentry.addBreadcrumb({ category: "navigation", data: { from: `/qr#o.${CODE}`, to: "/qr" } });
      // A fresh root trace: another suite's `initSentry` may leave its unsampled page-load span active.
      Sentry.startNewTrace(() =>
        Sentry.startSpan({ name: "pageload", forceTransaction: true, parentSpan: null }, () => {
          Sentry.setTag("landing", `https://studio.example.com/qr#o.${CODE}`);
        }),
      );
      Sentry.captureException(new Error(`failed at https://studio.example.com/qr#r.${CODE}`));
    });
    expect(payload).toContain('"type":"transaction"');
    expect(payload).toContain('"type":"event"');
    expect(payload).toContain("/qr#[redacted]");
    expect(payload).not.toContain(CODE);
    // On main the transaction was replaced by the SDK's own report of the scrubber's TypeError.
    expect(payload).not.toContain('"type":"internal"');
  });
});
