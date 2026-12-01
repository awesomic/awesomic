import { deleteNativePushToken, saveNativePushToken } from "../api/native-push-tokens";
import { instanceUiDefaults } from "./instance-ui-defaults";
import { NativePushMutationCoordinator } from "./native-push-rotation";
import { nativePlugin } from "./runtime-platform";

/** This instance's OneSignal app (`instance-ui-defaults.ts`); `null` skips `initialize`. */
export const ONE_SIGNAL_APP_ID = instanceUiDefaults.oneSignalAppId;
/** Wire-visible OneSignal bridge names from @onesignal/capacitor-plugin 1.1.7. */
export const ONE_SIGNAL_INITIALIZE_METHOD = "initialize";
export const ONE_SIGNAL_SET_CONSENT_REQUIRED_METHOD = "setConsentRequired";
export const ONE_SIGNAL_SET_CONSENT_GIVEN_METHOD = "setConsentGiven";
export const ONE_SIGNAL_GET_PERMISSION_METHOD = "getPermission";
export const ONE_SIGNAL_CAN_REQUEST_PERMISSION_METHOD = "canRequestPermission";
export const ONE_SIGNAL_REQUEST_PERMISSION_METHOD = "requestPermission";
export const ONE_SIGNAL_GET_SUBSCRIPTION_ID_METHOD = "getPushSubscriptionId";
export const ONE_SIGNAL_GET_SUBSCRIPTION_TOKEN_METHOD = "getPushSubscriptionToken";
export const ONE_SIGNAL_GET_SUBSCRIPTION_OPTED_IN_METHOD = "getPushSubscriptionOptedIn";
export const ONE_SIGNAL_OPT_IN_METHOD = "optInPushSubscription";
export const ONE_SIGNAL_OPT_OUT_METHOD = "optOutPushSubscription";
export const ONE_SIGNAL_PUSH_SUBSCRIPTION_CHANGED_EVENT = "pushSubscriptionChange";
export const ONE_SIGNAL_PERMISSION_CHANGED_EVENT = "permissionChange";
export const ONE_SIGNAL_NOTIFICATION_CLICK_EVENT = "notificationClick";
const NATIVE_PUSH_EXPLICIT_ENABLE_TOKEN_TIMEOUT_MS = 10_000;
export const NATIVE_PUSH_REGISTRATION_RETRY_MESSAGE =
  "This phone allowed notifications, but this device did not finish registering. Please try again.";
export const NATIVE_PUSH_REGISTRATION_ERROR_CODE = "native_push_registration_failed";
export type NativePushRegistrationFailureReason = "token_read_rejected" | "token_read_invalid" | "token_read_timed_out";

export class NativePushRegistrationError extends Error {
  readonly code = NATIVE_PUSH_REGISTRATION_ERROR_CODE;
  readonly reason: NativePushRegistrationFailureReason;

  constructor(reason: NativePushRegistrationFailureReason) {
    super(NATIVE_PUSH_REGISTRATION_RETRY_MESSAGE);
    this.name = "NativePushRegistrationError";
    this.reason = reason;
  }
}

export type NativeListenerHandle = { remove: () => Promise<void> | void };
export type PermissionResult = { receive: "granted" | "denied" | "prompt" };
export type TokenPayload = { token: string };
export type NativePushIdentity = { userId: string; accessGeneration: number };
export interface NativePushRetirementOptions {
  preserveClientOnServerFailure?: boolean;
}
type OneSignalPushState = {
  permission: unknown;
  optedIn: unknown;
  id: unknown;
  token: unknown;
};
type RawOneSignalPlugin = {
  initialize: (options: { appId: string }) => Promise<void>;
  setConsentRequired: (options: { required: boolean }) => Promise<void>;
  setConsentGiven: (options: { granted: boolean }) => Promise<void>;
  getPermission: () => Promise<{ permission: unknown }>;
  canRequestPermission: () => Promise<{ canRequest: unknown }>;
  requestPermission: (options: { fallbackToSettings: boolean }) => Promise<{ permission: unknown }>;
  getPushSubscriptionId: () => Promise<{ id: unknown }>;
  getPushSubscriptionToken: () => Promise<{ token: unknown }>;
  getPushSubscriptionOptedIn: () => Promise<{ optedIn: unknown }>;
  optInPushSubscription: () => Promise<void>;
  optOutPushSubscription: () => Promise<void>;
  addListener: (
    event: string,
    callback: (payload: unknown) => void,
  ) => Promise<NativeListenerHandle> | NativeListenerHandle;
};
export type Messaging = {
  checkPermissions: () => Promise<PermissionResult>;
  requestPermissions: () => Promise<PermissionResult>;
  getToken: () => Promise<TokenPayload>;
  deleteToken: () => Promise<unknown>;
  grantConsent: () => Promise<void>;
  optIn: () => Promise<void>;
  addListener: {
    (
      event: typeof ONE_SIGNAL_PUSH_SUBSCRIPTION_CHANGED_EVENT,
      callback: (payload: unknown) => void,
    ): Promise<NativeListenerHandle> | NativeListenerHandle;
    (
      event: typeof ONE_SIGNAL_NOTIFICATION_CLICK_EVENT,
      callback: (payload: unknown) => void,
    ): Promise<NativeListenerHandle> | NativeListenerHandle;
  };
};

