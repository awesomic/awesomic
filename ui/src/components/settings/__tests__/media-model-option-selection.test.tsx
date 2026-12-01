import { afterEach, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, createContext, type ReactNode, useContext } from "react";
import { createRoot, type Root } from "react-dom/client";

// Radix RadioGroup does not mount under linkedom. This stand-in keeps its
// contract — the group owns `value` and reports `onValueChange(item.value)`,
// a disabled item never reports — so the real tiles are what is under test.
const GroupContext = createContext<{ value?: string; onValueChange?: (value: string) => void }>({});
const realUi = await import("@/components/ui");
mock.module("@/components/ui", () => ({
  ...realUi,
  RadioGroup: ({
    children,
    value,
    onValueChange,
  }: {
    children: ReactNode;
    value?: string;
    onValueChange?: (value: string) => void;
  }) => (
    <GroupContext.Provider value={{ ...(value ? { value } : {}), ...(onValueChange ? { onValueChange } : {}) }}>
      <div role="radiogroup">{children}</div>
    </GroupContext.Provider>
  ),
  RadioGroupItem: ({
    id,
    value,
    disabled,
    title,
  }: {
    id: string;
    value: string;
    disabled?: boolean;
    title?: string;
  }) => {
    const group = useContext(GroupContext);
    return (
      <button
        type="button"
        role="radio"
        id={id}
        value={value}
        disabled={disabled}
        title={title}
        aria-checked={group.value === value}
        onClick={() => {
          if (!disabled) group.onValueChange?.(value);
        }}
      />
    );
  },
}));
mock.module("@/components/settings/ModelHintTags", () => ({ ModelHintTags: () => null }));

const { RadioGroup } = await import("@/components/ui");
const { ImageModelOption } = await import("../ImageModelOption");
const { VideoModelOption } = await import("../VideoModelOption");
const { IMAGE_MODEL_OPTIONS } = await import("@/lib/image-models");
const { VIDEO_MODEL_OPTIONS } = await import("@/lib/video-models");

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const BLOCKED = "Not allowed by your team";

let root: Root | null = null;

function mount(element: ReactNode): Document {
  const { window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    MouseEvent: window.MouseEvent ?? window.Event,
  });
  root = createRoot(window.document.getElementById("root") as unknown as HTMLElement);
  act(() => root?.render(element));
  return window.document as unknown as Document;
}

function click(element: Element | null): void {
  if (!element) throw new Error("element not found");
  act(() => {
    element.dispatchEvent(
      new (globalThis as unknown as { MouseEvent: typeof MouseEvent }).MouseEvent("click", { bubbles: true }),
    );
  });
}

afterEach(() => {
  act(() => root?.unmount());
  root = null;
});

const [imageA, imageB, imageC] = IMAGE_MODEL_OPTIONS;
const [videoA, videoB] = VIDEO_MODEL_OPTIONS;

test("picking an image tile reports its model id and only the saved tile reads as checked", () => {
  if (!imageA || !imageB) throw new Error("expected two image models");
  const picked: string[] = [];
  const doc = mount(
    <RadioGroup value={imageA.id} onValueChange={(value: string) => picked.push(value)}>
      <ImageModelOption id="img-a" model={imageA} selected />
      <ImageModelOption id="img-b" model={imageB} selected={false} />
    </RadioGroup>,
  );

  expect(doc.getElementById("img-a")?.getAttribute("aria-checked")).toBe("true");
  expect(doc.getElementById("img-b")?.getAttribute("aria-checked")).toBe("false");

  click(doc.getElementById("img-b"));
  expect(picked).toEqual([imageB.id]);
});

test("an image tile is the item's label, so a click anywhere on the tile selects it", () => {
  if (!imageA) throw new Error("expected an image model");
  const doc = mount(
    <RadioGroup value={imageA.id}>
      <ImageModelOption id="img-a" model={imageA} selected />
    </RadioGroup>,
  );

  const label = doc.querySelector("label");
  expect(label?.getAttribute("for")).toBe("img-a");
  expect(label?.textContent).toContain(imageA.label);
});

test("a team-blocked image model stays listed, is disabled with its reason, and cannot be picked", () => {
  if (!imageA || !imageC) throw new Error("expected image models");
  const picked: string[] = [];
  const doc = mount(
    <RadioGroup value={imageA.id} onValueChange={(value: string) => picked.push(value)}>
      <ImageModelOption id="img-a" model={imageA} selected />
      <ImageModelOption id="img-c" model={imageC} selected={false} blockedReason={BLOCKED} />
    </RadioGroup>,
  );

  const blocked = doc.getElementById("img-c");
  expect(blocked?.hasAttribute("disabled")).toBe(true);
  expect(blocked?.getAttribute("title")).toBe(BLOCKED);
  expect(doc.querySelector("label[for='img-c']")?.getAttribute("title")).toBe(BLOCKED);
  expect(doc.querySelector("label[for='img-a']")?.hasAttribute("title")).toBe(false);

  click(blocked);
  expect(picked).toEqual([]);
});

test("a saved model the team later blocked still reads as the checked one", () => {
  if (!imageA) throw new Error("expected an image model");
  const doc = mount(
    <RadioGroup value={imageA.id}>
      <ImageModelOption id="img-a" model={imageA} selected blockedReason={BLOCKED} />
    </RadioGroup>,
  );

  expect(doc.getElementById("img-a")?.getAttribute("aria-checked")).toBe("true");
  expect(doc.getElementById("img-a")?.hasAttribute("disabled")).toBe(true);
});

test("video tiles pick, block and label the same way as image tiles", () => {
  if (!videoA || !videoB) throw new Error("expected two video models");
  const picked: string[] = [];
  const doc = mount(
    <RadioGroup value={videoA.id} onValueChange={(value: string) => picked.push(value)}>
      <VideoModelOption id="vid-a" model={videoA} selected />
      <VideoModelOption id="vid-b" model={videoB} selected={false} blockedReason={BLOCKED} />
    </RadioGroup>,
  );

  expect(doc.querySelector("label[for='vid-a']")?.textContent).toContain(videoA.label);
  expect(doc.getElementById("vid-b")?.hasAttribute("disabled")).toBe(true);
  expect(doc.getElementById("vid-b")?.getAttribute("title")).toBe(BLOCKED);
  click(doc.getElementById("vid-b"));
  expect(picked).toEqual([]);

  click(doc.getElementById("vid-a"));
  expect(picked).toEqual([videoA.id]);
});
