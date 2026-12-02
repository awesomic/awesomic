import { DEFAULT_IMAGE_GEN_MODEL } from "@/shared/config.ts";
import { createLogger } from "@/shared/logger.ts";
import { serverProviderKey } from "@/shared/server-provider-keys.ts";
import { resolveImageModelRequestSpec } from "./openrouter-client.ts";
import { buildImagesApiRequest, OPENROUTER_IMAGES_PATH, parseImagesApiResponse } from "./openrouter-images-api.ts";

const log = createLogger("imagegen-probe");

const FAIL_FAST_PROBE_TIMEOUT_MS = 45_000;
const WARN_ONLY_PROBE_TIMEOUT_MS = 10_000;
const PROBE_PROMPT = "tiny red square 64x64";

export const PROBE_FAILURE_HINT = `Set IMAGE_GEN_MODEL to a verified OpenRouter image model (e.g. ${DEFAULT_IMAGE_GEN_MODEL}), or set SKIP_IMAGEGEN_PROBE=1 to bypass.`;

/**
 * What startup does with a failed probe. Production keeps booting so one
 * transient OpenRouter blip cannot take the worker down; everywhere else a
 * stale IMAGE_GEN_MODEL should stop the process while someone is watching.
 */
export type ProbeEnforcement = "fail_fast" | "warn_only";

function resolveProbeTimeoutMs(enforcement: ProbeEnforcement): number {
  return enforcement === "fail_fast" ? FAIL_FAST_PROBE_TIMEOUT_MS : WARN_ONLY_PROBE_TIMEOUT_MS;
}

export function resolveProbeEnforcement(env: NodeJS.ProcessEnv): ProbeEnforcement {
  return env.NODE_ENV === "production" ? "warn_only" : "fail_fast";
}

export interface ProbeOutcome {
  ok: boolean;
  model: string;
  durationMs: number;
  reason?: string;
  bytesReceived?: number;
}

/** A probe outcome plus the startup policy that applies to it. */
export type ProbeResult = ProbeOutcome & { enforcement: ProbeEnforcement };

type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

interface ProbeOptions {
  apiKey: string;
  model: string;
  baseUrl?: string;
  timeoutMs?: number;
  fetchImpl?: FetchLike;
}

type ProbeRunner = (opts: ProbeOptions) => Promise<ProbeOutcome>;

/**
 * Send one image-gen request to the configured OpenRouter model.
 * Returns ok=false when the model never produces image bytes within the
 * deadline — this is the failure mode we hit with stale model IDs that
 * keep the connection open with whitespace keep-alive padding (saw
 * 3KB of pure spaces in 25s for openai/gpt-5.4-image-2 on 2026-05-03).
 *
 * Used by main.ts startup to fail fast in dev rather than letting
 * ui_designer eat the 30-min STEP_TIMEOUT_MS three times in a row.
 */
export async function probeImageModel(opts: ProbeOptions): Promise<ProbeOutcome> {
  const baseUrl = opts.baseUrl ?? "https://openrouter.ai/api/v1";
  const timeoutMs = opts.timeoutMs ?? WARN_ONLY_PROBE_TIMEOUT_MS;
  const fetchImpl = opts.fetchImpl ?? fetch;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const start = Date.now();

  const spec = resolveImageModelRequestSpec(opts.model);
  const imagesApi = spec.body === "images_api";
  try {
    const response = await fetchImpl(`${baseUrl}${imagesApi ? OPENROUTER_IMAGES_PATH : "/chat/completions"}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${opts.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(
        imagesApi
          ? buildImagesApiRequest(spec, opts.model, PROBE_PROMPT)
          : {
              model: opts.model,
              modalities: spec.modalities,
              messages: [{ role: "user", content: [{ type: "text", text: PROBE_PROMPT }] }],
            },
      ),
      signal: controller.signal,
    });

    if (!response.ok) {
      return {
        ok: false,
        model: opts.model,
        durationMs: Date.now() - start,
        reason: `HTTP ${response.status} ${response.statusText}`,
      };
    }

    const text = await response.text();
    const bytesReceived = text.length;
    const trimmed = text.replace(/\s/g, "");

    if (trimmed.length === 0) {
      return {
        ok: false,
        model: opts.model,
        durationMs: Date.now() - start,
        bytesReceived,
        reason: `model returned only keep-alive whitespace (${bytesReceived} ws bytes / 0 image bytes)`,
      };
    }

    let parsed: { choices?: Array<{ message?: { content?: unknown; images?: unknown[] } }>; error?: unknown };
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return {
        ok: false,
        model: opts.model,
        durationMs: Date.now() - start,
        bytesReceived,
        reason: "response was not valid JSON",
      };
    }

    if (parsed.error) {
      return {
        ok: false,
        model: opts.model,
        durationMs: Date.now() - start,
        bytesReceived,
        reason: `provider error: ${JSON.stringify(parsed.error).slice(0, 120)}`,
      };
    }

    if (imagesApi) parsed = parseImagesApiResponse(parsed);
    const choice = parsed.choices?.[0];
    const hasImage = Array.isArray(choice?.message?.images) && choice.message.images.length > 0;
    if (!hasImage) {
      return {
        ok: false,
        model: opts.model,
        durationMs: Date.now() - start,
        bytesReceived,
        reason: "response had no image in choices[0].message.images",
      };
    }

    return { ok: true, model: opts.model, durationMs: Date.now() - start, bytesReceived };
  } catch (err) {
    const isAbort = err instanceof DOMException && err.name === "AbortError";
    return {
      ok: false,
      model: opts.model,
      durationMs: Date.now() - start,
      reason: isAbort
        ? `timed out after ${timeoutMs}ms`
        : `fetch failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Wrapper for startup wiring. Reads env, runs the probe, returns the result.
 * Caller (main.ts) decides whether to exit or continue based on `result.ok`
 * and `result.enforcement`. Does NOT throw — naming says "probe", not
 * "assert", to match behaviour.
 */
export async function runImageModelProbe(
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl?: FetchLike,
  probe: ProbeRunner = probeImageModel,
): Promise<ProbeResult> {
  const apiKey = serverProviderKey("openrouter", env) ?? "";
  const model = env.IMAGE_GEN_MODEL ?? DEFAULT_IMAGE_GEN_MODEL;
  const enforcement = resolveProbeEnforcement(env);
  const timeoutMs = resolveProbeTimeoutMs(enforcement);

  if (env.SKIP_IMAGEGEN_PROBE === "1") {
    log.warn("imagegen probe skipped — SKIP_IMAGEGEN_PROBE=1", { model });
    return { ok: true, model, durationMs: 0, enforcement, reason: "skipped: SKIP_IMAGEGEN_PROBE=1" };
  }

  if (!apiKey) {
    log.warn("imagegen probe skipped — no OpenRouter key configured", { model });
    return { ok: true, model, durationMs: 0, enforcement, reason: "skipped: no api key configured" };
  }

  log.info("imagegen probe starting", { model, timeout_ms: timeoutMs, enforcement });
  const outcome = await probe({ apiKey, model, timeoutMs, fetchImpl });
  if (outcome.ok) {
    log.info("imagegen probe ok", {
      model: outcome.model,
      duration_ms: outcome.durationMs,
      bytes_received: outcome.bytesReceived,
    });
  } else {
    log.error("imagegen probe failed", {
      model: outcome.model,
      duration_ms: outcome.durationMs,
      bytes_received: outcome.bytesReceived,
      reason: outcome.reason,
      enforcement,
    });
  }
  return { ...outcome, enforcement };
}