const ONE_SIGNAL_SUBSCRIPTION_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function oneSignalSubscriptionIdFromState(value: OneSignalPushState): string | null {
  if (value.permission !== true || value.optedIn !== true) return null;
  if (typeof value.id !== "string" || !ONE_SIGNAL_SUBSCRIPTION_UUID.test(value.id)) return null;
  if (typeof value.token !== "string" || !value.token.trim() || new TextEncoder().encode(value.token).byteLength > 4096)
    return null;
  return value.id.toLowerCase();
}

export function parseNativePermission(value: unknown): PermissionResult | null {
  return (Boolean(value) && typeof value === "object" && (value as { receive?: unknown }).receive === "granted") ||
    (Boolean(value) && typeof value === "object" && (value as { receive?: unknown }).receive === "denied") ||
    (Boolean(value) && typeof value === "object" && (value as { receive?: unknown }).receive === "prompt")
    ? (value as PermissionResult)
    : null;
}

let oneSignalAdapters = new WeakMap<RawOneSignalPlugin, Messaging>();

function createOneSignalAdapter(plugin: RawOneSignalPlugin): Messaging {
  const initialized = Promise.resolve()
    .then(() => plugin.setConsentRequired({ required: true }))
    .then(() => (ONE_SIGNAL_APP_ID ? plugin.initialize({ appId: ONE_SIGNAL_APP_ID }) : undefined));
  const readReadySubscriptionId = async (): Promise<string | null> => {
    await initialized;
    const [permission, optedIn, id, token] = await Promise.all([
      plugin.getPermission(),
      plugin.getPushSubscriptionOptedIn(),
      plugin.getPushSubscriptionId(),
      plugin.getPushSubscriptionToken(),
    ]);
    return oneSignalSubscriptionIdFromState({
      permission: permission?.permission,
      optedIn: optedIn?.optedIn,
      id: id?.id,
      token: token?.token,
    });
  };
  const observeSubscriptionReadiness = async (callback: (payload: unknown) => void): Promise<NativeListenerHandle> => {
    await initialized;
    let active = true;
    const refresh = () => {
      void readReadySubscriptionId()
        .then((token) => {
          if (active) callback({ token: token ?? "" });
        })
        .catch(() => {
          if (active) callback({ token: "" });
        });
    };
    const removeHandle = async (handle: NativeListenerHandle) => {
      try {
        await handle.remove();
      } catch {
        // Native listener cleanup is best effort.
      }
    };
    const handles: NativeListenerHandle[] = [];
    try {
      handles.push(await Promise.resolve(plugin.addListener(ONE_SIGNAL_PUSH_SUBSCRIPTION_CHANGED_EVENT, refresh)));
      handles.push(await Promise.resolve(plugin.addListener(ONE_SIGNAL_PERMISSION_CHANGED_EVENT, refresh)));
    } catch (error) {
      active = false;
      await Promise.all(handles.map(removeHandle));
      throw error;
    }
    return {
      async remove() {
        active = false;
        await Promise.all(handles.map(removeHandle));
      },
    };
  };
  return {
    async checkPermissions() {
      await initialized;
      const permission = await plugin.getPermission();
      if (permission?.permission === true) return { receive: "granted" };
      const canRequest = await plugin.canRequestPermission();
      return { receive: canRequest?.canRequest === true ? "prompt" : "denied" };
    },
    async requestPermissions() {
      await initialized;
      const result = await plugin.requestPermission({ fallbackToSettings: false });
      return { receive: result?.permission === true ? "granted" : "denied" };
    },
    async getToken() {
      return { token: (await readReadySubscriptionId()) ?? "" };
    },
    async deleteToken() {
      await initialized;
      await plugin.optOutPushSubscription();
    },
    async grantConsent() {
      await initialized;
      await plugin.setConsentGiven({ granted: true });
    },
    async optIn() {
      await initialized;
      await plugin.optInPushSubscription();
    },
    addListener(event, callback) {
      if (event === ONE_SIGNAL_PUSH_SUBSCRIPTION_CHANGED_EVENT) return observeSubscriptionReadiness(callback);
      return initialized.then(() => plugin.addListener(ONE_SIGNAL_NOTIFICATION_CLICK_EVENT, callback));
    },
  };
}

