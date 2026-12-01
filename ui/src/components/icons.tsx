// Icon registry — AGENTS.md § Non-negotiable implementation rules.9. Intentionally lives at components/ root (not grouped).
// All feature icons go through the `icon(d)` / `svgIcon(children)` factory below.

import { useId } from "react";

type IconProps = { className?: string | undefined };

const icon = (d: string) => {
  const Icon = ({ className }: IconProps) => (
    <svg
      width="20"
      height="20"
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path d={d} />
    </svg>
  );
  return Icon;
};

const svgIcon = (children: React.ReactNode) => {
  const Icon = ({ className }: IconProps) => (
    <svg
      width="20"
      height="20"
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      {children}
    </svg>
  );
  return Icon;
};

export const MonitorIcon = svgIcon(
  <>
    <rect x="2" y="3" width="16" height="11" rx="1" />
    <path d="M7 17h6M10 14v3" />
  </>,
);

export const TabletIcon = svgIcon(
  <>
    <rect x="4" y="2" width="12" height="16" rx="1.5" />
    <path d="M10 15h.01" />
  </>,
);

export const PhoneIcon = svgIcon(
  <>
    <rect x="5" y="2" width="10" height="16" rx="1.5" />
    <path d="M10 15h.01" />
  </>,
);

export const StatusCellularIcon = svgIcon(
  <g transform="translate(0.1 3.4) scale(1.1)" fill="currentColor" stroke="none">
    <rect x="0" y="8" width="3" height="4" rx="1" />
    <rect x="5" y="5.5" width="3" height="6.5" rx="1" />
    <rect x="10" y="3" width="3" height="9" rx="1" />
    <rect x="15" y="0" width="3" height="12" rx="1" />
  </g>,
);

export const StatusWifiIcon = svgIcon(
  <g transform="translate(0 2.5) scale(1.25)" fill="currentColor" stroke="none">
    <path d="M8 2.6c2.5 0 4.8 1 6.6 2.6l1.2-1.3C13.7 1.9 11 .8 8 .8S2.3 1.9.2 3.9l1.2 1.3C3.2 3.6 5.5 2.6 8 2.6Z" />
    <path d="M8 6.1c1.6 0 3 .6 4.1 1.6l1.2-1.3C11.9 5.1 10 4.3 8 4.3S4.1 5.1 2.7 6.4l1.2 1.3C5 6.7 6.4 6.1 8 6.1Z" />
    <path d="M8 9.4c.7 0 1.3.2 1.8.7L8 11.9l-1.8-1.8c.5-.5 1.1-.7 1.8-.7Z" />
  </g>,
);

export const StatusBatteryIcon = svgIcon(
  <g transform="translate(0 5.2) scale(0.74)" strokeWidth="1">
    <rect x="0.5" y="0.5" width="23" height="12" rx="3.8" strokeOpacity="0.35" />
    <rect x="2" y="2" width="20" height="9" rx="2.4" fill="currentColor" stroke="none" />
    <path d="M25 4.5a1.8 1.8 0 0 1 0 4" strokeOpacity="0.4" strokeWidth="1.3" />
  </g>,
);

// Filled "AI" sparkle: a large soft-edged star with a small one top-right.
export const AiSparkleIcon = svgIcon(
  <g transform="scale(0.8333)" fill="currentColor" stroke="none">
    <path d="M12 2.5c.55 4.9 4.1 8.45 9 9.5-4.9 1.05-8.45 4.6-9 9.5-.55-4.9-4.1-8.45-9-9.5 4.9-1.05 8.45-4.6 9-9.5z" />
    <path d="M19 1.5c.2 1.6 1.2 2.6 2.8 2.8-1.6.2-2.6 1.2-2.8 2.8-.2-1.6-1.2-2.6-2.8-2.8 1.6-.2 2.6-1.2 2.8-2.8z" />
  </g>,
);

export const CursorIcon = icon("M4 3l10 5-4 1.5-1.5 4L4 3z");

export const ChatBubbleIcon = svgIcon(
  <path d="M3 5a2 2 0 012-2h10a2 2 0 012 2v7a2 2 0 01-2 2H8l-4 3v-3a2 2 0 01-1-1.73V5z" />,
);

export const HandIcon = svgIcon(
  <>
    <path d="M7 9V4.5a1.5 1.5 0 113 0V9" />
    <path d="M10 9V3.5a1.5 1.5 0 113 0V9" />
    <path d="M13 9V5.5a1.5 1.5 0 113 0v6.5a5 5 0 01-5 5h-1a4 4 0 01-3.2-1.6L4 11.5a1.5 1.5 0 012.4-1.8L8 11" />
  </>,
);

export const ArrowDownTrayIcon = svgIcon(
  <>
    <path d="M10 3v10m0 0l-3-3m3 3l3-3" />
    <path d="M3 14v1a2 2 0 002 2h10a2 2 0 002-2v-1" />
  </>,
);

export const ArrowsPointingOutIcon = svgIcon(<path d="M3 7V3h4M13 3h4v4M17 13v4h-4M7 17H3v-4" />);

export const ArrowsPointingInIcon = svgIcon(<path d="M7 3v4H3M13 3v4h4M17 13h-4v4M3 13h4v4" />);

export const ArrowPathIcon = svgIcon(
  <>
    <path d="M16.5 3.5v4h-4" />
    <path d="M3.5 10a6.5 6.5 0 0112.1-3.3" />
    <path d="M3.5 16.5v-4h4" />
    <path d="M16.5 10a6.5 6.5 0 01-12.1 3.3" />
  </>,
);

export const Bars3Icon = svgIcon(<path d="M3 5h14M3 10h14M3 15h14" />);

export const XMarkIcon = icon("M5 5l10 10M15 5L5 15");

export const PlusIcon = icon("M10 4v12M4 10h12");

export const TrashIcon = svgIcon(
  <>
    <path d="M4 6h12M7 6V4h6v2" />
    <path d="M5 6l1 11h8l1-11" />
    <path d="M8 9v5M12 9v5" />
  </>,
);

export const PaperAirplaneIcon = icon("M3 3l14 7-14 7V11l8-1-8-1V3z");

export const SparklesIcon = svgIcon(
  <>
    <path d="M10 2l1.5 4.5L16 8l-4.5 1.5L10 14l-1.5-4.5L4 8l4.5-1.5L10 2z" />
    <path d="M15 12l.75 2.25L18 15l-2.25.75L15 18l-.75-2.25L12 15l2.25-.75L15 12z" />
  </>,
);

export const CheckIcon = icon("M4 10.5l4 4 8-8");

export const ChevronDownIcon = icon("M5 7l5 5 5-5");

export const ChevronRightIcon = icon("M7 5l5 5-5 5");
export const ChevronLeftIcon = icon("M13 5l-5 5 5 5");

export const SearchIcon = svgIcon(
  <>
    <circle cx="8.5" cy="8.5" r="5.5" />
    <path d="M12.5 12.5L17 17" />
  </>,
);

export const ListBulletIcon = svgIcon(
  <>
    <circle cx="4" cy="5" r="1" fill="currentColor" stroke="none" />
    <circle cx="4" cy="10" r="1" fill="currentColor" stroke="none" />
    <circle cx="4" cy="15" r="1" fill="currentColor" stroke="none" />
    <path d="M8 5h9M8 10h9M8 15h9" />
  </>,
);

export const GridIcon = svgIcon(
  <>
    <rect x="2.5" y="2.5" width="4.5" height="4.5" rx="0.5" />
    <rect x="9" y="2.5" width="4.5" height="4.5" rx="0.5" />
    <rect x="2.5" y="9" width="4.5" height="4.5" rx="0.5" />
    <rect x="9" y="9" width="4.5" height="4.5" rx="0.5" />
  </>,
);

export const ClockIcon = svgIcon(
  <>
    <circle cx="10" cy="10" r="8" />
    <path d="M10 6v4l3 2" />
  </>,
);

export const ExclamationTriangleIcon = svgIcon(
  <>
    <path d="M9.13 3.5a1 1 0 011.74 0l6.86 12A1 1 0 0116.86 17H3.14a1 1 0 01-.87-1.5l6.86-12z" />
    <path d="M10 8v3M10 13.5h.01" />
  </>,
);

export const ArrowDownIcon = icon("M10 4v12M6 12l4 4 4-4");
export const ArrowLeftIcon = icon("M16 10H4M8 6l-4 4 4 4");

export const LinkIcon = svgIcon(
  <>
    <path d="M8.5 11.5l3-3" />
    <path d="M11 8a2.83 2.83 0 014 4l-3 3a2.83 2.83 0 01-4 0" />
    <path d="M9 12a2.83 2.83 0 01-4-4l3-3a2.83 2.83 0 014 0" />
  </>,
);

export const ChartBarIcon = svgIcon(<path d="M4 17V11M10 17V5M16 17v-4" strokeLinecap="round" />);

export const FireIcon = svgIcon(
  <>
    <path d="M10 18c-3.87 0-6-2.83-6-6 0-3.5 3-6.5 4-8 .37 1.5 1.5 2.5 3 2.5C12.5 6.5 10 3 10 2c2 1 7 4.5 7 10 0 3.17-2.13 6-7 6z" />
    <path d="M10 18c-1.66 0-3-1.12-3-3 0-1.5 1.5-3 2-4 .5 1 1 1.5 1.5 1.5S12 11.5 12 11c.5.5 1.5 2 1.5 4 0 1.88-1.34 3-3.5 3z" />
  </>,
);

/* ──────────────────── Projects sprint additions (FINAL-PLAN §4.2.4) ──────────────────── */

/* File kinds — 10 icons. Each ~6 LOC via icon(d)/svgIcon. */

