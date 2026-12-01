import { AbsoluteFill, interpolate, spring, useCurrentFrame, useVideoConfig } from "remotion";

export function Demo() {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const enter = spring({ frame, fps, config: { damping: 18, stiffness: 110 } });
  const sweep = interpolate(frame, [0, 90], [-35, 110], { extrapolateRight: "clamp" });
  const glow = interpolate(frame, [0, 45, 90], [0.35, 0.75, 0.35]);

  return (
    <AbsoluteFill
      style={{
        background: "linear-gradient(135deg, #101820 0%, #182c3a 42%, #f4b860 100%)",
        color: "white",
        fontFamily: "Inter, Arial, sans-serif",
        overflow: "hidden",
      }}
    >
      <div
        style={{
          position: "absolute",
          inset: 0,
          background: `radial-gradient(circle at ${sweep}% 35%, rgba(255,255,255,${glow}) 0, transparent 24%)`,
        }}
      />
      <div
        style={{
          position: "absolute",
          left: 92,
          right: 92,
          top: 116,
          transform: `translateY(${interpolate(enter, [0, 1], [28, 0])}px)`,
          opacity: enter,
        }}
      >
        <div style={{ fontSize: 34, letterSpacing: 0, color: "#f8d78d", fontWeight: 700 }}>Video Studio</div>
        <div style={{ marginTop: 22, fontSize: 84, lineHeight: 0.92, fontWeight: 800, letterSpacing: 0 }}>
          Project content,
          <br />
          rendered as motion.
        </div>
        <div style={{ marginTop: 34, fontSize: 28, lineHeight: 1.35, width: 760, color: "rgba(255,255,255,0.82)" }}>
          A gated workspace app turns brand assets, copy, and product screens into local MP4 artifacts.
        </div>
      </div>
      <div
        style={{
          position: "absolute",
          left: 96,
          bottom: 86,
          width: 880,
          height: 16,
          borderRadius: 16,
          background: "rgba(255,255,255,0.22)",
          overflow: "hidden",
        }}
      >
        <div
          style={{
            width: `${interpolate(frame, [0, 90], [8, 100], { extrapolateRight: "clamp" })}%`,
            height: "100%",
            background: "#f8d78d",
          }}
        />
      </div>
    </AbsoluteFill>
  );
}