export function nativeMessaging(): Messaging | null {
  const plugin = nativePlugin("OneSignalCapacitor", [
    ONE_SIGNAL_INITIALIZE_METHOD,
    ONE_SIGNAL_SET_CONSENT_REQUIRED_METHOD,
    ONE_SIGNAL_SET_CONSENT_GIVEN_METHOD,
    ONE_SIGNAL_GET_PERMISSION_METHOD,
    ONE_SIGNAL_CAN_REQUEST_PERMISSION_METHOD,
    ONE_SIGNAL_REQUEST_PERMISSION_METHOD,
    ONE_SIGNAL_GET_SUBSCRIPTION_ID_METHOD,
    ONE_SIGNAL_GET_SUBSCRIPTION_TOKEN_METHOD,
    ONE_SIGNAL_GET_SUBSCRIPTION_OPTED_IN_METHOD,
    ONE_SIGNAL_OPT_IN_METHOD,
    ONE_SIGNAL_OPT_OUT_METHOD,
    "addListener",
  ]) as RawOneSignalPlugin | null;
  if (!plugin) return null;
  const existing = oneSignalAdapters.get(plugin);
  if (existing) return existing;
  const adapter = createOneSignalAdapter(plugin);
  oneSignalAdapters.set(plugin, adapter);
  return adapter;
}
export function permitted(result: unknown): result is PermissionResult {
  return parseNativePermission(result)?.receive === "granted";
}

export type NativePushAvailability = "unsupported" | "denied" | "available" | "subscribed" | "unavailable";

/** Read-only native availability check. It never requests permission or a token before Studio opt-in. */
export function getNativePushAvailability(plugin?: Messaging | null): Promise<NativePushAvailability>;
export function getNativePushAvailability(optedIn: boolean, plugin?: Messaging | null): Promise<NativePushAvailability>;
export async function getNativePushAvailability(
  optedInOrPlugin: boolean | Messaging | null = false,
  plugin = nativeMessaging(),
): Promise<NativePushAvailability> {
  const optedIn = typeof optedInOrPlugin === "boolean" ? optedInOrPlugin : false;
  const resolvedPlugin = typeof optedInOrPlugin === "boolean" ? plugin : optedInOrPlugin;
  if (!resolvedPlugin) return "unsupported";
  try {
    const permission = await resolvedPlugin.checkPermissions();
    if (parseNativePermission(permission)?.receive === "denied") return "denied";
    if (!parseNativePermission(permission)) return "unavailable";
    if (!permitted(permission) || !optedIn) return "available";
    await resolvedPlugin.grantConsent();
    return tokenFromPayload(await resolvedPlugin.getToken()) ? "subscribed" : "available";
  } catch {
    return "unavailable";
  }
}
export function tokenFromPayload(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  const token = (value as { token?: unknown }).token;
  if (typeof token !== "string" || !token.trim() || new TextEncoder().encode(token).byteLength > 4096) return null;
  return token;
}

/** Extracts a task route without trusting the native plugin's untyped event payload. */
export function notificationActionRoute(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  const event = value as { notification?: unknown };
  const notification = event.notification;
  const route =
    notification && typeof notification === "object"
      ? (notification as { additionalData?: { route?: unknown } }).additionalData?.route
      : undefined;
  return typeof route === "string" ? route : null;
}

/**
 * The origin of the server that sent the notification (`additionalData.origin`),
 * so a Super notification tapped while the app shows Studio can open on Super.
 * Exact `scheme://host[:port]` only; anything else is ignored.
 */
export function notificationActionOrigin(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  const notification = (value as { notification?: unknown }).notification;
  const origin =
    notification && typeof notification === "object"
      ? (notification as { additionalData?: { origin?: unknown } }).additionalData?.origin
      : undefined;
  if (typeof origin !== "string") return null;
  try {
    return new URL(origin).origin === origin ? origin : null;
  } catch {
    return null;
  }
}