export const FolderIcon = icon(
  "M2 5.5A1.5 1.5 0 013.5 4h3.3l1.6 1.6a1 1 0 00.7.3H16.5A1.5 1.5 0 0118 7.4V14.5a1.5 1.5 0 01-1.5 1.5h-13A1.5 1.5 0 012 14.5V5.5z",
);
export const FolderOpenIcon = svgIcon(
  <>
    <path d="M2 6a1.5 1.5 0 011.5-1.5h3l2 2h7.5a1.5 1.5 0 011.5 1.5v1" />
    <path d="M2 8h15.5l-1.7 6.7a1.5 1.5 0 01-1.45 1.13H3.5A1.5 1.5 0 012 14.3V8z" />
  </>,
);
export const FileGenericIcon = svgIcon(
  <>
    <path d="M5 2h6.5L15 5.5V17a1 1 0 01-1 1H5a1 1 0 01-1-1V3a1 1 0 011-1z" />
    <path d="M11 2v4h4" />
  </>,
);
export const FileImageIcon = svgIcon(
  <>
    <path d="M5 2h6.5L15 5.5V17a1 1 0 01-1 1H5a1 1 0 01-1-1V3a1 1 0 011-1z" />
    <path d="M11 2v4h4" />
    <circle cx="8" cy="11" r="1.2" />
    <path d="M6 15l2-2 2 2 3-3 2 2" />
  </>,
);
export const FilePdfIcon = svgIcon(
  <>
    <path d="M5 2h6.5L15 5.5V17a1 1 0 01-1 1H5a1 1 0 01-1-1V3a1 1 0 011-1z" />
    <path d="M11 2v4h4" />
    <path
      d="M6.5 13h1.2c.8 0 1.3-.5 1.3-1.2s-.5-1.3-1.3-1.3H6.5V14M11 10.5V14M11 10.5h1.4c.8 0 1.1.5 1.1 1.2v1c0 .7-.3 1.3-1.1 1.3H11"
      strokeWidth="1"
    />
  </>,
);
export const FileFontIcon = svgIcon(
  <>
    <path d="M5 2h6.5L15 5.5V17a1 1 0 01-1 1H5a1 1 0 01-1-1V3a1 1 0 011-1z" />
    <path d="M11 2v4h4" />
    <path d="M7.5 14l1.5-4 1.5 4M8 12.5h2" strokeWidth="1" />
  </>,
);
export const FileDocIcon = svgIcon(
  <>
    <path d="M5 2h6.5L15 5.5V17a1 1 0 01-1 1H5a1 1 0 01-1-1V3a1 1 0 011-1z" />
    <path d="M11 2v4h4 M6.5 10h6 M6.5 12h6 M6.5 14h4" />
  </>,
);
export const FileVideoIcon = svgIcon(
  <>
    <path d="M5 2h6.5L15 5.5V17a1 1 0 01-1 1H5a1 1 0 01-1-1V3a1 1 0 011-1z" />
    <path d="M11 2v4h4" />
    <path d="M8 11l3.5 2-3.5 2v-4z" />
  </>,
);

export const TextInputIcon = svgIcon(
  <>
    <rect x="3" y="4" width="14" height="12" rx="1.5" />
    <path d="M6 8h8M6 11h5" />
  </>,
);

export const ImageInputIcon = svgIcon(
  <>
    <rect x="3" y="4" width="14" height="12" rx="1.5" />
    <circle cx="8" cy="9" r="1.2" />
    <path d="M5.5 14l3-3 2.2 2.2 1.8-1.8L15 14" />
  </>,
);

export const ImageGenerationIcon = svgIcon(
  <>
    <rect x="3" y="4" width="14" height="12" rx="1.5" />
    <path d="M6 13l2.5-2.5 2 2 1.5-1.5 2 2" />
    <path d="M13.5 5.5l.6 1.4 1.4.6-1.4.6-.6 1.4-.6-1.4-1.4-.6 1.4-.6.6-1.4z" />
  </>,
);

export const VideoGenerationIcon = svgIcon(
  <>
    <rect x="3" y="5" width="11" height="10" rx="1.5" />
    <path d="M14 8l3-2v8l-3-2" />
    <path d="M8 8.5l3 1.5-3 1.5v-3z" />
  </>,
);

export const ClipSequenceIcon = svgIcon(
  <>
    <rect x="3" y="5" width="4" height="10" rx="1" />
    <rect x="8" y="5" width="4" height="10" rx="1" />
    <rect x="13" y="5" width="4" height="10" rx="1" />
  </>,
);

export const PlayIcon = svgIcon(<path d="M7 5l8 5-8 5V5z" fill="currentColor" stroke="none" />);
export const PauseIcon = svgIcon(<path d="M7 5v10M13 5v10" />);
export const SpeakerIcon = svgIcon(
  <>
    <path d="M4 8v4h3l4 3V5L7 8H4z" />
    <path d="M14 8.5a3 3 0 010 3" />
  </>,
);
export const SpeakerMutedIcon = svgIcon(
  <>
    <path d="M4 8v4h3l4 3V5L7 8H4z" />
    <path d="M14 8l3 3M17 8l-3 3" />
  </>,
);
export const FileZipIcon = svgIcon(
  <>
    <path d="M5 2h6.5L15 5.5V17a1 1 0 01-1 1H5a1 1 0 01-1-1V3a1 1 0 011-1z" />
    <path d="M11 2v4h4 M9.5 3v1 M9.5 5v1 M9.5 7v1 M9.5 9v1 M9.5 11h1v3h-1v-3z" />
  </>,
);
export const DesignMdIcon = svgIcon(
  <>
    <path d="M5 2h6.5L15 5.5V17a1 1 0 01-1 1H5a1 1 0 01-1-1V3a1 1 0 011-1z" />
    <path d="M11 2v4h4" />
    <path d="M5 2v16" strokeWidth="2" stroke="currentColor" />
    <path d="M7 11v3 M7 11l1.2 2 1.2-2v3 M11.2 11v3 M11.2 14l1.4-1.5" strokeWidth="1" />
  </>,
);

/* Links / brand — 4 icons. All in currentColor (design-2 §3). */

export const LinkGenericIcon = svgIcon(
  <>
    <path d="M8.5 11.5l3-3" />
    <path d="M12 6l1-1a3 3 0 014.2 4.2L16 10.5" />
    <path d="M8 9.5l-1.2 1.3a3 3 0 104.2 4.2L12.3 13.7" />
  </>,
);
export const PinterestIcon = svgIcon(
  <>
    <circle cx="10" cy="10" r="7.5" />
    <path d="M9 6.5h2.2c1.7 0 2.8 1.1 2.8 2.6 0 1.7-1.2 2.9-2.8 2.9-.9 0-1.5-.4-1.7-.9l-.7 3.4" />
  </>,
);
/** GitHub's mark: a filled glyph, so it opts out of the registry's stroke. */
export const GithubIcon = svgIcon(
  <path
    fill="currentColor"
    stroke="none"
    d="M10 0C4.48 0 0 4.48 0 10c0 4.42 2.87 8.17 6.84 9.5.5.09.68-.22.68-.48 0-.24-.01-.87-.01-1.7-2.78.6-3.37-1.34-3.37-1.34-.45-1.16-1.11-1.47-1.11-1.47-.91-.62.07-.61.07-.61 1 .07 1.53 1.03 1.53 1.03.9 1.52 2.34 1.08 2.91.83.09-.65.35-1.08.63-1.33-2.22-.25-4.55-1.11-4.55-4.95 0-1.09.39-1.99 1.03-2.69-.1-.25-.45-1.27.1-2.65 0 0 .84-.27 2.75 1.02.8-.22 1.65-.33 2.5-.34.85.01 1.71.12 2.51.34 1.9-1.29 2.74-1.02 2.74-1.02.55 1.38.2 2.4.1 2.65.64.7 1.03 1.6 1.03 2.69 0 3.85-2.34 4.7-4.57 4.94.36.31.68.92.68 1.85 0 1.34-.01 2.42-.01 2.75 0 .27.18.58.69.48A10 10 0 0010 0z"
  />,
);
export const FigmaIcon = svgIcon(
  <>
    <path d="M10 2H7a2.5 2.5 0 100 5h3" />
    <path d="M10 7H7a2.5 2.5 0 100 5h3" />
    <path d="M10 12H7a2.5 2.5 0 102.5 2.5V12z" />
    <path d="M10 2h3a2.5 2.5 0 110 5h-3" />
    <circle cx="13" cy="9.5" r="2.5" />
  </>,
);
export const BrowserIcon = svgIcon(
  <>
    <rect x="2.5" y="4" width="15" height="12" rx="1.5" />
    <path d="M2.5 7.5h15" />
    <circle cx="5" cy="5.75" r="0.3" fill="currentColor" />
    <circle cx="6.5" cy="5.75" r="0.3" fill="currentColor" />
    <circle cx="8" cy="5.75" r="0.3" fill="currentColor" />
  </>,
);

/** A Studio view with one tab in its strip — our tab, not a browser window. */
export const OpenInTabIcon = svgIcon(
  <>
    <rect x="2.5" y="4" width="15" height="12" rx="1.5" />
    <path d="M2.5 7.5h15" />
    <path d="M4.5 4.6h4.5v2.9h-4.5z" fill="currentColor" stroke="none" />
  </>,
);

/* Actions — 10 icons. */

export const UploadIcon = svgIcon(
  <>
    <path d="M10 3v10 M6 7l4-4 4 4" />
    <path d="M3 16v1a1 1 0 001 1h12a1 1 0 001-1v-1" />
  </>,
);
export const DownloadIcon = svgIcon(
  <>
    <path d="M10 3v10 M6 9l4 4 4-4" />
    <path d="M3 16v1a1 1 0 001 1h12a1 1 0 001-1v-1" />
  </>,
);
export const DropZoneIcon = svgIcon(
  <>
    <rect x="2.5" y="2.5" width="15" height="15" rx="1.5" strokeDasharray="3 2" />
    <path d="M10 7v6 M7.5 10h5" />
  </>,
);
export const PinToCanvasIcon = svgIcon(
  <>
    <path d="M7 3h6l-1 3 2 2-5 .5-.5 5-2-2L7 6 4 7l3-4z" />
    <path d="M10 10.5L7 15" />
  </>,
);
// Push pin (designer-provided, 24px artwork scaled into the 20px grid).
const PUSH_PIN_PATH =
  "m13 4.20711c0-1.33635 1.6157-2.00561 2.5607-1.06066l5.2929 5.29289c.9449.94495.2757 2.56066-1.0607 2.56066h-.9645c-.2652 0-.5195.1054-.7071.2929l-1.9428 1.9428c-.153.153-.2522.3515-.2828.5657l-.7643 5.3501c-.1748 1.2236-1.6716 1.7225-2.5456.8485l-3.5858-3.5858-4.29289 4.2929c-.39053.3905-1.02369.3905-1.41422 0-.39052-.3905-.39052-1.0237 0-1.4142l4.2929-4.2929-3.58579-3.5858c-.87403-.874-.37512-2.37076.84853-2.54557l.12748.89235-.12748-.89235 5.35007-.7643c.2142-.03059.4127-.12984.5657-.28284l1.9428-1.94281c.1875-.18753.2929-.44189.2929-.7071zm-3.29331 10.08539c.00014.0001.00028.0003.00042.0004s.00027.0003.00041.0004l3.58538 3.5854.6229-4.3602c.0918-.6425.3895-1.238.8485-1.697l1.9428-1.94282c.5073-.5073 1.1776-.81415 1.8878-.86958l-3.604-3.60398c-.0554.71019-.3623 1.38047-.8696 1.88778l-1.9428 1.94281c-.459.45899-1.0545.75673-1.697.84849l-4.36018.6229z";
