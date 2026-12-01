import * as v from "valibot";

const PASSWORD_MIN = 8;
const PHONE_MAX = 32;
// Lenient: accept the common characters people type in phone numbers (digits,
// whitespace, `+ - ( )`). We do NOT enforce an international format here — the
// field is capture-only (no SMS verification), so rejecting valid but oddly
// formatted numbers would be worse than storing them as typed.
const PHONE_PATTERN = /^[\d\s()+-]+$/;

const emailField = v.pipe(v.string(), v.trim(), v.nonEmpty("Email is required"), v.email("Enter a valid email"));
const passwordField = v.pipe(v.string(), v.minLength(PASSWORD_MIN, `At least ${PASSWORD_MIN} characters`));
// Optional: an absent key stays undefined, an empty (or whitespace-only) string
// trims to "" — both mean "not provided". Length and character checks only bite
// once the user actually typed something.
const phoneField = v.optional(
  v.pipe(
    v.string(),
    v.trim(),
    v.maxLength(PHONE_MAX, `Phone must be ${PHONE_MAX} characters or fewer`),
    v.check((value) => value === "" || PHONE_PATTERN.test(value), "Enter a valid phone number"),
  ),
);

export const loginSchema = v.object({
  email: emailField,
  password: v.pipe(v.string(), v.nonEmpty("Password is required")),
});
export type LoginValues = v.InferOutput<typeof loginSchema>;

export const registerSchema = v.pipe(
  v.object({
    name: v.pipe(v.string(), v.trim(), v.nonEmpty("Name is required")),
    email: emailField,
    password: passwordField,
    phone: phoneField,
  }),
);
export type RegisterValues = v.InferOutput<typeof registerSchema>;

export const forgotSchema = v.object({ email: emailField });
export type ForgotValues = v.InferOutput<typeof forgotSchema>;

export const resetSchema = v.pipe(
  v.object({
    password: passwordField,
    confirmPassword: v.string(),
  }),
  v.forward(
    v.partialCheck(
      [["password"], ["confirmPassword"]],
      (input) => input.password === input.confirmPassword,
      "Passwords must match",
    ),
    ["confirmPassword"],
  ),
);
export type ResetValues = v.InferOutput<typeof resetSchema>;
