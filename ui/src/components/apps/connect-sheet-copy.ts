import type { AppEntry } from "../../api/apps";
import { type AppsShell, canStartConnect, NATIVE_CONNECT_UNAVAILABLE_COPY } from "../../lib/apps-connect";

/** The sheet lists at most this many things an agent can do. */
const SHEET_CAPABILITY_LIMIT = 5;

export const APP_ACTION_COST_COPY = "About $0.001 per action";

export interface ConnectSheetCopy {
  subtitle: string;
  capabilities: { label: string }[];
  betaWarning: string | null;
  signIn: { lead: string; emphasis: string | null; tail: string };
  workspaceAdminNote: string | null;
  phoneNote: string | null;
  /** False in the phone app without a system-browser hand-off: the primary action is off. */
  canContinue: boolean;
  goodToKnow: { label: string; value: string }[];
  risk: string;
  primaryAction: string;
}

const SIGN_IN_WITH = /^Sign in with (.+)$/;

function signInProvider(app: Pick<AppEntry, "signInLabel" | "name">): string {
  return app.signInLabel?.match(SIGN_IN_WITH)?.[1] ?? app.name;
}

/**
 * Every sentence of the connect sheet, from the catalog entry and the surface
 * it opens on. Kept out of the component so the OAuth / API-key / Beta / phone
 * variants are testable without rendering a portal.
 */
export function connectSheetCopy(
  app: AppEntry,
  shell: AppsShell,
  priceNote: string | null,
  handoffAvailable: boolean,
): ConnectSheetCopy {
  const canContinue = canStartConnect(shell, handoffAvailable);
  const beta = app.trust === "beta";
  const provider = signInProvider(app);
  const google = provider === "Google";

  // The connection partner stays unnamed: an app connection should feel native.
  // Only where a person's credential is kept does the copy say who keeps it.
  const signIn: ConnectSheetCopy["signIn"] = (() => {
    switch (app.connectKind) {
      case "api_key":
        return {
          lead: `You'll paste your ${app.name} API key on a secure page.`,
          emphasis: "Your key is stored securely by our connection partner, not in Awesomic.",
          tail: "",
        };
      case "none":
        return {
          lead: `${app.name} needs no sign-in. We set it up for you.`,
          emphasis: null,
          tail: "",
        };
      case "oauth":
        return {
          lead: `You'll sign in on ${provider}'s own secure screen.`,
          emphasis: null,
          tail: `It may name our connection partner instead of Awesomic — that's expected.`,
        };
    }
  })();

  const goodToKnow = [
    { label: "Who can use it", value: "Only you, in chats you start" },
    { label: "Cost", value: APP_ACTION_COST_COPY },
    ...(priceNote ? [{ label: "Connecting", value: priceNote }] : []),
    // A no-sign-in app has no account to choose.
    ...(app.connectKind === "none" ? [] : [{ label: "Connected as", value: "Chosen on the next screen" }]),
  ];

  return {
    subtitle: beta ? "Beta — not tested by us yet." : "Tested by Awesomic: sign-in, reading and sending work.",
    capabilities: app.capabilities.slice(0, SHEET_CAPABILITY_LIMIT).map((capability) => ({ label: capability.label })),
    betaWarning: beta ? `Beta: we haven't tested ${app.name} yet, so some actions may not work.` : null,
    signIn,
    workspaceAdminNote:
      app.toolkit === "slack" ? "If your workspace only allows approved apps, an admin may need to approve." : null,
    phoneNote:
      shell !== "native"
        ? null
        : canContinue
          ? "Sign-in opens in your browser. When you see “Connected”, switch back to Awesomic."
          : NATIVE_CONNECT_UNAVAILABLE_COPY,
    canContinue,
    goodToKnow,
    risk: `Agents act in ${app.name} as soon as you ask, without checking with you first — including sending, posting or deleting. An agent reading your ${google ? "email or files" : "data"} can be misled by what's in it.`,
    primaryAction:
      app.connectKind === "api_key"
        ? "Continue to add key"
        : app.connectKind === "none"
          ? "Connect"
          : "Continue to sign-in",
  };
}