export const PushPinIcon = svgIcon(
  <g transform="scale(0.8333)" fill="currentColor" stroke="none">
    <path fillRule="evenodd" clipRule="evenodd" d={PUSH_PIN_PATH} />
  </g>,
);
export const PushPinOffIcon = svgIcon(
  <>
    <g transform="scale(0.8333)" fill="currentColor" stroke="none">
      <path fillRule="evenodd" clipRule="evenodd" d={PUSH_PIN_PATH} />
    </g>
    <path d="M3 3l14 14" />
  </>,
);
export const UnpinIcon = svgIcon(
  <>
    <path d="M7 3h6l-1 3 2 2-5 .5-.5 5-2-2L7 6 4 7l3-4z" />
    <path d="M3 3l14 14" />
  </>,
);
export const GroupIcon = svgIcon(
  <>
    <rect x="2.5" y="2.5" width="15" height="15" rx="1.5" strokeDasharray="2 2" />
    <rect x="5" y="5" width="4" height="4" rx="0.5" />
    <rect x="11" y="11" width="4" height="4" rx="0.5" />
  </>,
);
export const UngroupIcon = svgIcon(
  <>
    <rect x="2.5" y="2.5" width="7" height="7" rx="1" />
    <rect x="10.5" y="10.5" width="7" height="7" rx="1" />
  </>,
);
export const ScopeProjectIcon = svgIcon(
  <>
    <rect x="2" y="3" width="16" height="14" rx="1.5" />
    <path d="M2 7h16" />
  </>,
);
export const ScopeFolderIcon = svgIcon(
  <>
    <path d="M2 5.5A1.5 1.5 0 013.5 4h3.3l1.6 1.6a1 1 0 00.7.3H16.5A1.5 1.5 0 0118 7.4V14.5a1.5 1.5 0 01-1.5 1.5h-13A1.5 1.5 0 012 14.5V5.5z" />
    <circle cx="14" cy="11" r="1.2" fill="currentColor" />
  </>,
);
export const ScopeFilesIcon = svgIcon(
  <>
    <path d="M5 4h6l3 3v9a1 1 0 01-1 1H5a1 1 0 01-1-1V5a1 1 0 011-1z" />
    <path d="M11 4v3h3" />
    <path d="M7 2h7l2 2" strokeDasharray="2 1" />
  </>,
);

/* Gallery card actions — 2 icons. */

export const CopyDesignIcon = icon("M5 5h10M5 10h10M5 15h6");
export const LockIcon = svgIcon(
  <>
    <path d="M7 9V6a3 3 0 016 0v3" />
    <path d="M4 9h12a1 1 0 011 1v7a1 1 0 01-1 1H4a1 1 0 01-1-1V10a1 1 0 011-1z" />
  </>,
);

/* Canvas — 3 icons. */

export const MinimapIcon = svgIcon(
  <>
    <rect x="2.5" y="2.5" width="15" height="15" rx="1.5" />
    <rect x="11" y="11" width="5" height="5" rx="0.5" strokeDasharray="1.5 1" />
  </>,
);
export const FitToScreenIcon = svgIcon(<path d="M3 7V3h4 M13 3h4v4 M17 13v4h-4 M7 17H3v-4" />);
export const ZoomResetIcon = svgIcon(
  <>
    <circle cx="8.5" cy="8.5" r="5" />
    <path d="M12 12l4 4" />
    <path d="M8 7v3 M7.5 7.5L8 7" strokeWidth="1" />
  </>,
);

/* Folder ops — 3 icons for the folder 3-dots menu. */

export const MoreHorizontalIcon = svgIcon(
  <>
    <circle cx="5" cy="10" r="1.25" fill="currentColor" stroke="none" />
    <circle cx="10" cy="10" r="1.25" fill="currentColor" stroke="none" />
    <circle cx="15" cy="10" r="1.25" fill="currentColor" stroke="none" />
  </>,
);

export const PencilIcon = svgIcon(
  <>
    <path d="M13 3l4 4-9 9H4v-4l9-9z" />
    <path d="M12 4l4 4" />
  </>,
);

export const CopyIcon = svgIcon(
  <>
    <rect x="4" y="4" width="9" height="9" rx="1" />
    <path d="M7 16a1 1 0 001 1h8a1 1 0 001-1V8a1 1 0 00-1-1" />
  </>,
);

/* Auto-sort — grid icon for the ProjectCanvas tidy button. */

export const GridSortIcon = svgIcon(
  <>
    <rect x="3" y="3" width="6" height="6" rx="0.5" />
    <rect x="11" y="3" width="6" height="6" rx="0.5" />
    <rect x="3" y="11" width="6" height="6" rx="0.5" />
    <rect x="11" y="11" width="6" height="6" rx="0.5" />
  </>,
);

// Duplicate: two overlapping squares ("copy" glyph).
export const DuplicateIcon = svgIcon(
  <>
    <rect x="3" y="7" width="10" height="10" rx="1.5" />
    <path d="M7 7V4.5A1.5 1.5 0 0 1 8.5 3h7A1.5 1.5 0 0 1 17 4.5v7A1.5 1.5 0 0 1 15.5 13H13" />
  </>,
);

// External link — box with an arrow leaving the top-right ("open in new tab").
export const ExternalLinkIcon = svgIcon(
  <>
    <path d="M15 4h3v3" />
    <path d="M18 4l-7 7" />
    <path d="M16 11.5V16a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 4 16V7a1.5 1.5 0 0 1 1.5-1.5H10" />
  </>,
);

// 6-dot grip — filled circles (overrides the stroke default of svgIcon).
// Shared by PresentationSlideArtboard + SectionReorderOverlay so both DnD
// surfaces read as one affordance.
export const DragHandleIcon = svgIcon(
  <>
    <circle cx="6.25" cy="4.375" r="1.375" fill="currentColor" stroke="none" />
    <circle cx="6.25" cy="10" r="1.375" fill="currentColor" stroke="none" />
    <circle cx="6.25" cy="15.625" r="1.375" fill="currentColor" stroke="none" />
    <circle cx="13.75" cy="4.375" r="1.375" fill="currentColor" stroke="none" />
    <circle cx="13.75" cy="10" r="1.375" fill="currentColor" stroke="none" />
    <circle cx="13.75" cy="15.625" r="1.375" fill="currentColor" stroke="none" />
  </>,
);

// ShareMenu / export-format glyphs (Feature 07). Each one is a small,
// recognizable mark; we lean on labels for clarity rather than icon detail.

// Share — arrow tilted up-right out of an open box.
export const ShareIcon = svgIcon(
  <>
    <path d="M4 10v6a2 2 0 002 2h8a2 2 0 002-2v-6" />
    <path d="M10 14V3m0 0L7 6m3-3l3 3" />
  </>,
);

// Archive / .zip — folder-ish box with a slash through it.
export const ArchiveIcon = svgIcon(
  <>
    <rect x="3" y="6" width="14" height="11" rx="1.5" />
    <path d="M3 9h14M10 11v3" />
  </>,
);

// PDF — document with a small "P" mark inside.
export const PdfIcon = svgIcon(
  <>
    <path d="M5 3h7l3 3v11a1 1 0 01-1 1H5a1 1 0 01-1-1V4a1 1 0 011-1z" />
    <path d="M12 3v3h3" />
    <path d="M7 11h2.5a1 1 0 110 2H7v3" />
  </>,
);

// HTML — angle brackets.
export const CodeBracketsIcon = svgIcon(<path d="M7 6L3 10l4 4M13 6l4 4-4 4" />);

// Slide deck — overlapping rectangles.
export const SlideDeckIcon = svgIcon(
  <>
    <rect x="2.5" y="5" width="11" height="8" rx="1" />
    <rect x="6.5" y="9" width="11" height="8" rx="1" />
  </>,
);

const CLAUDE_MARK_PATH =
  "M52.4285 162.873L98.7844 136.879L99.5485 134.602L98.7844 133.334H96.4921L88.7237 132.862L62.2346 132.153L39.3113 131.207L17.0249 130.026L11.4214 128.844L6.2 121.873L6.7094 118.447L11.4214 115.257L18.171 115.847L33.0711 116.911L55.485 118.447L71.6586 119.392L95.728 121.873H99.5485L100.058 120.337L98.7844 119.392L97.7656 118.447L74.5877 102.732L49.4995 86.1905L36.3823 76.62L29.3779 71.7757L25.8121 67.2858L24.2839 57.3608L30.6515 50.2716L39.3113 50.8623L41.4763 51.4531L50.2636 58.1879L68.9842 72.7209L93.4357 90.6804L97.0015 93.6343L98.4374 92.6652L98.6571 91.9801L97.0015 89.2625L83.757 65.2772L69.621 40.8192L63.2534 30.6579L61.5978 24.632C60.9565 22.1032 60.579 20.0111 60.579 17.4246L67.8381 7.49965L71.9133 6.19995L81.7193 7.49965L85.7946 11.0443L91.9074 24.9865L101.714 46.8451L116.996 76.62L121.453 85.4816L123.873 93.6343L124.764 96.1155H126.292V94.6976L127.566 77.9197L129.858 57.3608L132.15 30.8942L132.915 23.4505L136.608 14.4708L143.994 9.62643L149.725 12.344L154.437 19.0788L153.8 23.4505L150.998 41.6463L145.522 70.1215L141.957 89.2625H143.994L146.414 86.7813L156.093 74.0206L172.266 53.698L179.398 45.6635L187.803 36.802L193.152 32.5484H203.34L210.726 43.6549L207.415 55.1159L196.972 68.3492L188.312 79.5739L175.896 96.2095L168.191 109.585L168.882 110.689L170.738 110.53L198.755 104.504L213.91 101.787L231.994 98.7149L240.144 102.496L241.036 106.395L237.852 114.311L218.495 119.037L195.826 123.645L162.07 131.592L161.696 131.893L162.137 132.547L177.36 133.925L183.855 134.279H199.774L229.447 136.524L237.215 141.605L241.8 147.867L241.036 152.711L229.065 158.737L213.019 154.956L175.45 145.977L162.587 142.787H160.805V143.85L171.502 154.366L191.242 172.089L215.82 195.011L217.094 200.682L213.91 205.172L210.599 204.699L188.949 188.394L180.544 181.069L161.696 165.118H160.422V166.772L164.752 173.152L187.803 207.771L188.949 218.405L187.294 221.832L181.308 223.959L174.813 222.777L161.187 203.754L147.305 182.486L136.098 163.345L134.745 164.2L128.075 235.42L125.019 239.082L117.887 241.8L111.902 237.31L108.718 229.984L111.902 215.452L115.722 196.547L118.779 181.541L121.58 162.873L123.291 156.636L123.14 156.219L121.773 156.449L107.699 175.752L86.304 204.699L69.3663 222.777L65.291 224.431L58.2867 220.768L58.9235 214.27L62.8713 208.48L86.304 178.705L100.44 160.155L109.551 149.507L109.462 147.967L108.959 147.924L46.6977 188.512L35.6182 189.93L30.7788 185.44L31.4156 178.115L33.7079 175.752L52.4285 162.873Z";

