export function buildArtifactUrl(runId: string, phase: string): string {
  return `/api/artifacts/${runId}/${phase}/index.html`;
}
