import { type ProductConversionEventInput, recordProductConversionEvent } from "../api/product-conversion-events";
import { secureUuid } from "../utils/uuid";
import { type DocsTopicId, isDocsTopicId } from "./docs-links";
import { EXPLORE_PATH } from "./new-task-path";
import { STORAGE_KEYS } from "./storage-keys";

const DOCS_REFERRER = "docs";
const DOCS_REFERRER_QUERY = "ref";
const DOCS_TOPIC_QUERY = "topic";
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface DocsAttributionQuery {
  topic: DocsTopicId;
}

export interface DocsAttributionState extends DocsAttributionQuery {
  attributionId: string;
  docsCtaRecorded: boolean;
  firstGenerationAccepted: boolean;
}

type RecordEvent = (input: ProductConversionEventInput) => Promise<void>;

function defaultStorage(): Storage | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

function writeDocsAttribution(storage: Storage, state: DocsAttributionState): boolean {
  try {
    storage.setItem(STORAGE_KEYS.docsConversionAttribution, JSON.stringify(state));
    return true;
  } catch {
    return false;
  }
}

function removeDocsAttribution(storage: Storage): void {
  try {
    storage.removeItem(STORAGE_KEYS.docsConversionAttribution);
  } catch {
    // Storage can be unavailable in private or embedded contexts.
  }
}

export function parseDocsAttribution(params: URLSearchParams): DocsAttributionQuery | null {
  const topic = params.get(DOCS_TOPIC_QUERY);
  if (params.get(DOCS_REFERRER_QUERY) !== DOCS_REFERRER || !topic || !isDocsTopicId(topic)) return null;
  return { topic };
}

function buildDocsAttributionPath(path: string, params: URLSearchParams): string | null {
  const attribution = parseDocsAttribution(params);
  if (!attribution) return null;
  return `${path}?${new URLSearchParams({
    [DOCS_REFERRER_QUERY]: DOCS_REFERRER,
    [DOCS_TOPIC_QUERY]: attribution.topic,
  }).toString()}`;
}

export function buildDocsAttributionLoginPath(params: URLSearchParams): string | null {
  return buildDocsAttributionPath("/login", params);
}

export function buildDocsAttributionNewTaskPath(params: URLSearchParams): string | null {
  return buildDocsAttributionPath(EXPLORE_PATH, params);
}

export function readDocsAttribution(storage: Storage | null = defaultStorage()): DocsAttributionState | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(STORAGE_KEYS.docsConversionAttribution);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      typeof parsed.attributionId !== "string" ||
      !UUID_PATTERN.test(parsed.attributionId) ||
      typeof parsed.topic !== "string" ||
      !isDocsTopicId(parsed.topic) ||
      typeof parsed.docsCtaRecorded !== "boolean" ||
      typeof parsed.firstGenerationAccepted !== "boolean"
    ) {
      removeDocsAttribution(storage);
      return null;
    }
    return parsed as unknown as DocsAttributionState;
  } catch {
    return null;
  }
}

export function captureDocsAttribution(
  params: URLSearchParams,
  storage: Storage | null = defaultStorage(),
  createId: () => string = secureUuid,
): DocsAttributionState | null {
  const query = parseDocsAttribution(params);
  if (!query || !storage) return null;
  const existing = readDocsAttribution(storage);
  if (existing?.topic === query.topic) return existing;
  const state: DocsAttributionState = {
    attributionId: createId(),
    topic: query.topic,
    docsCtaRecorded: false,
    firstGenerationAccepted: false,
  };
  return writeDocsAttribution(storage, state) ? state : null;
}

export async function recordDocsCtaOpened(
  params: URLSearchParams,
  storage: Storage | null = defaultStorage(),
  recordEvent: RecordEvent = recordProductConversionEvent,
): Promise<void> {
  if (!storage) return;
  const state = captureDocsAttribution(params, storage);
  if (!state || state.docsCtaRecorded) return;
  try {
    await recordEvent({
      eventName: "docs_cta_opened",
      docsTopicId: state.topic,
      attributionId: state.attributionId,
    });
    const current = readDocsAttribution(storage);
    if (current?.attributionId === state.attributionId) {
      writeDocsAttribution(storage, { ...current, docsCtaRecorded: true });
    }
  } catch {
    // Analytics is non-essential and must never block the product flow.
  }
}

export async function recordFirstGenerationFromDocsAttribution(
  storage: Storage | null = defaultStorage(),
  recordEvent: RecordEvent = recordProductConversionEvent,
): Promise<void> {
  if (!storage) return;
  const state = readDocsAttribution(storage);
  if (!state) return;
  const acceptedState = { ...state, firstGenerationAccepted: true };
  writeDocsAttribution(storage, acceptedState);
  try {
    await recordEvent({
      eventName: "first_generation",
      docsTopicId: state.topic,
      attributionId: state.attributionId,
    });
    if (readDocsAttribution(storage)?.attributionId === state.attributionId) {
      removeDocsAttribution(storage);
    }
  } catch {
    // Keep the accepted attribution so a later retry records the same first event.
  }
}