// Claude brand mark: Anthropic's official 13-spike coral mark (sourced from claude.ai/favicon.svg).
export const ClaudeCodeIcon = ({ className }: IconProps) => (
  <svg width="20" height="20" viewBox="0 0 248 248" className={className} aria-hidden="true">
    <path fill="#D97757" d={CLAUDE_MARK_PATH} />
  </svg>
);

// The same mark in white on a coral disc, for places that show the agent as a round badge.
export const ClaudeBadgeIcon = ({ className }: IconProps) => (
  <svg width="20" height="20" viewBox="0 0 248 248" className={className} aria-hidden="true">
    <circle cx="124" cy="124" r="124" fill="#D97757" />
    <path fill="#FFFFFF" d={CLAUDE_MARK_PATH} transform="translate(124 124) scale(0.62) translate(-124 -124)" />
  </svg>
);

// Codex brand mark: OpenAI's official "flower" with blue→indigo gradient (transparent background).
export const CodexIcon = ({ className }: IconProps) => {
  const rawId = useId();
  const gradId = `codex-grad-${rawId.replace(/[^a-zA-Z0-9]/g, "")}`;
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" className={className} aria-hidden="true">
      <path
        d="M9.064 3.344a4.578 4.578 0 012.285-.312c1 .115 1.891.54 2.673 1.275.01.01.024.017.037.021a.09.09 0 00.043 0 4.55 4.55 0 013.046.275l.047.022.116.057a4.581 4.581 0 012.188 2.399c.209.51.313 1.041.315 1.595a4.24 4.24 0 01-.134 1.223.123.123 0 00.03.115c.594.607.988 1.33 1.183 2.17.289 1.425-.007 2.71-.887 3.854l-.136.166a4.548 4.548 0 01-2.201 1.388.123.123 0 00-.081.076c-.191.551-.383 1.023-.74 1.494-.9 1.187-2.222 1.846-3.711 1.838-1.187-.006-2.239-.44-3.157-1.302a.107.107 0 00-.105-.024c-.388.125-.78.143-1.204.138a4.441 4.441 0 01-1.945-.466 4.544 4.544 0 01-1.61-1.335c-.152-.202-.303-.392-.414-.617a5.81 5.81 0 01-.37-.961 4.582 4.582 0 01-.014-2.298.124.124 0 00.006-.056.085.085 0 00-.027-.048 4.467 4.467 0 01-1.034-1.651 3.896 3.896 0 01-.251-1.192 5.189 5.189 0 01.141-1.6c.337-1.112.982-1.985 1.933-2.618.212-.141.413-.251.601-.33.215-.089.43-.164.646-.227a.098.098 0 00.065-.066 4.51 4.51 0 01.829-1.615 4.535 4.535 0 011.837-1.388zm3.482 10.565a.637.637 0 000 1.272h3.636a.637.637 0 100-1.272h-3.636zM8.462 9.23a.637.637 0 00-1.106.631l1.272 2.224-1.266 2.136a.636.636 0 101.095.649l1.454-2.455a.636.636 0 00.005-.64L8.462 9.23z"
        fill={`url(#${gradId})`}
      />
      <defs>
        <linearGradient id={gradId} gradientUnits="userSpaceOnUse" x1="12" x2="12" y1="3" y2="21">
          <stop stopColor="#B1A7FF" />
          <stop offset="0.5" stopColor="#7A9DFF" />
          <stop offset="1" stopColor="#3941FF" />
        </linearGradient>
      </defs>
    </svg>
  );
};

// Google DeepMind brand mark: Gemini "asterisk" with blue→purple→orange gradient.
export const GoogleDeepMindIcon = ({ className }: IconProps) => {
  const rawId = useId();
  const gradId = `gemini-grad-${rawId.replace(/[^a-zA-Z0-9]/g, "")}`;
  return (
    <svg width="24" height="24" viewBox="0 0 24 24" className={className} aria-hidden="true">
      <path
        d="M11.04 19.32Q12 21.51 12 24q0-2.49.93-4.68.96-2.19 2.58-3.81t3.81-2.55Q21.51 12 24 12q-2.49 0-4.68-.93a12.3 12.3 0 0 1-3.81-2.58 12.3 12.3 0 0 1-2.58-3.81Q12 2.49 12 0q0 2.49-.96 4.68-.93 2.19-2.55 3.81a12.3 12.3 0 0 1-3.81 2.58Q2.49 12 0 12q2.49 0 4.68.96 2.19.93 3.81 2.55t2.55 3.81"
        fill={`url(#${gradId})`}
      />
      <defs>
        <linearGradient id={gradId} x1="3" y1="21" x2="21" y2="3" gradientUnits="userSpaceOnUse">
          <stop stopColor="#076EFF" />
          <stop offset="0.55" stopColor="#A142F4" />
          <stop offset="1" stopColor="#FF6D01" />
        </linearGradient>
      </defs>
    </svg>
  );
};

// SpaceXAI's Grok mark, sourced from Artificial Analysis' provider logo.
export const SpaceXAIIcon = ({ className }: IconProps) => (
  <svg width="24" height="24" viewBox="0 0 48 48" className={className} aria-hidden="true">
    <rect width="48" height="48" fill="#000" />
    <path
      d="M70 10.0229C62.3843 10.6384 32.4553 14.317 11.7013 34.9999H4L4.86047 34.1497C9.20339 29.9903 28.4206 12.3617 70 10V10.0229Z"
      fill="#fff"
    />
    <path
      d="M43.9359 34.9999H37.9007L26.0067 26.4174C27.1031 25.7342 28.206 25.0834 29.312 24.4636L43.9357 34.9999Z"
      fill="#fff"
    />
    <path
      d="M34.2864 35H28.2528L26.4238 33.6802H16.2044C16.9238 33.0469 17.6522 32.4321 18.3881 31.8354H23.8623L21.0292 29.7927C22.0416 29.0458 23.0653 28.3304 24.0979 27.6451L34.2864 35Z"
      fill="#fff"
    />
    <path
      d="M12.3275 19.1746L16.9799 22.5266C15.8221 23.2025 14.7384 23.8716 13.7267 24.5261L6.29921 19.1717L12.3275 19.1746Z"
      fill="#fff"
    />
  </svg>
);

// Z AI's GLM mark, sourced from Artificial Analysis' provider logo.
export const ZAIIcon = ({ className }: IconProps) => (
  <svg width="24" height="24" viewBox="0 0 30 30" className={className} aria-hidden="true">
    <path
      d="M24.51 28.51H5.49c-2.21 0-4-1.79-4-4V5.49c0-2.21 1.79-4 4-4h19.03c2.21 0 4 1.79 4 4v19.03c0 2.2-1.79 3.99-4 3.99Z"
      fill="#2D2D2D"
      stroke="#fff"
      strokeWidth="0.63"
    />
    <path d="m15.47 7.1-1.3 1.85c-.2.29-.54.47-.9.47h-7.1V7.09l9.3.01Z" fill="#fff" />
    <path d="M24.3 7.1 13.14 22.91H5.7L16.86 7.1H24.3Z" fill="#fff" />
    <path d="m14.53 22.91 1.31-1.86c.2-.29.54-.47.9-.47h7.09v2.33h-9.3Z" fill="#fff" />
  </svg>
);

// Google Chrome brand mark (geometry from the Iconify `logos:chrome` set): the browser the agent drives, shown on browse_url rows.
export const ChromeIcon = ({ className }: IconProps) => (
  <svg width="20" height="20" viewBox="0 0 256 256" className={className} aria-hidden="true">
    <path
      fill="#fff"
      d="M128.003 199.216c39.335 0 71.221-31.888 71.221-71.223S167.338 56.77 128.003 56.77S56.78 88.658 56.78 127.993s31.887 71.223 71.222 71.223"
    />
    <path
      fill="#229342"
      d="M35.89 92.997Q27.92 79.192 17.154 64.02a127.98 127.98 0 0 0 110.857 191.981q17.671-24.785 23.996-35.74q12.148-21.042 31.423-60.251v-.015a63.993 63.993 0 0 1-110.857.017Q46.395 111.19 35.89 92.998"
    />
    <path
      fill="#fbc116"
      d="M128.008 255.996A127.97 127.97 0 0 0 256 127.997A128 128 0 0 0 238.837 64q-36.372-3.585-53.686-3.585q-19.632 0-57.152 3.585l-.014.01a63.99 63.99 0 0 1 55.444 31.987a63.99 63.99 0 0 1-.001 64.01z"
    />
    <path
      fill="#1a73e8"
      d="M128.003 178.677c27.984 0 50.669-22.685 50.669-50.67s-22.685-50.67-50.67-50.67c-27.983 0-50.669 22.686-50.669 50.67s22.686 50.67 50.67 50.67"
    />
    <path
      fill="#e33b2e"
      d="M128.003 64.004H238.84a127.973 127.973 0 0 0-221.685.015l55.419 95.99l.015.008a63.993 63.993 0 0 1 55.415-96.014z"
    />
  </svg>
);

