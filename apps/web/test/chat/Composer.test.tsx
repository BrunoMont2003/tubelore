import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { Composer } from "../../src/components/chat/Composer";

function setup(over: Partial<React.ComponentProps<typeof Composer>> = {}) {
  const props = {
    value: "hello",
    onChange: vi.fn(),
    onSubmit: vi.fn((e: React.FormEvent) => e.preventDefault()),
    deep: false,
    onDeepChange: vi.fn(),
    disabled: false,
    sending: false,
    hint: null,
    ...over,
  };
  render(<Composer {...props} />);
  return props;
}

describe("Composer", () => {
  it("submits on Enter and not on Shift+Enter", () => {
    const p = setup();
    const box = screen.getByLabelText("Question");
    fireEvent.keyDown(box, { key: "Enter", shiftKey: true });
    expect(p.onSubmit).not.toHaveBeenCalled();
    fireEvent.keyDown(box, { key: "Enter" });
    expect(p.onSubmit).toHaveBeenCalledTimes(1);
  });

  it("exposes Quick/Deep as pressed buttons", () => {
    const p = setup({ deep: true });
    expect(screen.getByRole("button", { name: "Quick" })).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByRole("button", { name: "Deep" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("button", { name: "Deep" }));
    expect(p.onDeepChange).toHaveBeenLastCalledWith(false);
    fireEvent.click(screen.getByRole("button", { name: "Quick" }));
    expect(p.onDeepChange).toHaveBeenLastCalledWith(false);
  });

  it("shows the hint and disables Send when empty or busy", () => {
    setup({ value: "  ", hint: "Deep mode searches several times." });
    expect(screen.getByText("Deep mode searches several times.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
  });
});
