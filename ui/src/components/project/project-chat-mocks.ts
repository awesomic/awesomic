import { TASK_DISPLAY_STATUS, type TaskDisplayStatus } from "../../lib/status";
import type { Task } from "../../stores/task-store";

interface PadMockChatsOptions {
  dev?: boolean;
}

// TEMP UI-eval mock: when the real backlog has too few chats to stress-test
// the search + scrolling UX in local dev, pad with deterministic fakes. Remove
// the padMockChats() call once the dev DB has real volume.
const MOCK_TITLES = [
  "Hero section iteration",
  "Pricing page revamp",
  "Marketing landing draft",
  "About us page polish",
  "Feature comparison table",
  "Testimonials grid",
  "Footer redesign",
  "Mobile nav prototype",
  "Onboarding flow v2",
  "404 page concept",
  "Blog index layout",
  "Case study template",
  "Email signup CTA",
  "Dark mode pass",
  "Investor deck cover",
  "Sales deck redesign",
  "Roadmap timeline",
  "Customer logos band",
  "Integration grid",
  "Product gallery",
  "FAQ accordion",
  "Pricing toggle annual/monthly",
  "Sticky CTA bar",
  "Demo modal",
  "Newsletter popup",
  "Career page",
  "Press kit page",
  "Trust badges row",
  "Comparison chart",
  "Empty-state illustrations",
];

const MOCK_STATUSES: TaskDisplayStatus[] = [
  TASK_DISPLAY_STATUS.COMPLETED,
  TASK_DISPLAY_STATUS.COMPLETED,
  TASK_DISPLAY_STATUS.COMPLETED,
  TASK_DISPLAY_STATUS.RUNNING,
  TASK_DISPLAY_STATUS.FAILED,
  TASK_DISPLAY_STATUS.WAITING_REVIEW,
];

export function padMockChats(real: readonly Task[], options: PadMockChatsOptions = {}): readonly Task[] {
  const dev = options.dev ?? import.meta.env.DEV;
  if (!dev || real.length >= 5) return real;

  const now = Date.now();
  const fakes: Task[] = MOCK_TITLES.map((title, i) => {
    const status = MOCK_STATUSES[i % MOCK_STATUSES.length] ?? TASK_DISPLAY_STATUS.COMPLETED;
    return {
      id: `mock-chat-${i + 1}`,
      title,
      brief: title,
      role: "auto",
      runId: `mock-chat-${i + 1}-run`,
      artifactRunId: `mock-chat-${i + 1}-run`,
      status,
      createdAt: new Date(now - (i + 1) * 60 * 60 * 1000).toISOString(),
      lastActivityAt: new Date(now - i * 30 * 60 * 1000).toISOString(),
      artifactPhase: null,
      commentRunId: null,
      creatorName: "Ada",
      createdBy: null,
      hasVariations: false,
      hasMultiPage: false,
      latestRunParentId: null,
      projectId: null,
      participants: [],
    };
  });
  return [...real, ...fakes];
}
