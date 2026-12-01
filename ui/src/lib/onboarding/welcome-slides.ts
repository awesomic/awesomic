// Not in the open-source edition. Private source: same path.
// The hosted product's welcome slides (talent, teammates, cloud computers, apps) are not in this
// edition; these are neutral ones. The overview's composer shows the agent only (TALENT_MODE_AVAILABLE).
export type WelcomeSlideId = "overview" | "team" | "models" | "machine" | "memory" | "apps";

export interface WelcomeSlide {
  id: WelcomeSlideId;
  title: string;
  body: string;
  link?: string;
}

export const WELCOME_SLIDES: readonly WelcomeSlide[] = [
  {
    id: "overview",
    title: "Hand off any task",
    body: "Design, development, content and more. Give it to an AI agent and get finished work back — not just answers.",
  },
  {
    id: "models",
    title: "Start fast with top AI models",
    body: "Pick Claude or Codex, and write your own prompt.",
  },
  {
    id: "memory",
    title: "Bring your memory with you",
    body: "Already taught ChatGPT or Claude about you? Paste it in once, and every new task starts knowing your preferences.",
    link: "Import your memory",
  },
];
