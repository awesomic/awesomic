import { HugeiconsIcon, type IconSvgElement } from "@hugeicons/react";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ChevronUpIcon,
  PanelLeftIcon,
  SearchIcon,
  XIcon,
} from "lucide-react";
import type { ComponentProps } from "react";
import {
  ArrowDown01Icon,
  ArrowRight01Icon,
  ArrowUp01Icon,
  Cancel01Icon,
  Search01Icon,
  SidebarLeftIcon,
  Tick02Icon,
  UnfoldMoreIcon,
} from "../maia/hugeicons";
import { useDesignStyle } from "./style-scope";

const REGISTRY = {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ChevronUpIcon,
  PanelLeftIcon,
  SearchIcon,
  XIcon,
} as const;

type IconName = keyof typeof REGISTRY;

/** The Hugeicons a primitive may name, as shadcn's registry writes them. */
const HUGEICONS: Record<string, IconSvgElement> = {
  ArrowDown01Icon,
  ArrowRight01Icon,
  ArrowUp01Icon,
  Cancel01Icon,
  SearchIcon: Search01Icon,
  Tick02Icon,
  UnfoldMoreIcon,
};

/** A primitive that names only its Lucide icon still draws Hugeicons under Maia. */
const HUGEICONS_FOR_LUCIDE: Record<IconName, IconSvgElement> = {
  CheckIcon: Tick02Icon,
  ChevronDownIcon: ArrowDown01Icon,
  ChevronRightIcon: ArrowRight01Icon,
  ChevronUpIcon: ArrowUp01Icon,
  PanelLeftIcon: SidebarLeftIcon,
  SearchIcon: Search01Icon,
  XIcon: Cancel01Icon,
};

type Props = ComponentProps<"svg"> & {
  lucide: IconName;
  tabler?: string;
  hugeicons?: string;
  phosphor?: string;
  remixicon?: string;
};

export function IconPlaceholder({ lucide, tabler: _t, hugeicons, phosphor: _p, remixicon: _r, ...rest }: Props) {
  const style = useDesignStyle();
  if (style === "maia") {
    const icon = (hugeicons && HUGEICONS[hugeicons]) || HUGEICONS_FOR_LUCIDE[lucide];
    return <HugeiconsIcon icon={icon} strokeWidth={2} className={rest.className} aria-hidden="true" />;
  }
  const Icon = REGISTRY[lucide];
  return <Icon {...rest} />;
}
