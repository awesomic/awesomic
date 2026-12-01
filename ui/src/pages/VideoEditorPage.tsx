// Not in the open-source edition. Private source: same path.
// The timeline editor is licensed; the chat's video view renders nothing in its place.

/** Hidden props type: only the fields core callers pass (the editions guide, rule 3). */
interface VideoEditorPageProps {
  projectId?: string;
  // biome-ignore lint/suspicious/noExplicitAny: hidden type, see editions.md rule 3
  canLeaveCanonicalRef?: any;
  // biome-ignore lint/suspicious/noExplicitAny: hidden type, see editions.md rule 3
  agentDisplayStatus?: any;
}

export function VideoEditorPage(_props: VideoEditorPageProps = {}): null {
  return null;
}