type NativePushRegistryEntry =
  | { state: "active"; coordinator: NativePushMutationCoordinator }
  | {
      state: "retired";
      coordinator: NativePushMutationCoordinator;
      retirement: Promise<void> | null;
      serverRetired: boolean;
    };

const nativePushCoordinators = new Map<string, NativePushRegistryEntry>();
const nativePushEnableAttempts = new Map<string, Set<Promise<unknown>>>();
const closingNativePushIdentities = new Set<string>();

function nativePushIdentityKey(identity: NativePushIdentity): string {
  return `${identity.userId}:${identity.accessGeneration}`;
}

/** Registers the whole native enable path before its first bridge await. */
export function runNativePushEnableAttempt<T>(identity: NativePushIdentity, operation: () => Promise<T>): Promise<T> {
  const key = nativePushIdentityKey(identity);
  if (closingNativePushIdentities.has(key)) return Promise.reject(new Error("Native push identity is closing."));
  const attempts = nativePushEnableAttempts.get(key) ?? new Set<Promise<unknown>>();
  nativePushEnableAttempts.set(key, attempts);
  let attempt: Promise<T>;
  attempt = Promise.resolve()
    .then(operation)
    .finally(() => {
      attempts.delete(attempt);
      if (attempts.size === 0 && nativePushEnableAttempts.get(key) === attempts) nativePushEnableAttempts.delete(key);
    });
  attempts.add(attempt);
  return attempt;
}

function activeCoordinatorFor(identity: NativePushIdentity): NativePushMutationCoordinator | null {
  const key = nativePushIdentityKey(identity);
  if (closingNativePushIdentities.has(key)) return null;
  const existing = nativePushCoordinators.get(key);
  if (existing) {
    if (existing.state === "retired") return null;
    return existing.coordinator;
  }
  const coordinator = new NativePushMutationCoordinator(
    async (token, hidePreview) => saveNativePushToken(token, hidePreview),
    deleteNativePushToken,
  );
  nativePushCoordinators.set(key, { state: "active", coordinator });
  return coordinator;
}

/** Only a user-initiated enable may reopen a successfully retired identity. */
export async function enableNativePushIdentity(identity: NativePushIdentity): Promise<void> {
  const key = nativePushIdentityKey(identity);
  if (closingNativePushIdentities.has(key)) throw new Error("Native push identity is closing.");
  const existing = nativePushCoordinators.get(key);
  if (!existing || existing.state === "active") return;
  if (existing.retirement) await existing.retirement;
  if (!existing.serverRetired) throw new Error("Native push retirement is incomplete. Please try again.");
  // A concurrent enable may have reopened this identity while this call awaited
  // retirement. Keep that coordinator rather than replacing it.
  if (nativePushCoordinators.get(key) !== existing) return;
  nativePushCoordinators.set(key, {
    state: "active",
    coordinator: new NativePushMutationCoordinator(
      async (token, hidePreview) => saveNativePushToken(token, hidePreview),
      deleteNativePushToken,
    ),
  });
}

async function readNativeToken(plugin: Messaging): Promise<string | null> {
  return tokenFromPayload(await plugin.getToken());
}

/**
 * A first native opt-in can finish before OneSignal's immediate subscription read is ready.
 * Install the one-shot bridge listener first, then let the first valid source win.
 * Plugin promises remain observed after cancellation, and a listener handle that
 * resolves after cleanup is removed as soon as it becomes available.
 */
