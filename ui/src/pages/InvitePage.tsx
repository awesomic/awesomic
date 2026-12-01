import { useEffect, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { registerFromInviteApi } from "@/api/auth";
import { request } from "@/api/client";
import { AuthScene } from "@/components/auth/AuthScene";
import { SignupCheckInbox } from "@/components/auth/SignupCheckInbox";
import { refreshTeamMembers } from "@/hooks/use-teammates";
import { useInternalAdmissionMode } from "@/lib/internal-admission";
import { useAuthStore } from "@/stores/auth-store";

interface InviteInfo {
  email: string;
  teamName: string;
  inviterName: string | null;
}

type Status = "loading" | "valid" | "invalid" | "joining" | "login-required";

export function InvitePage() {
  const { token } = useParams<{ token: string }>();
  const navigate = useNavigate();
  const user = useAuthStore((s) => s.user);
  const login = useAuthStore((s) => s.login);
  const register = useAuthStore((s) => s.register);
  const admissionMode = useInternalAdmissionMode();
  const checkSession = useAuthStore((s) => s.checkSession);
  const authError = useAuthStore((s) => s.error);
  const clearError = useAuthStore((s) => s.clearError);

  const [status, setStatus] = useState<Status>("loading");
  const [invite, setInvite] = useState<InviteInfo | null>(null);
  const [errorMessage, setErrorMessage] = useState("");
  const [joining, setJoining] = useState(false);

  // Login/register form state
  const [authTab, setAuthTab] = useState<"signin" | "signup">("signin");
  // Set once a signup is waiting for email verification: the page shows "Account created" instead of a form.
  const [registeredEmail, setRegisteredEmail] = useState<string | null>(null);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!token) {
      setStatus("invalid");
      setErrorMessage("Missing invite token");
      return;
    }

    let cancelled = false;

    async function validate() {
      try {
        const res = await request<{
          valid: boolean;
          reason?: "invalid" | "expired" | "revoked" | "used";
          email?: string;
          teamName?: string;
          inviterName?: string | null;
          expiresAt?: string;
        }>(`/invites/${token}/validate`);
        if (cancelled) return;
        if (!res.valid) {
          setStatus("invalid");
          setErrorMessage(
            res.reason === "expired"
              ? "This invite link has expired. Ask your team owner for a new one."
              : res.reason === "revoked"
                ? "This invite link was revoked. Ask your team owner for a new one."
                : res.reason === "used"
                  ? "This invite link has already been used."
                  : "This invite link is invalid.",
          );
          return;
        }
        setInvite({
          email: res.email ?? "",
          teamName: res.teamName ?? "Team",
          inviterName: res.inviterName ?? null,
        });
        if (user) {
          setStatus("valid");
        } else {
          setEmail(res.email ?? "");
          setStatus("login-required");
        }
      } catch {
        if (cancelled) return;
        setStatus("invalid");
        setErrorMessage("This invite link is invalid or has expired.");
      }
    }

    validate();
    return () => {
      cancelled = true;
    };
  }, [token, user]);

  async function handleJoin() {
    if (!token) return;
    setJoining(true);
    try {
      await request(`/invites/${token}/accept`, { method: "POST" });
      refreshTeamMembers();
      await checkSession();
      navigate("/");
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Failed to join team");
    } finally {
      setJoining(false);
    }
  }

  async function handleSignIn(e: React.FormEvent) {
    e.preventDefault();
    setSubmitting(true);
    try {
      await login(email, password, token ? { inviteToken: token } : undefined);
      // After login, the user state updates and useEffect will set status to "valid"
    } catch {
      // error in store
    } finally {
      setSubmitting(false);
    }
  }

  async function handleSignUp(e: React.FormEvent) {
    e.preventDefault();
    setErrorMessage("");
    setSubmitting(true);
    try {
      if (!token) return;
      if (admissionMode !== "invite-only") {
        // Customer Studio: normal signup carrying this invite, which is accepted once
        // the person verifies the address it was sent to (or at once without verification).
        const { autoLoggedIn } = await register(name, email, password, { inviteToken: token });
        // Signed in already: the invite was accepted with the account, so go to its team.
        // Otherwise the verification link carries the invite, accepts it and opens the app: no return path to keep.
        if (autoLoggedIn) navigate("/");
        else setRegisteredEmail(email);
        return;
      }
      await registerFromInviteApi(token, { name, email, password });
      await login(email, password);
      navigate("/");
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Failed to create account");
    } finally {
      setSubmitting(false);
    }
  }

  const inputClass =
    "bg-background border border-border rounded-lg px-3 py-2.5 text-foreground placeholder:text-muted-foreground focus:border-foreground/20 focus:outline-none w-full";

  return (
    <AuthScene heading="Team invite" description="Join your team on Awesomic.">
      <div>
        {status === "loading" && (
          <div className="flex flex-col items-center gap-3 py-4">
            <div className="w-6 h-6 border-2 border-foreground border-t-transparent rounded-full animate-spin" />
            <p className="text-sm text-muted-foreground">Validating invite...</p>
          </div>
        )}

        {status === "invalid" && (
          <div className="text-center py-4">
            <p className="text-destructive mb-4">{errorMessage}</p>
            <button
              type="button"
              onClick={() => navigate("/login")}
              className="text-sm text-foreground hover:underline cursor-pointer"
            >
              Go to Sign In
            </button>
          </div>
        )}

        {status === "valid" && invite && (
          <div className="text-center py-4">
            <p className="text-sm text-muted-foreground mb-1">You've been invited to join</p>
            <div className="mb-6">
              <p className="text-lg font-semibold text-foreground">{invite.teamName}</p>
              {invite.inviterName && <p className="text-xs text-muted-foreground">Invited by {invite.inviterName}</p>}
            </div>
            <button
              type="button"
              onClick={handleJoin}
              disabled={joining}
              className="inline-flex items-center justify-center gap-2 rounded-md bg-primary text-primary-foreground px-3 py-1.5 text-sm font-medium transition-colors hover:bg-primary/80 w-full py-2.5 font-medium transition-colors disabled:opacity-50 cursor-pointer"
            >
              {joining ? "Joining..." : `Join ${invite.teamName}`}
            </button>
            {errorMessage && <p className="text-destructive text-sm mt-3">{errorMessage}</p>}
          </div>
        )}

        {status === "login-required" && invite && registeredEmail !== null && (
          <SignupCheckInbox
            email={registeredEmail}
            teamName={invite.teamName}
            onSignIn={() => {
              setRegisteredEmail(null);
              setAuthTab("signin");
            }}
          />
        )}

        {status === "login-required" && invite && registeredEmail === null && (
          <>
            {/* Invite banner */}
            <div className="bg-foreground/10 border border-foreground/20 rounded-lg px-3 py-2 mb-4 text-center">
              <p className="text-xs text-muted-foreground">
                {authTab === "signup" ? "Sign up" : "Sign in"} to join{" "}
                <span className="text-foreground font-medium">{invite.teamName}</span>
              </p>
            </div>

            {/* Tabs */}
            <div className="flex gap-1 mb-4">
              <button
                type="button"
                onClick={() => {
                  setAuthTab("signin");
                  clearError();
                  setErrorMessage("");
                }}
                className={`flex-1 py-2 text-sm font-medium rounded-lg transition-colors cursor-pointer ${
                  authTab === "signin"
                    ? "inline-flex items-center justify-center gap-2 rounded-md bg-primary text-primary-foreground px-3 py-1.5 text-sm font-medium transition-colors hover:bg-primary/80"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                Sign In
              </button>
              <button
                type="button"
                onClick={() => {
                  setAuthTab("signup");
                  clearError();
                  setErrorMessage("");
                }}
                className={`flex-1 py-2 text-sm font-medium rounded-lg transition-colors cursor-pointer ${
                  authTab === "signup"
                    ? "inline-flex items-center justify-center gap-2 rounded-md bg-primary text-primary-foreground px-3 py-1.5 text-sm font-medium transition-colors hover:bg-primary/80"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                Sign Up
              </button>
            </div>

            {authTab === "signin" && (
              <form onSubmit={handleSignIn} className="flex flex-col gap-3">
                <input
                  type="email"
                  placeholder="Invited email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  required
                  className={inputClass}
                />
                <input
                  type="password"
                  placeholder="Password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  required
                  className={inputClass}
                />
                <button
                  type="submit"
                  disabled={submitting}
                  className="inline-flex items-center justify-center gap-2 rounded-md bg-primary text-primary-foreground px-3 py-1.5 text-sm font-medium transition-colors hover:bg-primary/80 w-full py-2.5 font-medium transition-colors disabled:opacity-50 cursor-pointer"
                >
                  {submitting ? "Signing in..." : "Sign In"}
                </button>
                {authError && <p className="text-destructive text-sm text-center">{authError}</p>}
              </form>
            )}

            {authTab === "signup" && (
              <form onSubmit={handleSignUp} className="flex flex-col gap-3">
                <input
                  type="text"
                  placeholder="Name"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  required
                  className={inputClass}
                />
                <input
                  type="email"
                  placeholder="Email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  required
                  className={inputClass}
                />
                <div>
                  <input
                    type="password"
                    placeholder="Password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    required
                    minLength={8}
                    className={inputClass}
                  />
                  <p className="text-xs text-muted-foreground mt-1">Must be at least 8 characters</p>
                </div>
                <button
                  type="submit"
                  disabled={submitting}
                  className="inline-flex items-center justify-center gap-2 rounded-md bg-primary text-primary-foreground px-3 py-1.5 text-sm font-medium transition-colors hover:bg-primary/80 w-full py-2.5 font-medium transition-colors disabled:opacity-50 cursor-pointer"
                >
                  {submitting ? "Creating account..." : "Create Account"}
                </button>
                {(errorMessage || authError) && (
                  <p role="alert" className="text-destructive text-sm text-center">
                    {errorMessage || authError}
                  </p>
                )}
              </form>
            )}
          </>
        )}
      </div>
    </AuthScene>
  );
}