// OpenAI brand mark: official "flower" filled solid (used for image-model rows, distinct from Codex gradient).
export const OpenAIBrandIcon = ({ className }: IconProps) => (
  <svg width="24" height="24" viewBox="0 0 24 24" className={className} aria-hidden="true">
    <path
      fill="#111827"
      d="M22.282 9.821a6 6 0 0 0-.516-4.91 6.05 6.05 0 0 0-6.51-2.9A6.065 6.065 0 0 0 4.981 4.18a6 6 0 0 0-3.998 2.9 6.05 6.05 0 0 0 .743 7.097 5.98 5.98 0 0 0 .51 4.911 6.05 6.05 0 0 0 6.515 2.9A6 6 0 0 0 13.26 24a6.06 6.06 0 0 0 5.772-4.206 6 6 0 0 0 3.997-2.9 6.06 6.06 0 0 0-.747-7.073M13.26 22.43a4.48 4.48 0 0 1-2.876-1.04l.141-.081 4.779-2.758a.8.8 0 0 0 .392-.681v-6.737l2.02 1.168a.07.07 0 0 1 .038.052v5.583a4.504 4.504 0 0 1-4.494 4.494M3.6 18.304a4.47 4.47 0 0 1-.535-3.014l.142.085 4.783 2.759a.77.77 0 0 0 .78 0l5.843-3.369v2.332a.08.08 0 0 1-.033.062L9.74 19.95a4.5 4.5 0 0 1-6.14-1.646M2.34 7.896a4.5 4.5 0 0 1 2.366-1.973V11.6a.77.77 0 0 0 .388.677l5.815 3.354-2.02 1.168a.08.08 0 0 1-.071 0l-4.83-2.786A4.504 4.504 0 0 1 2.34 7.872zm16.597 3.855l-5.833-3.387L15.119 7.2a.08.08 0 0 1 .071 0l4.83 2.791a4.494 4.494 0 0 1-.676 8.105v-5.678a.79.79 0 0 0-.407-.667m2.01-3.023l-.141-.085-4.774-2.782a.78.78 0 0 0-.785 0L9.409 9.23V6.897a.07.07 0 0 1 .028-.061l4.83-2.787a4.5 4.5 0 0 1 6.68 4.66zM8.307 12.863l-2.02-1.164a.08.08 0 0 1-.038-.057V6.075a4.5 4.5 0 0 1 7.375-3.453l-.142.08L8.704 5.46a.8.8 0 0 0-.393.681zm1.097-2.365 2.602-1.5 2.607 1.5v3l-2.597 1.5-2.607-1.5z"
    />
  </svg>
);

// Cursor cube mark sourced from Simple Icons (CC0): https://simpleicons.org/?q=cursor
export const CursorBrandIcon = ({ className }: IconProps) => (
  <svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor" className={className} aria-hidden="true">
    <path d="M11.503.131 1.891 5.678a.84.84 0 0 0-.42.726v11.188c0 .3.162.575.42.724l9.609 5.55a1 1 0 0 0 .998 0l9.61-5.55a.84.84 0 0 0 .42-.724V6.404a.84.84 0 0 0-.42-.726L12.497.131a1.01 1.01 0 0 0-.996 0M2.657 6.338h18.55c.263 0 .43.287.297.515L12.23 22.918c-.062.107-.229.064-.229-.06V12.335a.59.59 0 0 0-.295-.51l-9.11-5.257c-.109-.063-.064-.23.061-.23" />
  </svg>
);

// Model Context Protocol mark sourced from Simple Icons (CC0): https://simpleicons.org/?q=modelcontextprotocol
export const McpIcon = ({ className }: IconProps) => (
  <svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor" className={className} aria-hidden="true">
    <path d="M13.85 0a4.16 4.16 0 0 0-2.95 1.217L1.456 10.66a.835.835 0 0 0 0 1.18.835.835 0 0 0 1.18 0l9.442-9.442a2.49 2.49 0 0 1 3.541 0 2.49 2.49 0 0 1 0 3.541L8.59 12.97l-.1.1a.835.835 0 0 0 0 1.18.835.835 0 0 0 1.18 0l.1-.098 7.03-7.034a2.49 2.49 0 0 1 3.542 0l.049.05a2.49 2.49 0 0 1 0 3.54l-8.54 8.54a1.96 1.96 0 0 0 0 2.755l1.753 1.753a.835.835 0 0 0 1.18 0 .835.835 0 0 0 0-1.18l-1.753-1.753a.266.266 0 0 1 0-.394l8.54-8.54a4.185 4.185 0 0 0 0-5.9l-.05-.05a4.16 4.16 0 0 0-2.95-1.218c-.2 0-.401.02-.6.048a4.17 4.17 0 0 0-1.17-3.552A4.16 4.16 0 0 0 13.85 0m0 3.333a.84.84 0 0 0-.59.245L6.275 10.56a4.186 4.186 0 0 0 0 5.902 4.186 4.186 0 0 0 5.902 0L19.16 9.48a.835.835 0 0 0 0-1.18.835.835 0 0 0-1.18 0l-6.985 6.984a2.49 2.49 0 0 1-3.54 0 2.49 2.49 0 0 1 0-3.54l6.983-6.985a.835.835 0 0 0 0-1.18.84.84 0 0 0-.59-.245" />
  </svg>
);

// OpenCode brand mark: the official terminal-block "o" glyph on its dark tile
// (sourced from opencode.ai/favicon.svg; tile rounding matches the Codex tile).
export const OpenCodeIcon = ({ className }: IconProps) => (
  <svg width="20" height="20" viewBox="0 0 512 512" className={className} aria-hidden="true">
    <rect width="512" height="512" rx="96" fill="#131010" />
    <path d="M320 224V352H192V224H320Z" fill="#5A5858" />
    <path fillRule="evenodd" clipRule="evenodd" d="M384 416H128V96H384V416ZM320 160H192V352H320V160Z" fill="#fff" />
  </svg>
);

// Flux brand mark: Black Forest Labs' official "FLUX" glyph (sourced from
// bfl.ai/icon0.svg). viewBox tightened to the glyph bounds; currentColor so it
// adapts to light/dark.
export const FluxIcon = ({ className }: IconProps) => (
  <svg
    width="24"
    height="24"
    viewBox="32 60 196.407 140.291"
    fill="currentColor"
    className={className}
    aria-hidden="true"
  >
    <path d="M172.047 119.966H172.045V149.393L148.793 182.239V199.317H94.7969L94.7959 199.318H73.9072L73.9082 199.317H32L130.27 60.9777L172.047 119.966ZM228.407 199.316H195.431V182.303L172.047 149.393V119.965L228.407 199.316ZM65.1064 182.238H86.0381L130.268 119.966H151.156L106.927 182.238H127.917L172.044 119.966H151.158L130.27 90.5373L65.1064 182.238Z" />
  </svg>
);

// Provider brand marks for the video-model catalog. Google DeepMind + OpenAI
// reuse the image-model marks above; the four below are the video-only providers.
// Official single-path brand glyphs (source: simple-icons.org) on a fixed 24×24
// viewBox so every provider reads at the same size in the composer (size-3.5) and
// the settings tile (size-8). Each is filled with its official brand color.

// ByteDance brand mark (simple-icons "ByteDance"); brand color #3C8CFF.
export const ByteDanceIcon = ({ className }: IconProps) => (
  <svg width="24" height="24" viewBox="0 0 24 24" className={className} aria-hidden="true">
    <path
      fill="#3C8CFF"
      d="M19.8772 1.4685L24 2.5326v18.9426l-4.1228 1.0563V1.4685zm-13.3481 9.428l4.115 1.0641v8.9786l-4.115 1.0642v-11.107zM0 2.572l4.115 1.0642v16.7354L0 21.428V2.572zm17.4553 5.6205v11.107l-4.1228-1.0642V9.2568l4.1228-1.0642z"
    />
  </svg>
);
// Kling / Kuaishou brand mark (simple-icons "Kuaishou"); brand color #FF4906.
export const KlingIcon = ({ className }: IconProps) => (
  <svg width="24" height="24" viewBox="0 0 24 24" className={className} aria-hidden="true">
    <path
      fill="#FF4906"
      d="M18.315 12.264c2.33 0 4.218 1.88 4.218 4.2V19.8c0 2.32-1.888 4.2-4.218 4.2h-6.202a4.218 4.218 0 0 1-4.023-2.938l-3.676 1.833a2.04 2.04 0 0 1-2.731-.903 2.015 2.015 0 0 1-.216-.907v-5.94a2.03 2.03 0 0 1 2.035-2.024 2.044 2.044 0 0 1 .919.218l3.673 1.85a4.218 4.218 0 0 1 4.02-2.925zm-.062 2.162h-6.078c-1.153 0-2.09.921-2.108 2.065v3.247c0 1.148.925 2.081 2.073 2.1h6.113c1.153 0 2.09-.922 2.109-2.065v-3.247a2.104 2.104 0 0 0-2.074-2.1zM4.18 15.72a.554.554 0 0 0-.555.542v3.734a.556.556 0 0 0 .798.496l.01-.004 3.463-1.756V17.51l-3.467-1.73a.557.557 0 0 0-.249-.06zM9.28 0a5.667 5.667 0 0 1 4.98 2.965 4.921 4.921 0 0 1 3.36-1.317c2.714 0 4.913 2.177 4.913 4.863 0 2.686-2.2 4.863-4.912 4.863a4.921 4.921 0 0 1-3.996-2.034 5.651 5.651 0 0 1-4.345 2.034c-3.131 0-5.67-2.546-5.67-5.687C3.61 2.546 6.149 0 9.28 0Zm8.34 3.926c-1.441 0-2.61 1.157-2.61 2.585s1.169 2.585 2.61 2.585c1.443 0 2.612-1.157 2.612-2.585s-1.169-2.585-2.611-2.585zM9.28 2.287a3.395 3.395 0 0 0-3.39 3.4c0 1.877 1.518 3.4 3.39 3.4a3.395 3.395 0 0 0 3.39-3.4c0-1.878-1.518-3.4-3.39-3.4z"
    />
  </svg>
);
// MiniMax / Hailuo brand mark (simple-icons "MiniMax"); brand color #E73562.
export const MiniMaxIcon = ({ className }: IconProps) => (
  <svg width="24" height="24" viewBox="0 0 24 24" className={className} aria-hidden="true">
    <path
      fill="#E73562"
      d="M11.43 3.92a.86.86 0 1 0-1.718 0v14.236a1.999 1.999 0 0 1-3.997 0V9.022a.86.86 0 1 0-1.718 0v3.87a1.999 1.999 0 0 1-3.997 0V11.49a.57.57 0 0 1 1.139 0v1.404a.86.86 0 0 0 1.719 0V9.022a1.999 1.999 0 0 1 3.997 0v9.134a.86.86 0 0 0 1.719 0V3.92a1.998 1.998 0 1 1 3.996 0v11.788a.57.57 0 1 1-1.139 0zm10.572 3.105a2 2 0 0 0-1.999 1.997v7.63a.86.86 0 0 1-1.718 0V3.923a1.999 1.999 0 0 0-3.997 0v16.16a.86.86 0 0 1-1.719 0V18.08a.57.57 0 1 0-1.138 0v2a1.998 1.998 0 0 0 3.996 0V3.92a.86.86 0 0 1 1.719 0v12.73a1.999 1.999 0 0 0 3.996 0V9.023a.86.86 0 1 1 1.72 0v6.686a.57.57 0 0 0 1.138 0V9.022a2 2 0 0 0-1.998-1.997"
    />
  </svg>
);
// Alibaba Cloud brand mark (simple-icons "Alibaba Cloud"); brand color #FF6A00.
export const AlibabaIcon = ({ className }: IconProps) => (
  <svg width="24" height="24" viewBox="0 0 24 24" className={className} aria-hidden="true">
    <path
      fill="#FF6A00"
      d="M3.996 4.517h5.291L8.01 6.324 4.153 7.506a1.668 1.668 0 0 0-1.165 1.601v5.786a1.668 1.668 0 0 0 1.165 1.6l3.857 1.183 1.277 1.807H3.996A3.996 3.996 0 0 1 0 15.487V8.513a3.996 3.996 0 0 1 3.996-3.996m16.008 0h-5.291l1.277 1.807 3.857 1.182c.715.227 1.17.889 1.165 1.601v5.786a1.668 1.668 0 0 1-1.165 1.6l-3.857 1.183-1.277 1.807h5.291A3.996 3.996 0 0 0 24 15.487V8.513a3.996 3.996 0 0 0-3.996-3.996m-4.007 8.345H8.002v-1.804h7.995Z"
    />
  </svg>
);

