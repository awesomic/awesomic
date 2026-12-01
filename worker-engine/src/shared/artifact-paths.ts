export const ARTIFACT_PATHS = {
  ROOT_DIR: "artifacts",
  INDEX_HTML: "index.html",
  MANIFEST: "manifest.json",
  IMAGES_DIR: "images",
  VIDEOS_DIR: "videos",
  /** Figma signed/synthetic URL bytes persisted by `persistFigmaAssetsInPhase`. */
  ASSETS_DIR: "assets",
  IMPORTS_DIR: "_imports",
  /** Short-lived paid media results kept for a dropped-response retry (sandbox/proxy/media-request-replay.ts). */
  MEDIA_REQUEST_REPLAY_DIR: ".somic-media-request-replay",
} as const;
