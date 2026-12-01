import type { IconSvgElement } from "@hugeicons/react";
import { AppWindow, Globe, LayoutGrid, type LucideIcon, Package, Presentation } from "lucide-react";
import {
  BrowserIcon,
  DashboardSquare01Icon,
  Globe02Icon,
  PackageIcon,
  PresentationBarChart01Icon,
} from "@/components/maia/hugeicons";

/** One badge above the /new composer: picking it fills the prompt with `prompt`. */
export interface NewTaskStarter {
  id: string;
  /** Talent badges only: the task type a pick pins on the brief. */
  taskTypeId?: string;
  label: string;
  prompt: string;
  Icon: LucideIcon;
  /** The same icon from Hugeicons, drawn where the page renders in Maia. */
  hugeicon?: IconSvgElement;
}

/** Agent-mode starters, unchanged from when they lived in `NewTaskPage`. */
export const AGENT_STARTERS: readonly NewTaskStarter[] = [
  {
    id: "landing-page",
    label: "Landing page",
    prompt:
      "I want to make a landing page.\n- What it is for (product/service): \n- Target audience: \n- Key sections and content: \n- Style / brand references: ",
    Icon: AppWindow,
    hugeicon: BrowserIcon,
  },
  {
    id: "pitch-deck",
    label: "Pitch deck",
    prompt:
      "I want to make a pitch deck.\n- Company, product, and stage: \n- Audience and goal of the deck: \n- Key story, metrics, and proof: \n- Visual style / brand references: ",
    Icon: Presentation,
    hugeicon: PresentationBarChart01Icon,
  },
  {
    id: "dashboard",
    label: "Dashboard",
    prompt:
      "I want to make a dashboard.\n- Who will use it: \n- Main metrics and data: \n- Important views and actions: \n- Style / product references: ",
    Icon: LayoutGrid,
    hugeicon: DashboardSquare01Icon,
  },
  {
    id: "website",
    label: "Website",
    prompt:
      "I want to make a website.\n- Business or project: \n- Target audience and primary goal: \n- Pages, sections, and content: \n- Style / brand references: ",
    Icon: Globe,
    hugeicon: Globe02Icon,
  },
  {
    id: "product-page",
    label: "Product page",
    prompt:
      "I want to make a product page.\n- Product and core value: \n- Target customer: \n- Features, proof, and call to action: \n- Style / brand references: ",
    Icon: Package,
    hugeicon: PackageIcon,
  },
];