// Canva-ish — circle inside a rectangle (decorative; we don't use brand marks).
export const CanvaSendIcon = svgIcon(
  <>
    <rect x="2.5" y="3.5" width="15" height="13" rx="2" />
    <circle cx="10" cy="10" r="3" />
  </>,
);

// Desktop-platform marks for the /download page. Same shape contract as the
// provider brand marks above: fixed 24×24 viewBox, single path, currentColor so
// the glyph inherits the surrounding text color in light and dark.
// Apple + Linux are the official single-path brand glyphs (source: simple-icons.org).
// Windows has no simple-icons entry (Microsoft marks were removed upstream), so the
// four-pane logo geometry is authored here.
export const AppleIcon = ({ className }: IconProps) => (
  <svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor" className={className} aria-hidden="true">
    <path d="M12.152 6.896c-.948 0-2.415-1.078-3.96-1.04-2.04.027-3.91 1.183-4.961 3.014-2.117 3.675-.546 9.103 1.519 12.09 1.013 1.454 2.208 3.09 3.792 3.039 1.52-.065 2.09-.987 3.935-.987 1.831 0 2.35.987 3.96.948 1.637-.026 2.676-1.48 3.676-2.948 1.156-1.688 1.636-3.325 1.662-3.415-.039-.013-3.182-1.221-3.22-4.857-.026-3.04 2.48-4.494 2.597-4.559-1.429-2.09-3.623-2.324-4.39-2.376-2-.156-3.675 1.09-4.61 1.09zM15.53 3.83c.843-1.012 1.4-2.427 1.245-3.83-1.207.052-2.662.805-3.532 1.818-.78.896-1.454 2.338-1.273 3.714 1.338.104 2.715-.688 3.559-1.701" />
  </svg>
);

export const WindowsIcon = ({ className }: IconProps) => (
  <svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor" className={className} aria-hidden="true">
    <path d="M0 3.449 9.75 2.1v9.451H0zm10.949-1.5L24 0v11.4H10.949zM0 12.6h9.75v9.451L0 20.699zm10.949 0H24V24l-13.051-1.801z" />
  </svg>
);

export const LinuxIcon = ({ className }: IconProps) => (
  <svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor" className={className} aria-hidden="true">
    <path d="M12.504 0c-.155 0-.315.008-.48.021-4.226.333-3.105 4.807-3.17 6.298-.076 1.092-.3 1.953-1.05 3.02-.885 1.051-2.127 2.75-2.716 4.521-.278.832-.41 1.684-.287 2.489a.424.424 0 00-.11.135c-.26.268-.45.6-.663.839-.199.199-.485.267-.797.4-.313.136-.658.269-.864.68-.09.189-.136.394-.132.602 0 .199.027.4.055.536.058.399.116.728.04.97-.249.68-.28 1.145-.106 1.484.174.334.535.47.94.601.81.2 1.91.135 2.774.6.926.466 1.866.67 2.616.47.526-.116.97-.464 1.208-.946.587-.003 1.23-.269 2.26-.334.699-.058 1.574.267 2.577.2.025.134.063.198.114.333l.003.003c.391.778 1.113 1.132 1.884 1.071.771-.06 1.592-.536 2.257-1.306.631-.765 1.683-1.084 2.378-1.503.348-.199.629-.469.649-.853.023-.4-.2-.811-.714-1.376v-.097l-.003-.003c-.17-.2-.25-.535-.338-.926-.085-.401-.182-.786-.492-1.046h-.003c-.059-.054-.123-.067-.188-.135a.357.357 0 00-.19-.064c.431-1.278.264-2.55-.173-3.694-.533-1.41-1.465-2.638-2.175-3.483-.796-1.005-1.576-1.957-1.56-3.368.026-2.152.236-6.133-3.544-6.139zm.529 3.405h.013c.213 0 .396.062.584.198.19.135.33.332.438.533.105.259.158.459.166.724 0-.02.006-.04.006-.06v.105a.086.086 0 01-.004-.021l-.004-.024a1.807 1.807 0 01-.15.706.953.953 0 01-.213.335.71.71 0 00-.088-.042c-.104-.045-.198-.064-.284-.133a1.312 1.312 0 00-.22-.066c.05-.06.146-.133.183-.198.053-.128.082-.264.088-.402v-.02a1.21 1.21 0 00-.061-.4c-.045-.134-.101-.2-.183-.333-.084-.066-.167-.132-.267-.132h-.016c-.093 0-.176.03-.262.132a.8.8 0 00-.205.334 1.18 1.18 0 00-.09.4v.019c.002.089.008.179.02.267-.193-.067-.438-.135-.607-.202a1.635 1.635 0 01-.018-.2v-.02a1.772 1.772 0 01.15-.768c.082-.22.232-.406.43-.533a.985.985 0 01.594-.2zm-2.962.059h.036c.142 0 .27.048.399.135.146.129.264.288.344.465.09.199.14.4.153.667v.004c.007.134.006.2-.002.266v.08c-.03.007-.056.018-.083.024-.152.055-.274.135-.393.2.012-.09.013-.18.003-.267v-.015c-.012-.133-.04-.2-.082-.333a.613.613 0 00-.166-.267.248.248 0 00-.183-.064h-.021c-.071.006-.13.04-.186.132a.552.552 0 00-.12.27.944.944 0 00-.023.33v.015c.012.135.037.2.08.334.046.134.098.2.166.268.01.009.02.018.034.024-.07.057-.117.07-.176.136a.304.304 0 01-.131.068 2.62 2.62 0 01-.275-.402 1.772 1.772 0 01-.155-.667 1.759 1.759 0 01.08-.668 1.43 1.43 0 01.283-.535c.128-.133.26-.2.418-.2zm1.37 1.706c.332 0 .733.065 1.216.399.293.2.523.269 1.052.468h.003c.255.136.405.266.478.399v-.131a.571.571 0 01.016.47c-.123.31-.516.643-1.063.842v.002c-.268.135-.501.333-.775.465-.276.135-.588.292-1.012.267a1.139 1.139 0 01-.448-.067 3.566 3.566 0 01-.322-.198c-.195-.135-.363-.332-.612-.465v-.005h-.005c-.4-.246-.616-.512-.686-.71-.07-.268-.005-.47.193-.6.224-.135.38-.271.483-.336.104-.074.143-.102.176-.131h.002v-.003c.169-.202.436-.47.839-.601.139-.036.294-.065.466-.065zm2.8 2.142c.358 1.417 1.196 3.475 1.735 4.473.286.534.855 1.659 1.102 3.024.156-.005.33.018.513.064.646-1.671-.546-3.467-1.089-3.966-.22-.2-.232-.335-.123-.335.59.534 1.365 1.572 1.646 2.757.13.535.16 1.104.021 1.67.067.028.135.06.205.067 1.032.534 1.413.938 1.23 1.537v-.043c-.06-.003-.12 0-.18 0h-.016c.151-.467-.182-.825-1.065-1.224-.915-.4-1.646-.336-1.77.465-.008.043-.013.066-.018.135-.068.023-.139.053-.209.064-.43.268-.662.669-.793 1.187-.13.533-.17 1.156-.205 1.869v.003c-.02.334-.17.838-.319 1.35-1.5 1.072-3.58 1.538-5.348.334a2.645 2.645 0 00-.402-.533 1.45 1.45 0 00-.275-.333c.182 0 .338-.03.465-.067a.615.615 0 00.314-.334c.108-.267 0-.697-.345-1.163-.345-.467-.931-.995-1.788-1.521-.63-.4-.986-.87-1.15-1.396-.165-.534-.143-1.085-.015-1.645.245-1.07.873-2.11 1.274-2.763.107-.065.037.135-.408.974-.396.751-1.14 2.497-.122 3.854a8.123 8.123 0 01.647-2.876c.564-1.278 1.743-3.504 1.836-5.268.048.036.217.135.289.202.218.133.38.333.59.465.21.201.477.335.876.335.039.003.075.006.11.006.412 0 .73-.134.997-.268.29-.134.52-.334.74-.4h.005c.467-.135.835-.402 1.044-.7zm2.185 8.958c.037.6.343 1.245.882 1.377.588.134 1.434-.333 1.791-.765l.211-.01c.315-.007.577.01.847.268l.003.003c.208.199.305.53.391.876.085.4.154.78.409 1.066.486.527.645.906.636 1.14l.003-.007v.018l-.003-.012c-.015.262-.185.396-.498.595-.63.401-1.746.712-2.457 1.57-.618.737-1.37 1.14-2.036 1.191-.664.053-1.237-.2-1.574-.898l-.005-.003c-.21-.4-.12-1.025.056-1.69.176-.668.428-1.344.463-1.897.037-.714.076-1.335.195-1.814.12-.465.308-.797.641-.984l.045-.022zm-10.814.049h.01c.053 0 .105.005.157.014.376.055.706.333 1.023.752l.91 1.664.003.003c.243.533.754 1.064 1.189 1.637.434.598.77 1.131.729 1.57v.006c-.057.744-.48 1.148-1.125 1.294-.645.135-1.52.002-2.395-.464-.968-.536-2.118-.469-2.857-.602-.369-.066-.61-.2-.723-.4-.11-.2-.113-.602.123-1.23v-.004l.002-.003c.117-.334.03-.752-.027-1.118-.055-.401-.083-.71.043-.94.16-.334.396-.4.69-.533.294-.135.64-.202.915-.47h.002v-.002c.256-.268.445-.601.668-.838.19-.201.38-.336.663-.336zm7.159-9.074c-.435.201-.945.535-1.488.535-.542 0-.97-.267-1.28-.466-.154-.134-.28-.268-.373-.335-.164-.134-.144-.333-.074-.333.109.016.129.134.199.2.096.066.215.2.36.333.292.2.68.467 1.167.467.485 0 1.053-.267 1.398-.466.195-.135.445-.334.648-.467.156-.136.149-.267.279-.267.128.016.034.134-.147.332a8.097 8.097 0 01-.69.468zm-1.082-1.583V5.64c-.006-.02.013-.042.029-.05.074-.043.18-.027.26.004.063 0 .16.067.15.135-.006.049-.085.066-.135.066-.055 0-.092-.043-.141-.068-.052-.018-.146-.008-.163-.065zm-.551 0c-.02.058-.113.049-.166.066-.047.025-.086.068-.14.068-.05 0-.13-.02-.136-.068-.01-.066.088-.133.15-.133.08-.031.184-.047.259-.005.019.009.036.03.03.05v.02h.003z" />
  </svg>
);

