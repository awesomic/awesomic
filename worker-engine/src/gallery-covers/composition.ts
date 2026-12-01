import { posix } from "node:path";
import { ValidationError } from "@/shared/index.ts";

export function parseGalleryCoverEntryPath(raw: string): string {
  if (
    !raw ||
    raw.length > 512 ||
    raw.includes("\0") ||
    raw.includes("\\") ||
    posix.isAbsolute(raw) ||
    posix.normalize(raw) !== raw ||
    raw.split("/").some((segment) => !segment || segment === "." || segment === "..") ||
    !/\.html?$/i.test(raw)
  ) {
    throw new ValidationError("Invalid gallery cover entry path");
  }
  return raw;
}

/** Repository-owned composition copied into the isolated render project. */
export function buildGalleryCoverCompositionSource(entryPath: string): string {
  parseGalleryCoverEntryPath(entryPath);
  return `import React from "react";
import {AbsoluteFill, Composition, Img, interpolate, registerRoot, spring, staticFile, useCurrentFrame, useVideoConfig} from "remotion";

const GalleryCover = () => {
  const frame = useCurrentFrame();
  const {fps} = useVideoConfig();
  const settle = spring({frame, fps, config: {damping: 22, stiffness: 105, mass: 0.8}});
  const scale = interpolate(settle, [0, 1], [1.035, 1]);
  const scroll = interpolate(frame, [24, 143], [0, -1080], {extrapolateLeft: "clamp", extrapolateRight: "clamp"});
  return <AbsoluteFill style={{backgroundColor: "#f7f7f8", overflow: "hidden"}}>
    <div style={{width: "100%", height: 1620, transform: \`translateY(\${scroll}px) scale(\${scale})\`, transformOrigin: "50% 16%", backgroundColor: "#f7f7f8"}}>
      <Img src={staticFile("capture.png")} style={{display: "block", width: "100%", height: "100%"}} />
    </div>
  </AbsoluteFill>;
};

export const RemotionRoot = () => <Composition id="GalleryCover" component={GalleryCover} durationInFrames={144} fps={24} width={960} height={540} />;
registerRoot(RemotionRoot);
`;
}
