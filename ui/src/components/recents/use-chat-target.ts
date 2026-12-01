import { useEffect, useRef } from "react";
import { useLocation } from "react-router-dom";
/** A Needs-you deep link points at a real row in the full conversation. */
export function useChatTarget(ready: unknown, loadEarlier?: () => void, hasEarlier = false) {
  const { search, pathname } = useLocation();
  const positioned = useRef("");
  useEffect(() => {
    if (!ready) return;
    const params = new URLSearchParams(search),
      message = params.get("message"),
      question = params.get("question"),
      id = message ?? question;
    if (!id) return;
    const key = `${pathname}:${search}`;
    if (positioned.current === key) return;
    const attribute = message ? "data-message-id" : "data-question-id";
    const element = Array.from(document.querySelectorAll(`[${attribute}]`)).find(
      (node) => node.getAttribute(attribute) === id,
    );
    if (element) {
      element.scrollIntoView({ block: "center" });
      positioned.current = key;
    } else if (hasEarlier) loadEarlier?.();
  }, [ready, loadEarlier, hasEarlier, pathname, search]);
}
