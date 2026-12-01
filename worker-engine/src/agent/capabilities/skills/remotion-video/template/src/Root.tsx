import { Composition, registerRoot } from "remotion";
import { Demo } from "./Demo";

export function RemotionRoot() {
  return (
    <Composition
      id="Demo"
      component={Demo}
      durationInFrames={90}
      fps={30}
      width={1280}
      height={720}
      defaultProps={{}}
    />
  );
}

registerRoot(RemotionRoot);
