import { useSyncExternalStore } from "react";
import { create } from "zustand";

/**
 * Whether Video Studio is on: the standalone pages (`/video-studio`, `/video-studio/new`,
 * `/video-studio/:id`, `/video-studio/:id/edit`) and the chat's Video view (button, "Open
 * timeline", handoff cards, `?view=video`), plus their Explore and command-palette entries.
 *
 * Admins flip it in Admin -> Infra. The server sends it on the signed-in user (`GET /auth/me`),
 * so it costs no extra request, and the auth store feeds it here. Anything but an explicit
 * `true` is off: before the first answer, after a failed read, signed out. A change reaches an
 * open app on its next page load.
 */
interface VideoStudioAvailabilityState {
  /** What the server last said for the signed-in user. */
  server: boolean;
  /** A test's override of `server`; `null` follows the server. */
  override: boolean | null;
}

const useAvailabilityStore = create<VideoStudioAvailabilityState>()(() => ({ server: false, override: null }));

/** The auth store calls this with every user it holds, `undefined` when none or not sent. */
export function setVideoStudioEnabledFromServer(value: boolean | undefined): void {
  const server = value === true;
  if (useAvailabilityStore.getState().server !== server) useAvailabilityStore.setState({ server });
}

/**
 * For hooks and components: re-renders when the answer changes. Server renders read the same
 * snapshot as the client, so a test's override reaches `renderToStaticMarkup` too.
 */
export function useVideoStudioEnabled(): boolean {
  return useSyncExternalStore(useAvailabilityStore.subscribe, isVideoStudioEnabled, isVideoStudioEnabled);
}

/** For code outside React (route parsing); components use `useVideoStudioEnabled`. */
export function isVideoStudioEnabled(): boolean {
  const { override, server } = useAvailabilityStore.getState();
  return override ?? server;
}

/** Tests of the video views switch them on for one file and restore the default after. */
export function setVideoStudioEnabledForTests(value: boolean | null): void {
  useAvailabilityStore.setState({ override: value });
}
