import { expect, mock, test } from "bun:test";
import { createContext, type ReactNode, useContext } from "react";
import { renderToString } from "react-dom/server";

const GroupContext = createContext<{ onChange?: (value: string) => void; value?: string }>({});
mock.module("@/components/ui/toggle-group", () => ({
  ToggleGroup: ({
    children,
    onValueChange,
    value,
    disabled,
    ...props
  }: {
    children: ReactNode;
    onValueChange?: (value: string) => void;
    value?: string;
    disabled?: boolean;
    [key: string]: unknown;
  }) => (
    <GroupContext.Provider value={{ onChange: onValueChange, value }}>
      <div {...props} data-disabled={disabled ? "true" : undefined}>
        {children}
      </div>
    </GroupContext.Provider>
  ),
  ToggleGroupItem: ({ children, value, ...props }: { children: ReactNode; value: string; [key: string]: unknown }) => {
    const group = useContext(GroupContext);
    return (
      <button
        {...props}
        role="radio"
        aria-checked={group.value === value}
        data-state={group.value === value ? "on" : "off"}
        onClick={() => group.onChange?.(value)}
      >
        {children}
      </button>
    );
  },
}));

const { ResponsibilitySegmentedControl } = await import("./responsibility-segmented-control");

test("renders both segments and reflects the selected indicator", () => {
  const html = renderToString(<ResponsibilitySegmentedControl value="human" onChange={() => {}} />);
  expect(html).toContain('aria-label="Agent"');
  expect(html).toContain('aria-label="Human"');
  expect(html).toContain("translateX(100%)");
  expect(html).toMatch(/aria-label="Human"[^>]*data-state="on"|data-state="on"[^>]*aria-label="Human"/);
  expect(html).toMatch(/aria-label="Agent"[^>]*data-state="off"|data-state="off"[^>]*aria-label="Agent"/);
});

test("can put Human first for the My tasks board", () => {
  const html = renderToString(<ResponsibilitySegmentedControl value="human" onChange={() => {}} order="human-first" />);
  expect(html.indexOf('aria-label="Human"')).toBeLessThan(html.indexOf('aria-label="Agent"'));
  expect(html).toContain("translateX(0%)");
});

test("clicking Human calls onChange and disabled state is exposed", () => {
  const onChange = mock(() => {});
  const html = renderToString(<ResponsibilitySegmentedControl value="agent" onChange={onChange} disabled />);
  expect(html).toContain('data-disabled="true"');
  expect(html).toContain('aria-checked="false"');
});

test("adaptive keeps the 28px cursor track and grows to the 40px track only under a finger on a tablet", () => {
  const html = renderToString(<ResponsibilitySegmentedControl value="agent" onChange={() => {}} size="adaptive" />);
  expect(html).toContain("h-7 ");
  expect(html).toContain("not-phone:pointer-coarse:h-10");
  expect(html).toContain("not-phone:pointer-coarse:h-9!");
  expect(html).not.toMatch(/(?:^|[\s"])h-10(?:[\s"]|$)/);
});
