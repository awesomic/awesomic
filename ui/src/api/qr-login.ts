import * as v from "valibot";
import { formatQrNumber } from "../lib/qr-login-code";
import type { LoginResponse } from "./auth";
import { ApiError, request } from "./client";

// Intentionally duplicated across packages: the browser bundle cannot import worker route contracts.
export const QR_POLL_SECRET_HEADER = "X-QR-Poll-Secret";
// A request that expired or never existed is a 404 (`isQrCodeGone`), not a status.
export const QR_REQUEST_STATUSES = ["pending", "approved", "denied"] as const;
export const QR_OFFER_STATUSES = ["waiting", "claimed", "expired"] as const;
export const QR_APPROVAL_RESULTS = ["approved", "denied"] as const;

/** An ISO date or epoch milliseconds on the wire, read as epoch milliseconds. */
const EpochMsSchema = v.pipe(
  v.union([v.string(), v.number()]),
  v.transform((value) => (typeof value === "number" ? value : Date.parse(value))),
  v.check((value) => Number.isFinite(value), "Invalid date"),
);

/** The 2-digit match number, kept as the two characters a person types. */
const MatchNumberSchema = v.pipe(v.union([v.number(), v.string()]), v.transform(formatQrNumber), v.regex(/^[0-9]{2}$/));

const RequesterTicketFields = {
  requestId: v.pipe(v.string(), v.minLength(1)),
  pollSecret: v.pipe(v.string(), v.minLength(1)),
  number: MatchNumberSchema,
  expiresAt: EpochMsSchema,
};

const CreatedRequestSchema = v.object({ ...RequesterTicketFields, code: v.pipe(v.string(), v.minLength(1)) });
const ClaimedRequestSchema = v.object(RequesterTicketFields);
const RequestStatusSchema = v.object({
  status: v.picklist(QR_REQUEST_STATUSES),
  /** Once approved: the account a Continue would sign this device into. */
  account: v.optional(v.object({ email: v.string(), name: v.string() })),
});
const ApprovalInspectSchema = v.object({ deviceLabel: v.string(), createdAt: EpochMsSchema });
const ApprovalResultSchema = v.object({ status: v.picklist(QR_APPROVAL_RESULTS) });
const OfferSchema = v.object({
  offerId: v.pipe(v.string(), v.minLength(1)),
  code: v.pipe(v.string(), v.minLength(1)),
  expiresAt: EpochMsSchema,
});
const OfferStatusSchema = v.object({
  status: v.picklist(QR_OFFER_STATUSES),
  deviceLabel: v.optional(v.nullable(v.string())),
  approveCode: v.optional(v.nullable(v.string())),
});
const OfferInspectSchema = v.object({ email: v.string(), name: v.optional(v.nullable(v.string())) });

/** What a device waiting to be signed in holds. The poll secret stays in memory only. */
export type QrRequesterTicket = v.InferOutput<typeof ClaimedRequestSchema>;
export type QrCreatedRequest = v.InferOutput<typeof CreatedRequestSchema>;
export type QrRequestStatus = (typeof QR_REQUEST_STATUSES)[number];
export type QrApprovalInspect = v.InferOutput<typeof ApprovalInspectSchema>;
export type QrApprovalResult = (typeof QR_APPROVAL_RESULTS)[number];
export type QrOffer = v.InferOutput<typeof OfferSchema>;
export type QrOfferStatus = v.InferOutput<typeof OfferStatusSchema>;
export type QrOfferInspect = v.InferOutput<typeof OfferInspectSchema>;

/** A gone, used, or unknown code: every QR endpoint answers 404 for all three alike. */
export function isQrCodeGone(error: unknown): boolean {
  return error instanceof ApiError && error.status === 404;
}

export function isQrRateLimited(error: unknown): boolean {
  return error instanceof ApiError && error.status === 429;
}

/** The approving device signed out between Approve and this device finishing (410). */
export function isQrApproverSignedOut(error: unknown): boolean {
  return error instanceof ApiError && error.status === 410;
}

/** The approval went through but the account itself may not sign in (disabled, or its access must be verified). */
export function isQrSignInRefused(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 401 || error.status === 403);
}

/** Signed-out device: start a sign-in request and show it as a QR code. */
export function createQrRequest(): Promise<QrCreatedRequest> {
  return request("/auth/qr/requests", { method: "POST", body: {}, retry: false, schema: CreatedRequestSchema });
}

/** Device that scanned or opened an offer: claim it (single use). */
export function claimQrOffer(code: string): Promise<QrRequesterTicket> {
  return request("/auth/qr/requests/claim", {
    method: "POST",
    body: { code },
    retry: false,
    schema: ClaimedRequestSchema,
  });
}

export type QrRequestState = v.InferOutput<typeof RequestStatusSchema>;

export async function getQrRequestStatus(ticket: QrRequesterTicket): Promise<QrRequestState> {
  return request<QrRequestState>(`/auth/qr/requests/${encodeURIComponent(ticket.requestId)}`, {
    headers: { [QR_POLL_SECRET_HEADER]: ticket.pollSecret },
    retry: false,
    schema: RequestStatusSchema,
  });
}

/** Approved request: exchange it for a session, answered exactly like a password sign-in. */
export function completeQrRequest(ticket: QrRequesterTicket): Promise<LoginResponse> {
  return request<LoginResponse>(`/auth/qr/requests/${encodeURIComponent(ticket.requestId)}/complete`, {
    method: "POST",
    body: { pollSecret: ticket.pollSecret },
    retry: false,
  });
}

/** Signed-in device: who is asking, without using the code up. */
export function inspectQrApproval(code: string): Promise<QrApprovalInspect> {
  return request("/auth/qr/approvals/inspect", {
    method: "POST",
    body: { code },
    retry: false,
    schema: ApprovalInspectSchema,
  });
}

/** Signed-in device: one try. `number` is what the person typed; null denies. */
export async function submitQrApproval(code: string, number: string | null): Promise<QrApprovalResult> {
  const result = await request<v.InferOutput<typeof ApprovalResultSchema>>("/auth/qr/approvals", {
    method: "POST",
    body: { code, number: number === null ? null : Number(number) },
    retry: false,
    schema: ApprovalResultSchema,
  });
  return result.status;
}

/** Signed-in device: show a QR code another device can scan to sign in as you. */
export function createQrOffer(): Promise<QrOffer> {
  return request("/auth/qr/offers", { method: "POST", body: {}, retry: false, schema: OfferSchema });
}

export function getQrOfferStatus(offerId: string): Promise<QrOfferStatus> {
  return request(`/auth/qr/offers/${encodeURIComponent(offerId)}`, { retry: false, schema: OfferStatusSchema });
}

/** Device that opened an offer link: whose account it signs in to, before Continue. */
export function inspectQrOffer(code: string): Promise<QrOfferInspect> {
  return request("/auth/qr/offers/inspect", {
    method: "POST",
    body: { code },
    retry: false,
    schema: OfferInspectSchema,
  });
}
