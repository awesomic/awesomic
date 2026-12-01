import { Navigate, useLocation, useParams } from "react-router-dom";

/**
 * `/showcase/:itemId` is a compat link (old shares, chat Remix references). It opens the
 * trend's detail page, which shows the cover, the story and the file list; the full-screen
 * live page it used to render is no longer public.
 */
export function ShowcasePage() {
  const { itemId } = useParams<{ itemId: string }>();
  const location = useLocation();
  if (!itemId) return <Navigate to="/explore" replace />;
  return <Navigate to={`/explore/p/${encodeURIComponent(itemId)}${location.search}${location.hash}`} replace />;
}