export const AndroidIcon = ({ className }: IconProps) => (
  <svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor" className={className} aria-hidden="true">
    <path d="M17.523 15.3414c-.5511 0-.9993-.4486-.9993-.9997s.4482-.9993.9993-.9993c.5511 0 .9993.4482.9993.9993.0001.5511-.4482.9997-.9993.9997m-11.046 0c-.5511 0-.9993-.4486-.9993-.9997s.4482-.9993.9993-.9993c.5511 0 .9993.4482.9993.9993 0 .5511-.4482.9997-.9993.9997m11.4045-6.02l1.9973-3.4592a.416.416 0 00-.1521-.5676.416.416 0 00-.5676.1521l-2.0223 3.503C15.5902 8.2439 13.8533 7.8508 12 7.8508s-3.5902.3931-5.1367 1.0989L4.841 5.4467a.4161.4161 0 00-.5677-.1521.4157.4157 0 00-.1521.5676l1.9973 3.4592C2.6889 11.1867.3432 14.6589 0 18.761h24c-.3435-4.1021-2.6892-7.5743-6.1185-9.4396" />
  </svg>
);

// Social sign-in brand marks (Google / Facebook / LinkedIn). Multi-color brand
// assets rendered at their official colors on the light auth surface, so they do
// not use the monochrome `currentColor` factory above. External brand colors are
// exempt from the token-only rule (AGENTS.md § Non-negotiable implementation
// rules); each fill names its brand guideline. `aria-hidden` because the button
// already carries the text label ("Continue with Google").
export const GoogleMark = ({ className }: IconProps) => (
  // Google "G" — official four-color brand mark (Google brand guidelines).
  <svg viewBox="0 0 18 18" className={className} aria-hidden="true" focusable="false">
    <path
      fill="#4285F4"
      d="M17.64 9.2c0-.637-.057-1.251-.164-1.84H9v3.481h4.844a4.14 4.14 0 0 1-1.796 2.716v2.259h2.908c1.702-1.567 2.684-3.875 2.684-6.615z"
    />
    <path
      fill="#34A853"
      d="M9 18c2.43 0 4.467-.806 5.956-2.18l-2.908-2.259c-.806.54-1.837.86-3.048.86-2.344 0-4.328-1.584-5.036-3.711H.957v2.332A8.997 8.997 0 0 0 9 18z"
    />
    <path
      fill="#FBBC05"
      d="M3.964 10.71A5.41 5.41 0 0 1 3.682 9c0-.593.102-1.17.282-1.71V4.958H.957A8.996 8.996 0 0 0 0 9c0 1.452.348 2.827.957 4.042l3.007-2.332z"
    />
    <path
      fill="#EA4335"
      d="M9 3.58c1.321 0 2.508.454 3.44 1.345l2.582-2.58C13.463.891 11.426 0 9 0A8.997 8.997 0 0 0 .957 4.958L3.964 7.29C4.672 5.163 6.656 3.58 9 3.58z"
    />
  </svg>
);

export const FacebookMark = ({ className }: IconProps) => (
  // Facebook "f" — brand blue #1877F2 (Facebook brand guidelines).
  <svg viewBox="0 0 24 24" className={className} aria-hidden="true" focusable="false">
    <path
      fill="#1877F2"
      d="M24 12.073c0-6.627-5.373-12-12-12s-12 5.373-12 12c0 5.99 4.388 10.954 10.125 11.854v-8.385H7.078v-3.47h3.047V9.43c0-3.007 1.792-4.669 4.533-4.669 1.312 0 2.686.235 2.686.235v2.953H15.83c-1.491 0-1.956.925-1.956 1.874v2.25h3.328l-.532 3.47h-2.796v8.385C19.612 23.027 24 18.062 24 12.073z"
    />
  </svg>
);

export const LinkedinMark = ({ className }: IconProps) => (
  // LinkedIn "in" — brand blue #0A66C2 (LinkedIn brand guidelines).
  <svg viewBox="0 0 24 24" className={className} aria-hidden="true" focusable="false">
    <path
      fill="#0A66C2"
      d="M20.45 20.45h-3.56v-5.57c0-1.33-.03-3.04-1.85-3.04-1.85 0-2.14 1.45-2.14 2.94v5.67H9.34V9h3.42v1.56h.05c.48-.9 1.64-1.85 3.37-1.85 3.6 0 4.27 2.37 4.27 5.46v6.28zM5.34 7.43a2.06 2.06 0 1 1 0-4.13 2.06 2.06 0 0 1 0 4.13zM7.12 20.45H3.56V9h3.56v11.45zM22.22 0H1.77C.79 0 0 .77 0 1.72v20.55C0 23.23.79 24 1.77 24h20.45c.98 0 1.78-.77 1.78-1.73V1.72C24 .77 23.2 0 22.22 0z"
    />
  </svg>
);

// Filled model marks for the Plans & pricing tiles, after the avatar set in lobehub/lobe-icons (MIT).
// The mono marks are drawn in currentColor, so each tile sets the brand's colour around them.
const monoMark = (paths: readonly string[]) => {
  const Icon = ({ className }: IconProps) => (
    <svg viewBox="0 0 24 24" width="24" height="24" className={className} aria-hidden="true" fill="currentColor">
      {paths.map((d) => (
        <path key={d.slice(0, 24)} d={d} fillRule="evenodd" />
      ))}
    </svg>
  );
  return Icon;
};

export const ClaudeMonoIcon = monoMark([
  "M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z",
]);

export const OpenAIMonoIcon = monoMark([
  "M9.205 8.658v-2.26c0-.19.072-.333.238-.428l4.543-2.616c.619-.357 1.356-.523 2.117-.523 2.854 0 4.662 2.212 4.662 4.566 0 .167 0 .357-.024.547l-4.71-2.759a.797.797 0 00-.856 0l-5.97 3.473zm10.609 8.8V12.06c0-.333-.143-.57-.429-.737l-5.97-3.473 1.95-1.118a.433.433 0 01.476 0l4.543 2.617c1.309.76 2.189 2.378 2.189 3.948 0 1.808-1.07 3.473-2.76 4.163zM7.802 12.703l-1.95-1.142c-.167-.095-.239-.238-.239-.428V5.899c0-2.545 1.95-4.472 4.591-4.472 1 0 1.927.333 2.712.928L8.23 5.067c-.285.166-.428.404-.428.737v6.898zM12 15.128l-2.795-1.57v-3.33L12 8.658l2.795 1.57v3.33L12 15.128zm1.796 7.23c-1 0-1.927-.332-2.712-.927l4.686-2.712c.285-.166.428-.404.428-.737v-6.898l1.974 1.142c.167.095.238.238.238.428v5.233c0 2.545-1.974 4.472-4.614 4.472zm-5.637-5.303l-4.544-2.617c-1.308-.761-2.188-2.378-2.188-3.948A4.482 4.482 0 014.21 6.327v5.423c0 .333.143.571.428.738l5.947 3.449-1.95 1.118a.432.432 0 01-.476 0zm-.262 3.9c-2.688 0-4.662-2.021-4.662-4.519 0-.19.024-.38.047-.57l4.686 2.71c.286.167.571.167.856 0l5.97-3.448v2.26c0 .19-.07.333-.237.428l-4.543 2.616c-.619.357-1.356.523-2.117.523zm5.899 2.83a5.947 5.947 0 005.827-4.756C22.287 18.339 24 15.84 24 13.296c0-1.665-.713-3.282-1.998-4.448.119-.5.19-.999.19-1.498 0-3.401-2.759-5.947-5.946-5.947-.642 0-1.26.095-1.88.31A5.962 5.962 0 0010.205 0a5.947 5.947 0 00-5.827 4.757C1.713 5.447 0 7.945 0 10.49c0 1.666.713 3.283 1.998 4.448-.119.5-.19 1-.19 1.499 0 3.401 2.759 5.946 5.946 5.946.642 0 1.26-.095 1.88-.309a5.96 5.96 0 004.162 1.713z",
]);

