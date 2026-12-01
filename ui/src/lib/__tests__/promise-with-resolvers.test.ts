import { describe, expect, test } from "bun:test";
import { installPromiseWithResolvers } from "../promise-with-resolvers";

/**
 * A constructor that behaves like `Promise` but is missing `withResolvers`,
 * standing in for Safari 17.1. Installing onto the real global would leak the
 * polyfill into every other suite in the process.
 */
function safariSeventeenOne(): PromiseConstructor {
  class OldPromise<T> extends Promise<T> {}
  // Subclasses inherit the static, so the gap has to be made explicitly.
  Reflect.deleteProperty(OldPromise, "withResolvers");
  Object.defineProperty(OldPromise, "withResolvers", { value: undefined, configurable: true });
  return OldPromise as unknown as PromiseConstructor;
}

function withResolversOf<T>(target: PromiseConstructor) {
  return (
    target as unknown as {
      withResolvers: <U>() => { promise: Promise<U>; resolve: (value: U) => void; reject: (reason?: unknown) => void };
    }
  ).withResolvers<T>();
}

describe("installPromiseWithResolvers", () => {
  test("a resolved deferred settles with its value", async () => {
    const target = safariSeventeenOne();
    installPromiseWithResolvers(target);

    const { promise, resolve } = withResolversOf<string>(target);
    resolve("opened");

    expect(await promise).toBe("opened");
  });

  test("a rejected deferred rejects with its reason", async () => {
    const target = safariSeventeenOne();
    installPromiseWithResolvers(target);

    const { promise, reject } = withResolversOf<never>(target);
    reject(new Error("indexedDB blocked"));

    await expect(promise).rejects.toThrow("indexedDB blocked");
  });

  test("the promise belongs to the constructor it was taken from", () => {
    const target = safariSeventeenOne();
    installPromiseWithResolvers(target);

    const { promise } = withResolversOf<void>(target);

    // `new this(...)`, not `new Promise(...)`: a subclass must get its own type.
    expect(promise).toBeInstanceOf(target);
  });

  test("a native implementation is left alone", () => {
    const native = () => ({ promise: Promise.resolve(), resolve: () => {}, reject: () => {} });
    const target = { withResolvers: native } as unknown as PromiseConstructor;

    installPromiseWithResolvers(target);

    expect((target as unknown as { withResolvers: unknown }).withResolvers).toBe(native);
  });

  test("the installed property is non-enumerable, like the native one", () => {
    const target = safariSeventeenOne();
    installPromiseWithResolvers(target);

    const descriptor = Object.getOwnPropertyDescriptor(target, "withResolvers");
    // Assert the INSTALLED function, not merely the stand-in's own descriptor:
    // the gap the helper leaves behind is also non-enumerable, so checking
    // `enumerable` alone passes even when nothing was installed.
    expect(typeof descriptor?.value).toBe("function");
    expect(descriptor?.enumerable).toBe(false);
    expect(descriptor?.writable).toBe(true);
    expect(descriptor?.configurable).toBe(true);
    expect(Object.keys(target)).not.toContain("withResolvers");
  });
});
