/**
 * Per-instance defaults for a self-hosted Awesomic (open-source edition).
 *
 * Plain values only: no env reads and no functions. `shared/config.ts` reads each env and falls back
 * to these. Keys match the private file key for key.
 */
export interface InstanceDefaults {
  /** Origins allowed by CORS beyond loopback dev origins and `PUBLIC_APP_URL`. */
  readonly extraCorsOrigins: readonly string[];
  /** Hosts that serve the Studio app shell (non-API paths). */
  readonly appOriginHosts: readonly string[];
  /** Hosts trusted as the app origin by the MCP and Figma OAuth callbacks. */
  readonly mcpOAuthAppHosts: readonly string[];
  /** Registrable domain under which published sites get `<slug>.<domain>` hosts. */
  readonly sitesBaseDomain: string;
  /** Older site domain whose `<slug>.` hosts redirect to `sitesBaseDomain`; empty = none. */
  readonly legacySiteBaseDomain: string;
  /** Local-dev site alias domain (`<slug>.<domain>` serves the site); empty = none. */
  readonly localSiteBaseDomain: string;
  /** CNAME target shown for custom domains; empty hides the DNS hint. */
  readonly sitesDnsTarget: string;
  /** Hosts that can never be claimed as a custom site domain. */
  readonly blockedCustomHosts: readonly string[];
  /** Web Push VAPID `sub`; empty means the caller uses `PUBLIC_APP_URL`. */
  readonly vapidSubject: string;
  /** Remotion public licence key; `null` sends none. */
  readonly remotionPublicLicenseKey: string | null;
  /** Terms and policies link on the login page; `null` hides it. */
  readonly termsUrl: string | null;
  /** The one email domain whose addresses count as this operator's staff; empty = nobody is staff. */
  readonly staffEmailDomain: string;
  /** Share-preview image for pages without their own: an absolute URL or a path on the app origin. */
  readonly defaultOgImageUrl: string;
  /** Mirror of the pinned FFmpeg archive the sandbox snapshot builder bakes in; empty = no mirror. */
  readonly sandboxFfmpegArchiveUrl: string;
  /** App hosts that refuse to boot without `INTERNAL_ADMISSION_MODE=invite-only`. */
  readonly inviteOnlyAppHosts: readonly string[];
  /** Awesomic for Connect, content and the gateway. */
  readonly awesomicUrl: string | null;
  /** Line agents end every git commit with on the sender's GitHub; empty = no sign. */
  readonly githubCommitAttribution: string;
  /** Footer agents end every pull request description with; empty = no sign. */
  readonly githubPrAttribution: string;
  /** How agents name the GitHub App that grants private-repository access. */
  readonly githubAppName: string;
  /** How the managed Codex route's proxy is named in the errors the sandbox proxy answers with. */
  readonly managedCodexProxyName: string;
  /**
   * Whether people may connect their own Claude / ChatGPT plan when the operator sets no
   * `PROVIDER_SUBSCRIPTION_ACCOUNTS_ENABLED` / `CLAUDE_SUBSCRIPTION_AUTH_ENABLED` /
   * `CODEX_SUBSCRIPTION_AUTH_ENABLED` ("true"/"false" in env always wins).
   */
  readonly providerSubscriptionsDefault: boolean;
  /**
   * The email senders' defaults: what each `app_settings` `email.*` key reads until a row is saved.
   */
  readonly emailSenders: {
    readonly transactionalFrom: string;
    readonly transactionalReplyTo: string;
    readonly marketingFrom: string;
    readonly marketingReplyTo: string;
  };
}

export const instanceDefaults: InstanceDefaults = {
  extraCorsOrigins: [],
  appOriginHosts: [],
  mcpOAuthAppHosts: [],
  sitesBaseDomain: "localhost",
  legacySiteBaseDomain: "",
  localSiteBaseDomain: "",
  sitesDnsTarget: "",
  blockedCustomHosts: [],
  vapidSubject: "",
  remotionPublicLicenseKey: null,
  termsUrl: null,
  staffEmailDomain: "",
  defaultOgImageUrl: "/og-default.png",
  sandboxFfmpegArchiveUrl: "",
  inviteOnlyAppHosts: [],
  awesomicUrl: "https://studio.awesomic.com",
  githubCommitAttribution: "",
  githubPrAttribution: "",
  githubAppName: "the GitHub App this Studio is configured with",
  managedCodexProxyName: "the model proxy",
  providerSubscriptionsDefault: true,
  // Placeholders: the operator's Mailtrap refuses them until real senders are saved (docs/self-hosting.md).
  emailSenders: {
    transactionalFrom: "noreply@example.com",
    transactionalReplyTo: "noreply@example.com",
    marketingFrom: "noreply@example.com",
    marketingReplyTo: "noreply@example.com",
  },
};
