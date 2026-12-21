import { useState } from "react";
import { AddForm } from "../AddForm";

/** Ghost button that reveals the workspace-name form. */
export function NewWorkspace({ onCreate }: { onCreate: (name: string) => Promise<void> }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="grid gap-2">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="flex w-full items-center gap-2 rounded-lg border border-dashed border-line-dashed px-2.5 py-2 text-left text-ink-2 hover:border-accent hover:text-accent"
      >
        <span aria-hidden="true">＋</span> New workspace
      </button>
      {open && (
        <AddForm
          label="Workspace name"
          submitLabel="Create workspace"
          maxLength={80}
          onSubmit={async (name) => {
            await onCreate(name);
            setOpen(false);
          }}
        />
      )}
    </div>
  );
}
