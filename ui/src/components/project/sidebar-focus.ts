// A single click on a chat/project selects it and hands focus to the page
// heading. A double-click ALSO fires those clicks before it opens the inline
// rename field, so the deferred hand-off must not blur the freshly focused
// rename input — skip it whenever a text field is already focused.
export function shouldKeepEditingFocus(active: Element | null): boolean {
  if (!active) return false;
  if (active.tagName === "INPUT" || active.tagName === "TEXTAREA") return true;
  const editable = active.getAttribute("contenteditable");
  return editable === "true" || editable === "";
}
