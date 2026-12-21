import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { Onboarding } from "../src/components/Onboarding";

describe("Onboarding", () => {
  it("starts at step 1 and creates the workspace", async () => {
    const onCreate = vi.fn(async () => {});
    render(<Onboarding workspaceName={null} onCreate={onCreate} onAddSource={vi.fn()} />);
    const steps = screen.getAllByRole("listitem");
    expect(steps).toHaveLength(3);
    expect(steps[0]).toHaveAttribute("aria-current", "step");
    expect(steps[0]).toHaveTextContent("Name your workspace");
    expect(steps[1]).toHaveTextContent("Add a channel, playlist or video");
    expect(steps[2]).toHaveTextContent("Ask your first question");
    expect(screen.queryByLabelText("Channel, playlist or video")).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Workspace name"), { target: { value: " Fresh " } });
    fireEvent.click(screen.getByRole("button", { name: "Create workspace" }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledWith("Fresh"));
  });

  it("moves to step 2 once the workspace has a name and adds a source", async () => {
    const onAdd = vi.fn(async () => {});
    render(<Onboarding workspaceName="Geopolitics" onCreate={vi.fn()} onAddSource={onAdd} />);
    expect(screen.getByRole("heading", { name: "Let's fill Geopolitics" })).toBeInTheDocument();
    const steps = screen.getAllByRole("listitem");
    expect(steps[0]).not.toHaveAttribute("aria-current");
    expect(steps[0]).toHaveTextContent("Geopolitics");
    expect(steps[1]).toHaveAttribute("aria-current", "step");
    expect(screen.queryByLabelText("Workspace name")).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Channel, playlist or video"), { target: { value: " @chan " } });
    fireEvent.click(screen.getByRole("button", { name: "Add source" }));
    await waitFor(() => expect(onAdd).toHaveBeenCalledWith("@chan"));
  });
});
