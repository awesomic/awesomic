import { valibotResolver } from "@hookform/resolvers/valibot";
import { Eye, EyeOff } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { Controller, useForm } from "react-hook-form";
import { Button, Field, FieldError, FieldGroup, FieldLabel, Input } from "@/components/ui";
import { cn } from "@/lib/utils";
import {
  type ForgotValues,
  forgotSchema,
  type LoginValues,
  loginSchema,
  type RegisterValues,
  type ResetValues,
  registerSchema,
  resetSchema,
} from "@/lib/validation/auth";
import { TermsConsentField } from "./terms-consent";

// One type scale for every auth control: 16px on phones (iOS zooms into smaller
// inputs), 14px from `md` up, and one 44px height shared with the social buttons.
const AUTH_INPUT_CLASS =
  "!h-11 !rounded-xl !bg-background/60 !px-3.5 !text-base !shadow-none md:!text-sm focus-visible:!bg-background";
const AUTH_LABEL_CLASS = "!text-sm !font-medium text-foreground";
export const AUTH_PRIMARY_BUTTON_CLASS = "!h-11 !rounded-xl !px-4 !text-base !font-medium md:!text-sm";
/** A full-width outline action beside the forms (QR sign-in), matching the social buttons. */
export const AUTH_SECONDARY_BUTTON_CLASS = "!h-11 w-full !gap-2 !rounded-xl bg-background/60 !text-base md:!text-sm";
export const AUTH_ERROR_CLASS = "rounded-xl bg-destructive/10 px-3 py-2.5 text-center !text-sm";
/** A quiet text action under a form or message (Forgot password?, Didn't get the email?). */
export const AUTH_LINK_CLASS = "!min-h-11 !px-1 !text-sm text-muted-foreground";

interface LoginFormProps {
  onSubmit: (values: LoginValues) => void | Promise<void>;
  onForgotPassword: () => void;
  errorMessage?: string | null;
  /** Another way to sign in under Sign in (the app's Scan QR code). */
  renderAlternative?: ReactNode;
  /** An address the link already knows (a Black Friday activation): the form opens with it filled in. */
  defaultEmail?: string | null;
}

