export interface ExploreCardWire {
  type: "made" | "agent" | "skill" | "prompt" | "app";
  ref: string;
  title: string;
  subtitle: string | null;
  preview: {
    kind: "image" | "video" | "logo" | "none";
    url: string | null;
    poster: string | null;
  };
  author: {
    id: string;
    display_name: string;
    avatar_url: string | null;
    profile_url: string | null;
  } | null;
  author_private: boolean;
  models: string[];
  href: string;
}