function readNativeTokenForExplicitEnable(
  plugin: Messaging,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<string | null> {
  if (signal.aborted) return Promise.resolve(null);

  let settled = false;
  let listenerHandle: NativeListenerHandle | null = null;
  let cleanupRequested = false;
  let listenerRemoved = false;
  let firstReadFailure: NativePushRegistrationFailureReason | null = null;
  let resolveToken: (token: string | null) => void = () => {};
  let rejectToken: (error: NativePushRegistrationError) => void = () => {};
  const tokenReady = new Promise<string | null>((resolve, reject) => {
    resolveToken = resolve;
    rejectToken = reject;
  });
  const settle = (token: string | null) => {
    if (settled) return;
    settled = true;
    resolveToken(token);
  };
  const acceptPayload = (payload: unknown) => {
    const token = tokenFromPayload(payload);
    if (token) settle(token);
  };
  const removeListener = (handle: NativeListenerHandle) => {
    if (listenerRemoved) return;
    listenerRemoved = true;
    try {
      void Promise.resolve(handle.remove()).catch(() => {});
    } catch {
      // Native cleanup is best effort, but a synchronous bridge failure is contained.
    }
  };
  const requestCleanup = () => {
    cleanupRequested = true;
    if (listenerHandle) removeListener(listenerHandle);
  };

  let listenerResult: Promise<NativeListenerHandle> | NativeListenerHandle | null = null;
  try {
    listenerResult = plugin.addListener(ONE_SIGNAL_PUSH_SUBSCRIPTION_CHANGED_EVENT, acceptPayload);
  } catch {
    // The immediate token read can still succeed without the event path.
  }
  if (listenerResult) {
    void Promise.resolve(listenerResult)
      .then((handle) => {
        if (!handle || typeof handle.remove !== "function") return;
        listenerHandle = handle;
        if (cleanupRequested) removeListener(handle);
      })
      .catch(() => {});
  }

  const onAbort = () => settle(null);
  signal.addEventListener("abort", onAbort, { once: true });
  const timeout = setTimeout(
    () => {
      if (settled) return;
      settled = true;
      rejectToken(new NativePushRegistrationError(firstReadFailure ?? "token_read_timed_out"));
    },
    Math.max(0, timeoutMs),
  );
  void Promise.resolve()
    .then(() => plugin.getToken())
    .then((payload) => {
      const token = tokenFromPayload(payload);
      if (token) settle(token);
      else firstReadFailure ??= "token_read_invalid";
    })
    .catch(() => {
      firstReadFailure ??= "token_read_rejected";
    });

  return tokenReady.finally(() => {
    clearTimeout(timeout);
    signal.removeEventListener("abort", onAbort);
    requestCleanup();
  });
}

/** Every server token bind in this JavaScript context enters this identity queue. */
export function reconcileNativePushToken(
  identity: NativePushIdentity,
  plugin: Messaging,
  hidePreview: boolean,
  isCurrent: () => boolean,
): Promise<boolean> {
  const coordinator = activeCoordinatorFor(identity);
  return coordinator
    ? coordinator.reconcile(() => readNativeToken(plugin), hidePreview, isCurrent)
    : Promise.reject(new Error("Native push identity is retired."));
}

/** Explicit opt-in only: waits once for OneSignal subscription readiness before binding it. */
export function reconcileNativePushTokenForExplicitEnable(
  identity: NativePushIdentity,
  plugin: Messaging,
  hidePreview: boolean,
  isCurrent: () => boolean,
  signal: AbortSignal,
  timeoutMs = NATIVE_PUSH_EXPLICIT_ENABLE_TOKEN_TIMEOUT_MS,
): Promise<boolean> {
  const coordinator = activeCoordinatorFor(identity);
  const canBind = () => !signal.aborted && isCurrent();
  if (!coordinator) return Promise.reject(new Error("Native push identity is retired."));
  if (!canBind()) return Promise.resolve(false);
  // Start readiness immediately so the listener exists before either the
  // coordinator's microtask or OneSignal's immediate subscription read can run.
  const tokenReady = readNativeTokenForExplicitEnable(plugin, signal, timeoutMs);
  return coordinator.reconcile(() => tokenReady, hidePreview, canBind);
}

/** The token-received listener has already parsed this untrusted bridge payload. */
export function reconcileNativePushTokenValue(
  identity: NativePushIdentity,
  token: string,
  hidePreview: boolean,
  isCurrent: () => boolean,
): Promise<boolean> {
  const safeToken = tokenFromPayload({ token });
  const coordinator = activeCoordinatorFor(identity);
  return coordinator
    ? coordinator.reconcile(async () => safeToken, hidePreview, isCurrent)
    : Promise.reject(new Error("Native push identity is retired."));
}

/**
 * Attempts server retirement before the caller changes credentials or clears
 * local state. Plugin deletion stays best effort and runs after that attempt by
 * default; account-deletion recovery may explicitly preserve it on failure.
 */
export function retireNativePushIdentity(
  identity: NativePushIdentity,
  plugin: Messaging,
  options: NativePushRetirementOptions = {},
): Promise<void> {
  const key = nativePushIdentityKey(identity);
  const existing = nativePushCoordinators.get(key);
  if (existing?.state === "retired") {
    if (existing.retirement) return existing.retirement;
    return existing.serverRetired ? Promise.resolve() : startNativePushRetirement(existing, plugin, options);
  }
  const coordinator = existing?.coordinator ?? activeCoordinatorFor(identity);
  if (!coordinator) return Promise.resolve();
  // This tombstone is installed before the close drain and remains after native
  // plugin deletion, so rotation/lifecycle work cannot recreate an old identity.
  const retired = { state: "retired" as const, coordinator, retirement: null, serverRetired: false };
  nativePushCoordinators.set(key, retired);
  return startNativePushRetirement(retired, plugin, options);
}

function startNativePushRetirement(
  retired: Extract<NativePushRegistryEntry, { state: "retired" }>,
  plugin: Messaging,
  options: NativePushRetirementOptions,
): Promise<void> {
  const invalidatePlugin = () =>
    Promise.resolve()
      .then(() => plugin.deleteToken())
      .catch(() => {});
  const serverRetirement = retired.coordinator.close(() => readNativeToken(plugin));
  const clientRetirement = options.preserveClientOnServerFailure
    ? serverRetirement.then(() => invalidatePlugin())
    : serverRetirement.then(
        () => invalidatePlugin(),
        async (error: unknown) => {
          await invalidatePlugin();
          throw error;
        },
      );
  const retirement = clientRetirement.then(
    () => {
      retired.serverRetired = true;
      retired.retirement = null;
    },
    (error: unknown) => {
      retired.retirement = null;
      throw error;
    },
  );
  retired.retirement = retirement;
  return retirement;
}

export function resetNativePushCoordinatorsForTest(): void {
  nativePushCoordinators.clear();
  nativePushEnableAttempts.clear();
  closingNativePushIdentities.clear();
  oneSignalAdapters = new WeakMap<RawOneSignalPlugin, Messaging>();
}
/** Server removal is authoritative; native deletion is best effort once it succeeds. */
export async function disableNativePush(
  identity: NativePushIdentity,
  plugin: Messaging,
  isCurrent: () => boolean = () => true,
): Promise<{ tokenDeleted: boolean }> {
  if (!isCurrent()) throw new Error("Your session changed. Please try again.");
  await retireNativePushIdentity(identity, plugin);
  return { tokenDeleted: true };
}

/** Native cleanup is best effort, but the logout request must wait for it. */
export async function cleanupNativePushBeforeLogout(
  cleanup: () => Promise<unknown>,
  logout: () => Promise<void>,
): Promise<void> {
  await cleanup().catch(() => {});
  await logout();
}

export async function cleanupNativePush(identity: NativePushIdentity, optedIn: boolean): Promise<void> {
  const key = nativePushIdentityKey(identity);
  // Auth teardown owns this generation from this synchronous point onward.
  // The tombstone remains until the generation is discarded, so no late UI
  // action can start or reopen native mutation while credentials are closing.
  closingNativePushIdentities.add(key);
  let attempts = nativePushEnableAttempts.get(key);
  const hadEnableAttempt = Boolean(attempts?.size);
  let existing = nativePushCoordinators.get(key);
  const hasUnretiredCoordinator = Boolean(
    existing && (existing.state === "active" || existing.retirement !== null || existing.serverRetired === false),
  );
  // A first opt-in can still be binding before its persisted preference flips.
  // Join that existing coordinator, but never initialize/read native push for an
  // identity that has neither consent nor any attempted native mutation.
  if (!optedIn && !hasUnretiredCoordinator && !hadEnableAttempt) return;
  while (attempts?.size) {
    await Promise.allSettled([...attempts]);
    attempts = nativePushEnableAttempts.get(key);
  }
  existing = nativePushCoordinators.get(key);
  if (optedIn && !existing) {
    // Persisted opt-in still requires a final token read/DELETE. Install this
    // cleanup-owned coordinator directly; external starts remain tombstoned.
    existing = {
      state: "active",
      coordinator: new NativePushMutationCoordinator(
        async (token, hidePreview) => saveNativePushToken(token, hidePreview),
        deleteNativePushToken,
      ),
    };
    nativePushCoordinators.set(key, existing);
  }
  const hasCoordinatorAfterAttempt = Boolean(
    existing && (existing.state === "active" || existing.retirement !== null || existing.serverRetired === false),
  );
  const plugin = nativeMessaging();
  if (!plugin) return;
  if (optedIn) await plugin.grantConsent();
  if (optedIn || hasCoordinatorAfterAttempt) {
    await retireNativePushIdentity(identity, plugin);
    return;
  }
  // The attempt may have granted consent or opted in before it was cancelled,
  // even if it never reached the coordinator/server-bind stage.
  await Promise.resolve()
    .then(() => plugin.deleteToken())
    .catch(() => {});
}
