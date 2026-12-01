/**
 * linkedom ships no `checked` accessor on the input prototype, and Radix's Switch and Checkbox
 * read its descriptor when they mirror state onto their hidden input. Call this after building a
 * linkedom window, before rendering any component that uses those primitives.
 */
export function installInputCheckedPolyfill(window: { HTMLInputElement: { prototype: object } }) {
  const proto = window.HTMLInputElement.prototype;
  if (Object.getOwnPropertyDescriptor(proto, "checked")) return;
  Object.defineProperty(proto, "checked", {
    configurable: true,
    get(this: HTMLInputElement) {
      return this.getAttribute("checked") !== null;
    },
    set(this: HTMLInputElement, value: boolean) {
      if (value) this.setAttribute("checked", "");
      else this.removeAttribute("checked");
    },
  });
}