export const GrokMonoIcon = monoMark([
  "M9.27 15.29l7.978-5.897c.391-.29.95-.177 1.137.272.98 2.369.542 5.215-1.41 7.169-1.951 1.954-4.667 2.382-7.149 1.406l-2.711 1.257c3.889 2.661 8.611 2.003 11.562-.953 2.341-2.344 3.066-5.539 2.388-8.42l.006.007c-.983-4.232.242-5.924 2.75-9.383.06-.082.12-.164.179-.248l-3.301 3.305v-.01L9.267 15.292M7.623 16.723c-2.792-2.67-2.31-6.801.071-9.184 1.761-1.763 4.647-2.483 7.166-1.425l2.705-1.25a7.808 7.808 0 00-1.829-1A8.975 8.975 0 005.984 5.83c-2.533 2.536-3.33 6.436-1.962 9.764 1.022 2.487-.653 4.246-2.34 6.022-.599.63-1.199 1.259-1.682 1.925l7.62-6.815",
]);

export const AlibabaCloudMonoIcon = monoMark([
  "M14.752 4.64h5.274C22.242 4.64 24 6.475 24 8.691V15.8a3.947 3.947 0 01-3.974 3.975h-5.274l1.299-1.835 3.822-1.222c.688-.23 1.146-.918 1.146-1.605v-5.81c0-.687-.458-1.375-1.146-1.605L16.05 6.475l-1.3-1.835zM2.98 15.111c0 .688.46 1.376 1.147 1.606l3.822 1.146 1.3 1.835H3.974A3.947 3.947 0 010 15.723V8.69c0-2.216 1.758-4.05 3.975-4.05h5.273L7.95 6.474 4.127 7.697c-.688.23-1.146.918-1.146 1.606v5.808z",
  "M16.051 11.213H8.025v1.835h8.026v-1.835z",
]);

export const ZaiMonoIcon = monoMark([
  "M12.105 2L9.927 4.953H.653L2.83 2h9.276zM23.254 19.048L21.078 22h-9.242l2.174-2.952h9.244zM24 2L9.264 22H0L14.736 2H24z",
]);

export const ByteDanceMonoIcon = monoMark([
  "M14.944 18.587l-1.704-.445V10.01l1.824-.462c1-.254 1.84-.461 1.88-.453.032 0 .056 2.235.056 4.972v4.973l-.176-.008c-.104 0-.952-.207-1.88-.446z",
  "M7 16.542c0-2.736.024-4.98.064-4.98.032-.008.872.2 1.88.454l1.816.461-.016 4.05-.024 4.049-1.632.422c-.896.23-1.736.445-1.856.469L7 21.523v-4.98z",
  "M19.24 12.477c0-9.03.008-9.515.144-9.475.072.024.784.207 1.576.406.792.207 1.576.405 1.744.445l.296.08-.016 8.56-.024 8.568-1.624.414c-.888.23-1.728.437-1.856.47l-.24.055v-9.523z",
  "M1 12.509c0-4.678.024-8.505.064-8.505.032 0 .872.207 1.872.454l1.824.461v7.582c0 4.16-.016 7.574-.032 7.574-.024 0-.872.215-1.88.47L1 21.013v-8.505z",
]);

// Codex's gradient cloud with its cut-out prompt (lobehub/lobe-icons, MIT); brand gradient #B1A7FF → #3941FF.
export const CodexColorIcon = ({ className }: IconProps) => {
  const id = `codex-color-${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
  return (
    <svg viewBox="0 0 24 24" width="24" height="24" className={className} aria-hidden="true">
      <path
        d="M8.086.457a6.105 6.105 0 013.046-.415c1.333.153 2.521.72 3.564 1.7a.117.117 0 00.107.029c1.408-.346 2.762-.224 4.061.366l.063.03.154.076c1.357.703 2.33 1.77 2.918 3.198.278.679.418 1.388.421 2.126a5.655 5.655 0 01-.18 1.631.167.167 0 00.04.155 5.982 5.982 0 011.578 2.891c.385 1.901-.01 3.615-1.183 5.14l-.182.22a6.063 6.063 0 01-2.934 1.851.162.162 0 00-.108.102c-.255.736-.511 1.364-.987 1.992-1.199 1.582-2.962 2.462-4.948 2.451-1.583-.008-2.986-.587-4.21-1.736a.145.145 0 00-.14-.032c-.518.167-1.04.191-1.604.185a5.924 5.924 0 01-2.595-.622 6.058 6.058 0 01-2.146-1.781c-.203-.269-.404-.522-.551-.821a7.74 7.74 0 01-.495-1.283 6.11 6.11 0 01-.017-3.064.166.166 0 00.008-.074.115.115 0 00-.037-.064 5.958 5.958 0 01-1.38-2.202 5.196 5.196 0 01-.333-1.589 6.915 6.915 0 01.188-2.132c.45-1.484 1.309-2.648 2.577-3.493.282-.188.55-.334.802-.438.286-.12.573-.22.861-.304a.129.129 0 00.087-.087A6.016 6.016 0 015.635 2.31C6.315 1.464 7.132.846 8.086.457zm-.804 7.85a.848.848 0 00-1.473.842l1.694 2.965-1.688 2.848a.849.849 0 001.46.864l1.94-3.272a.849.849 0 00.007-.854l-1.94-3.393zm5.446 6.24a.849.849 0 000 1.695h4.848a.849.849 0 000-1.696h-4.848z"
        fill={`url(#${id})`}
        fillRule="evenodd"
        clipRule="evenodd"
      />
      <defs>
        <linearGradient id={id} x1="12" x2="12" y1="0" y2="24" gradientUnits="userSpaceOnUse">
          <stop stopColor="#B1A7FF" />
          <stop offset=".5" stopColor="#7A9DFF" />
          <stop offset="1" stopColor="#3941FF" />
        </linearGradient>
      </defs>
    </svg>
  );
};

// Kling AI's colour swirl (lobehub/lobe-icons, MIT); `KlingIcon` above is Kuaishou's parent mark.
export const KlingColorIcon = ({ className }: IconProps) => {
  const raw = useId().replace(/[^a-zA-Z0-9]/g, "");
  const id = (n: number) => `kling-${raw}-${n}`;
  const warm = [
    { offset: ".095", color: "#FFF959" },
    { offset: ".326", color: "#0DF35E" },
    { offset: ".64", color: "#0BF2F9" },
    { offset: "1", color: "#04A6F0" },
  ];
  return (
    <svg viewBox="0 0 24 24" width="24" height="24" className={className} aria-hidden="true">
      <path
        d="M5.412 13.775A23.193 23.193 0 017.41 9.32c3.17-5.492 7.795-8.757 10.33-7.294C12.038-1.266 4.598.944 1.122 6.964A13.378 13.378 0 00.085 9.22c-.259.739.092 1.534.77 1.926l4.557 2.63z"
        fill={`url(#${id(0)})`}
      />
      <path
        d="M18.588 10.164a23.188 23.188 0 01-1.999 4.455c-3.17 5.492-7.795 8.758-10.33 7.294 5.703 3.293 13.143 1.082 16.619-4.938a13.392 13.392 0 001.037-2.255c.259-.738-.092-1.534-.77-1.925l-4.557-2.63z"
        fill={`url(#${id(1)})`}
      />
      <path
        d="M16.59 14.62c3.17-5.492 3.686-11.13 1.15-12.594C15.207.563 10.582 3.83 7.41 9.32c2.074-3.59 5.809-5.315 8.344-3.852 2.534 1.464 2.908 5.56.835 9.151z"
        fill={`url(#${id(2)})`}
      />
      <path
        d="M7.41 9.32c-3.17 5.492-3.686 11.13-1.15 12.593 2.534 1.464 7.159-1.802 10.33-7.294-2.074 3.591-5.809 5.316-8.344 3.852-2.534-1.463-2.908-5.56-.835-9.15z"
        fill={`url(#${id(3)})`}
      />
      <defs>
        <radialGradient
          id={id(0)}
          cx="0"
          cy="0"
          r="1"
          gradientUnits="userSpaceOnUse"
          gradientTransform="matrix(7.47772 -12.51022 17.14368 10.24728 5.173 13.637)"
        >
          {warm.map((stop) => (
            <stop key={stop.offset} offset={stop.offset} stopColor={stop.color} />
          ))}
        </radialGradient>
        <radialGradient
          id={id(1)}
          cx="0"
          cy="0"
          r="1"
          gradientUnits="userSpaceOnUse"
          gradientTransform="rotate(120.868 6.491 10.491) scale(14.5747 19.9728)"
        >
          {warm.map((stop) => (
            <stop key={stop.offset} offset={stop.offset} stopColor={stop.color} />
          ))}
        </radialGradient>
        <linearGradient id={id(2)} x1="15.578" x2="18.062" y1="1.798" y2="9.861" gradientUnits="userSpaceOnUse">
          <stop stopColor="#003EFF" />
          <stop offset="1" stopColor="#0BFFE7" />
        </linearGradient>
        <linearGradient id={id(3)} x1="8.422" x2="5.938" y1="22.142" y2="14.079" gradientUnits="userSpaceOnUse">
          <stop stopColor="#003EFF" />
          <stop offset="1" stopColor="#0BFFE7" />
        </linearGradient>
      </defs>
    </svg>
  );
};

// The rising line of the Plans & pricing "Marketing & growth" card: a filled area under a stroke, in currentColor.
export const GrowthChartIcon = ({ className }: IconProps) => {
  const id = `growth-chart-${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
  const line = "M0 78 C30 74 50 70 80 66 S130 62 160 52 S210 46 240 34 S300 22 360 8";
  return (
    <svg aria-hidden="true" viewBox="0 0 360 90" preserveAspectRatio="none" className={className}>
      <defs>
        <linearGradient id={id} x1="0" x2="0" y1="0" y2="1">
          <stop offset="0" stopColor="currentColor" stopOpacity="0.35" />
          <stop offset="1" stopColor="currentColor" stopOpacity="0" />
        </linearGradient>
      </defs>
      <path d={`${line} L360 90 L0 90 Z`} fill={`url(#${id})`} />
      <path d={line} fill="none" stroke="currentColor" strokeWidth="2" vectorEffect="non-scaling-stroke" />
    </svg>
  );
};
