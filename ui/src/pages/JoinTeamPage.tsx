import { useEffect, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { toast } from "sonner";
import { acceptJoinCode, validateJoinCode } from "@/api/teams";
import { AuthScene } from "@/components/auth/AuthScene";
import { SignupCheckInbox } from "@/components/auth/SignupCheckInbox";
import { refreshTeamMembers } from "@/hooks/use-teammates";
import { stashAuthReturnTo } from "@/lib/auth-return-to";
import { useInternalAdmissionMode } from "@/lib/internal-admission";
import { useAuthStore } from "@/stores/auth-store";

type Status = "loading" | "valid" | "invalid" | "login-required";

export function JoinTeamPage() {
  const { joinCode } = useParams<{ joinCode: string }>();
  const navigate = useNavigate();
  const user = useAuthStore((s) => s.user);
  const isLoading = useAuthStore((s) => s.isLoading);
  const checkSession = useAuthStore((s) => s.checkSession);
  const login = useAuthStore((s) => s.login);
  const register = useAuthStore((s) => s.register);
  const authError = useAuthStore((s) => s.error);
  const clearError = useAuthStore((s) => s.clearError);
  const admissionMode = useInternalAdmissionMode();

  const [status, setStatus] = useState<Status>("loading");
  const [teamName, setTeamName] = useState("");
  // A group's link names its group and hides how many people the team has.
  const [memberCount, setMemberCount] = useState<number | null>(null);
  const [groupName, setGroupName] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState("");
  const [joining, setJoining] = useState(false);

  // Auth form state
  const [authTab, setAuthTab] = useState<"signin" | "signup">("signin");
  // Set once a signup is waiting for email verification: the page shows "Account created" instead of a form.
  const [registeredEmail, setRegisteredEmail] = useState<string | null>(null);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (isLoading) return;

    if (!joinCode) {
      setStatus("invalid");
      setErrorMessage("Missing join code.");
      return;
    }

    let cancelled = false;

    async function validate() {
      try {
        const res = await validateJoinCode(joinCode!);
        if (cancelled) return;

        if (!res.valid) {
          setStatus("invalid");
          setErrorMessage("This join link is invalid or has expired.");
          return;
        }

        setTeamName(res.teamName);
        setMemberCount(res.memberCount ?? null);
        setGroupName(res.groupName ?? null);

        if (user) {
          setStatus("valid");
        } else {
          setStatus("login-required");
        }
      } catch {
        if (cancelled) return;
        setStatus("invalid");
        setErrorMessage("This join link is invalid or has expired.");
      }
    }

    validate();
    return () => {
      cancelled = true;
    };
  }, [joinCode, user, isLoading]);

  useEffect(() => {
    setAuthTab(admissionMode === "public" ? "signup" : "signin");
  }, [admissionMode]);

  async function handleJoin() {
    if (!joinCode || joining) return;
    setJoining(true);
    setErrorMessage("");
    try {
      const joined = await acceptJoinCode(joinCode);
      refreshTeamMembers();
      if (joined.alreadyMember) toast.info(`You are already in ${joined.teamName}`);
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
      await login(email, password);
    } catch {
      // error in store
    } finally {
      setSubmitting(false);
    }
  }

  async function handleSignUp(e: React.FormEvent) {
    e.preventDefault();
    setSubmitting(true);
    try {
      const { autoLoggedIn } = await register(name, email, password);
      if (!autoLoggedIn) {
        // The emailed verification link opens a new page load: bring the person back to this join link.
        if (joinCode) stashAuthReturnTo(`/join/${joinCode}`);
        setRegisteredEmail(email);
      }
    } catch {
      // error in store
    } finally {
      setSubmitting(false);
    }
  }

  const inputClass =
    "bg-background border border-border rounded-lg px-3 py-2.5 text-foreground placeholder:text-muted-foreground focus:border-foreground/20 focus:outline-none w-full";

  return (
    <AuthScene heading="Team access" description="Join your team on Awesomic.">
      <div>
        {(status === "loading" || isLoading || (admissionMode === null && status === "valid")) && (
          <div className="flex flex-col items-center gap-3 py-4">
            <div className="w-6 h-6 border-2 border-foreground border-t-transparent rounded-full animate-spin" />
            <p className="text-sm text-muted-foreground">Validating join link...</p>
          </div>
        )}

        {status === "invalid" && (
          <div className="text-center py-4">
            <p className="text-destructive mb-4">{errorMessage}</p>
            <button
              onClick={() => navigate("/login")}
              className="text-sm text-foreground hover:underline cursor-pointer"
            >
              Go to Sign In
            </button>
          </div>
        )}

        {status === "valid" && admissionMode === "public" && (
          <div className="text-center py-4">
            <p className="text-sm text-muted-foreground mb-1">You've been invited to join</p>
            <p className="text-lg font-semibold text-foreground mb-1">{teamName}</p>
            <p className="text-xs text-muted-foreground mb-6">{joinSubtitle(memberCount, groupName)}</p>
            <button
              onClick={handleJoin}
              disabled={joining}
              className="inline-flex items-center justify-center gap-2 rounded-md bg-primary text-primary-foreground px-3 py-1.5 text-sm font-medium transition-colors hover:bg-primary/80 w-full py-2.5 font-medium transition-colors disabled:opacity-50 cursor-pointer"
            >
              {joining ? "Joining..." : `Join ${teamName}`}
            </button>
            {errorMessage && <p className="text-destructive text-sm mt-3">{errorMessage}</p>}
          </div>
        )}

        {status === "valid" && admissionMode === "invite-only" && (
          <div className="text-center py-4">
            <p className="text-lg font-semibold text-foreground mb-2">Personal invitation required</p>
            <p className="text-sm text-muted-foreground">
              Team join links aren't available on this private Studio. Ask your team owner for a personal invitation
              link.
            </p>
          </div>
        )}

        {status === "login-required" && registeredEmail !== null && (
          <SignupCheckInbox
            email={registeredEmail}
            teamName={teamName}
            onSignIn={() => {
              setRegisteredEmail(null);
              setAuthTab("signin");
            }}
          />
        )}

        {status === "login-required" && registeredEmail === null && (
          <>
            {/* Team banner */}
            <div className="bg-foreground/10 border border-foreground/20 rounded-lg px-3 py-2 mb-4 text-center">
              <p className="text-xs text-muted-foreground">
                {admissionMode === "public" ? (
                  <>
                    Sign up to join <span className="text-foreground font-medium">{teamName}</span>
                  </>
                ) : (
                  "Sign in to your existing account"
                )}
              </p>
              <p className="text-xs text-muted-foreground">{joinSubtitle(memberCount, groupName)}</p>
            </div>

            {admissionMode === "public" && (
              <div className="flex gap-1 mb-4">
                <button
                  onClick={() => {
                    setAuthTab("signin");
                    clearError();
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
                  onClick={() => {
                    setAuthTab("signup");
                    clearError();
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
            )}

            {authTab === "signin" && (
              <form onSubmit={handleSignIn} className="flex flex-col gap-3">
                <input
                  type="email"
                  placeholder="Email"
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

            {admissionMode === "invite-only" && (
              <p className="mt-3 text-center text-xs text-muted-foreground">
                This team link can't add you on private Studio. Ask your team owner for a personal invitation link.
              </p>
            )}

            {admissionMode === "public" && authTab === "signup" && (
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
                {authError && <p className="text-destructive text-sm text-center">{authError}</p>}
              </form>
            )}
          </>
        )}
      </div>
    </AuthScene>
  );
}

/** Under the team's name: the group a group link joins, or how many people the team has. */
function joinSubtitle(memberCount: number | null, groupName: string | null): string {
  if (groupName) return `Group: ${groupName}`;
  return memberCount === null ? "" : `${memberCount} member${memberCount !== 1 ? "s" : ""}`;
}