export function LoginForm({
  onSubmit,
  onForgotPassword,
  errorMessage,
  renderAlternative,
  defaultEmail,
}: LoginFormProps) {
  const [showPassword, setShowPassword] = useState(false);
  const form = useForm<LoginValues>({
    resolver: valibotResolver(loginSchema),
    defaultValues: { email: defaultEmail ?? "", password: "" },
  });
  return (
    <form onSubmit={form.handleSubmit(onSubmit)} className="w-full">
      <FieldGroup className="!gap-4">
        <Controller
          control={form.control}
          name="email"
          render={({ field, fieldState }) => (
            <Field>
              <FieldLabel htmlFor="login-email" className={AUTH_LABEL_CLASS}>
                Email
              </FieldLabel>
              <Input
                id="login-email"
                type="email"
                autoComplete="email"
                autoCapitalize="none"
                spellCheck={false}
                enterKeyHint="next"
                placeholder="name@company.com"
                className={AUTH_INPUT_CLASS}
                {...field}
              />
              <FieldError errors={fieldState.error ? [fieldState.error] : []} />
            </Field>
          )}
        />
        <Controller
          control={form.control}
          name="password"
          render={({ field, fieldState }) => (
            // DOM order keeps the tab sequence email -> password -> reveal -> "Forgot
            // password?"; the grid only lifts the recovery link into the label row.
            <Field className="grid grid-cols-[1fr_auto] items-center">
              <FieldLabel htmlFor="login-password" className={cn(AUTH_LABEL_CLASS, "col-start-1 row-start-1")}>
                Password
              </FieldLabel>
              <div className="relative col-span-2 row-start-2">
                <Input
                  id="login-password"
                  type={showPassword ? "text" : "password"}
                  autoComplete="current-password"
                  enterKeyHint="go"
                  placeholder="Enter your password"
                  className={cn(AUTH_INPUT_CLASS, "!pr-12")}
                  {...field}
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-lg"
                  onClick={() => setShowPassword((visible) => !visible)}
                  aria-label={showPassword ? "Hide password" : "Show password"}
                  aria-pressed={showPassword}
                  className="absolute inset-y-0 right-1 my-auto"
                >
                  {showPassword ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                </Button>
              </div>
              {/* A 44px hit area; the negative margin keeps the label row compact. */}
              <Button
                type="button"
                variant="link"
                size="sm"
                onClick={onForgotPassword}
                className={cn(AUTH_LINK_CLASS, "col-start-2 row-start-1 -my-3")}
              >
                Forgot password?
              </Button>
              <FieldError className="col-span-2" errors={fieldState.error ? [fieldState.error] : []} />
            </Field>
          )}
        />
        <Button
          type="submit"
          disabled={form.formState.isSubmitting}
          className={cn("w-full", AUTH_PRIMARY_BUTTON_CLASS)}
          size="lg"
        >
          {form.formState.isSubmitting ? "Signing in..." : "Sign in"}
        </Button>
        {renderAlternative}
        {errorMessage ? <FieldError className={AUTH_ERROR_CLASS}>{errorMessage}</FieldError> : null}
      </FieldGroup>
    </form>
  );
}

/** A sign-up already sent, brought back to fix its address: everything but the password. */
export type RegisterDraft = Omit<RegisterValues, "password">;

interface RegisterFormProps {
  onSubmit: (values: RegisterValues) => void | Promise<void>;
  errorMessage?: string | null;
  /** The iOS app asks for an explicit Terms of Service tick before Create account. */
  requireTermsConsent?: boolean;
  /** Refills the form, focused on the email, after "use a different email". */
  draft?: RegisterDraft | null;
  /** An address the link already knows (a Black Friday activation): the form opens with it filled in. */
  defaultEmail?: string | null;
}

export function RegisterForm({
  onSubmit,
  errorMessage,
  requireTermsConsent = false,
  draft,
  defaultEmail,
}: RegisterFormProps) {
  const [agreedToTerms, setAgreedToTerms] = useState(false);
  const blockedByTerms = requireTermsConsent && !agreedToTerms;
  const form = useForm<RegisterValues>({
    resolver: valibotResolver(registerSchema),
    defaultValues: { name: "", email: defaultEmail ?? "", password: "", phone: "", ...draft },
  });
  // Only on mount: the draft is where the form starts, not a value it follows.
  const startsFromDraft = Boolean(draft);
  const { setFocus } = form;
  useEffect(() => {
    if (startsFromDraft) setFocus("email");
  }, [setFocus, startsFromDraft]);
  return (
    <form onSubmit={form.handleSubmit(onSubmit)} className="w-full">
      <FieldGroup className="!gap-4">
        <Controller
          control={form.control}
          name="name"
          render={({ field, fieldState }) => (
            <Field>
              <FieldLabel htmlFor="register-name" className={AUTH_LABEL_CLASS}>
                Name
              </FieldLabel>
              <Input
                id="register-name"
                type="text"
                autoComplete="name"
                enterKeyHint="next"
                className={AUTH_INPUT_CLASS}
                {...field}
              />
              <FieldError errors={fieldState.error ? [fieldState.error] : []} />
            </Field>
          )}
        />
        <Controller
          control={form.control}
          name="email"
          render={({ field, fieldState }) => (
            <Field>
              <FieldLabel htmlFor="register-email" className={AUTH_LABEL_CLASS}>
                Email
              </FieldLabel>
              <Input
                id="register-email"
                type="email"
                autoComplete="email"
                autoCapitalize="none"
                spellCheck={false}
                enterKeyHint="next"
                className={AUTH_INPUT_CLASS}
                {...field}
              />
              <FieldError errors={fieldState.error ? [fieldState.error] : []} />
            </Field>
          )}
        />
        <Controller
          control={form.control}
          name="password"
          render={({ field, fieldState }) => (
            <Field>
              <FieldLabel htmlFor="register-password" className={AUTH_LABEL_CLASS}>
                Password
              </FieldLabel>
              <Input
                id="register-password"
                type="password"
                autoComplete="new-password"
                enterKeyHint="next"
                className={AUTH_INPUT_CLASS}
                {...field}
              />
              <FieldError errors={fieldState.error ? [fieldState.error] : []} />
            </Field>
          )}
        />
        <Controller
          control={form.control}
          name="phone"
          render={({ field, fieldState }) => (
            <Field>
              <FieldLabel htmlFor="register-phone" className={AUTH_LABEL_CLASS}>
                Phone (optional)
              </FieldLabel>
              <Input
                id="register-phone"
                type="tel"
                inputMode="tel"
                autoComplete="tel"
                enterKeyHint="done"
                placeholder="+1 (555) 123-4567"
                className={AUTH_INPUT_CLASS}
                {...field}
              />
              <FieldError errors={fieldState.error ? [fieldState.error] : []} />
            </Field>
          )}
        />
        {requireTermsConsent ? <TermsConsentField checked={agreedToTerms} onCheckedChange={setAgreedToTerms} /> : null}
        <Button
          type="submit"
          disabled={form.formState.isSubmitting || blockedByTerms}
          className={cn("w-full", AUTH_PRIMARY_BUTTON_CLASS)}
          size="lg"
        >
          {form.formState.isSubmitting ? "Creating account..." : "Create account"}
        </Button>
        {errorMessage ? <FieldError className={AUTH_ERROR_CLASS}>{errorMessage}</FieldError> : null}
      </FieldGroup>
    </form>
  );
}

interface ForgotFormProps {
  onSubmit: (values: ForgotValues) => void | Promise<void>;
  onBack: () => void;
  errorMessage?: string | null;
}

export function ForgotForm({ onSubmit, onBack, errorMessage }: ForgotFormProps) {
  const form = useForm<ForgotValues>({
    resolver: valibotResolver(forgotSchema),
    defaultValues: { email: "" },
  });
  return (
    <form onSubmit={form.handleSubmit(onSubmit)} className="w-full">
      <FieldGroup className="!gap-4">
        <Controller
          control={form.control}
          name="email"
          render={({ field, fieldState }) => (
            <Field>
              <FieldLabel htmlFor="forgot-email" className={AUTH_LABEL_CLASS}>
                Email
              </FieldLabel>
              <Input
                id="forgot-email"
                type="email"
                autoComplete="email"
                autoCapitalize="none"
                spellCheck={false}
                enterKeyHint="send"
                className={AUTH_INPUT_CLASS}
                {...field}
              />
              <FieldError errors={fieldState.error ? [fieldState.error] : []} />
            </Field>
          )}
        />
        <Button
          type="submit"
          disabled={form.formState.isSubmitting}
          className={cn("w-full", AUTH_PRIMARY_BUTTON_CLASS)}
          size="lg"
        >
          {form.formState.isSubmitting ? "Sending reset..." : "Send reset link"}
        </Button>
        {errorMessage ? <FieldError className={AUTH_ERROR_CLASS}>{errorMessage}</FieldError> : null}
        <Button type="button" variant="link" size="sm" onClick={onBack} className={cn(AUTH_LINK_CLASS, "self-center")}>
          Back to Sign in
        </Button>
      </FieldGroup>
    </form>
  );
}

interface ResetFormProps {
  onSubmit: (values: ResetValues) => void | Promise<void>;
  onBack: () => void;
  errorMessage?: string | null;
}

export function ResetForm({ onSubmit, onBack, errorMessage }: ResetFormProps) {
  const form = useForm<ResetValues>({
    resolver: valibotResolver(resetSchema),
    defaultValues: { password: "", confirmPassword: "" },
  });
  return (
    <form onSubmit={form.handleSubmit(onSubmit)} className="w-full">
      <FieldGroup className="!gap-4">
        <Controller
          control={form.control}
          name="password"
          render={({ field, fieldState }) => (
            <Field>
              <FieldLabel htmlFor="reset-password" className={AUTH_LABEL_CLASS}>
                Password
              </FieldLabel>
              <Input
                id="reset-password"
                type="password"
                autoComplete="new-password"
                enterKeyHint="next"
                className={AUTH_INPUT_CLASS}
                {...field}
              />
              <FieldError errors={fieldState.error ? [fieldState.error] : []} />
            </Field>
          )}
        />
        <Controller
          control={form.control}
          name="confirmPassword"
          render={({ field, fieldState }) => (
            <Field>
              <FieldLabel htmlFor="reset-confirm-password" className={AUTH_LABEL_CLASS}>
                Confirm password
              </FieldLabel>
              <Input
                id="reset-confirm-password"
                type="password"
                autoComplete="new-password"
                enterKeyHint="done"
                className={AUTH_INPUT_CLASS}
                {...field}
              />
              <FieldError errors={fieldState.error ? [fieldState.error] : []} />
            </Field>
          )}
        />
        <Button
          type="submit"
          disabled={form.formState.isSubmitting}
          className={cn("w-full", AUTH_PRIMARY_BUTTON_CLASS)}
          size="lg"
        >
          {form.formState.isSubmitting ? "Updating password..." : "Update password"}
        </Button>
        {errorMessage ? <FieldError className={AUTH_ERROR_CLASS}>{errorMessage}</FieldError> : null}
        <Button type="button" variant="link" size="sm" onClick={onBack} className={cn(AUTH_LINK_CLASS, "self-center")}>
          Back to Sign in
        </Button>
      </FieldGroup>
    </form>
  );
}
