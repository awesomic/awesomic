/**
 * Per-instance UI values for a self-hosted Awesomic (open-source edition): the UI's side of
 * `worker-engine/src/shared/instance-defaults.ts`. Plain values only; keys match the private file.
 */
export interface InstanceUiDefaults {
  /** The default release host a QR sign-in code may point at besides the page's own origin; `null` = none. */
  readonly studioOrigin: string | null;
  /** The internal release host a QR sign-in code may point at; `null` = none. */
  readonly internalOrigin: string | null;
  /** The local dev stack's host: the one host a QR sign-in code may name over plain http (`http://<host>:<port>`). */
  readonly localDevHost: string;
  /** Staff email domains the UI never shows a billing block (the server still decides). */
  readonly staffEmailDomains: readonly string[];
  /** Where people without access to their account write for help; `null` hides the address. */
  readonly supportEmail: string | null;
  /** Terms of Service link at sign-up; `null` shows the words without a link. */
  readonly termsOfServiceUrl: string | null;
  /** Privacy Policy link at sign-up and on the delete-account page; `null` hides it. */
  readonly privacyPolicyUrl: string | null;
  /** Help center the open-preview notice links to when the support chat is not ready; `null` hides the link. */
  readonly supportUrl: string | null;
  /** OneSignal app the native shell's push bridge is initialized with; `null` leaves the shell's own setup. */
  readonly oneSignalAppId: string | null;
  /** Domain whose `<label>.<domain>` hosts are disposable app links (`SITES_BASE_DOMAIN` on the worker); `null` = none. */
  readonly sitesBaseDomain: string | null;
  /** Desktop app download base (per-format paths are appended); `null` = no desktop builds. */
  readonly desktopDownloadUrl: string | null;
  /** Host suffix whose every host also counts as a Studio link in forum previews (with `studioOrigin`); `null` = none. */
  readonly studioLinkHostSuffix: string | null;
  /** Where a host-runtime turn runs, as a noun phrase after "Ran on" / "Runs on". */
  readonly hostRuntimeName: string;
  /** The GitHub App agents use for private repositories, as a noun phrase (lower-case start except proper names). */
  readonly githubAppName: string;
  /** Sentry organisation the UI build uploads sourcemaps to; `null` = the build env's `SENTRY_ORG`. */
  readonly sentryOrg: string | null;
  /** Sentry project the UI build uploads to when the build env names none; `null` = no fallback. */
  readonly sentryProject: string | null;
}

export const instanceUiDefaults: InstanceUiDefaults = {
  studioOrigin: null,
  internalOrigin: null,
  localDevHost: "localhost",
  staffEmailDomains: [],
  supportEmail: null,
  termsOfServiceUrl: null,
  privacyPolicyUrl: null,
  supportUrl: null,
  oneSignalAppId: null,
  sitesBaseDomain: null,
  desktopDownloadUrl: null,
  studioLinkHostSuffix: null,
  hostRuntimeName: "this machine",
  githubAppName: "this Studio's GitHub App",
  sentryOrg: null,
  sentryProject: null,
};
