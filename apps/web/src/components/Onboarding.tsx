import type { ReactNode } from "react";
import { AddForm } from "./AddForm";

function Step({ n, state, title, children }: { n: number; state: "done" | "now" | "todo"; title: string; children?: ReactNode }) {
  const ring =
    state === "done" ? "border-ok bg-ok text-white" : state === "now" ? "border-accent text-accent" : "border-line text-muted";
  return (
    <li aria-current={state === "now" ? "step" : undefined} className="grid grid-cols-[32px_1fr] gap-3.5 border-t border-line py-3.5">
      <span aria-hidden="true" className={`grid size-7 place-items-center rounded-full border-[1.5px] text-[13px] font-semibold leading-none ${ring}`}>
        {state === "done" ? "✓" : n}
      </span>
      <div>
        <h3 className="mb-0.5 mt-[3px] text-[15px] font-semibold">{title}</h3>
        {children}
      </div>
    </li>
  );
}

const NOTE = "text-[13.5px] text-muted";

/** First-run guide: name a workspace, add a source, ask. `workspaceName` is null until a workspace exists. */
export function Onboarding({
  workspaceName,
  onCreate,
  onAddSource,
}: {
  workspaceName: string | null;
  onCreate: (name: string) => Promise<void>;
  onAddSource: (ref: string) => Promise<void>;
}) {
  const named = workspaceName !== null;
  return (
    <section aria-labelledby="onboarding-title" className="mx-auto grid w-full max-w-[560px] gap-5 rounded-2xl border border-line bg-paper p-6 sm:p-9">
      <h2 id="onboarding-title" className="font-serif text-[26px] font-semibold leading-tight">
        {named ? `Let's fill ${workspaceName}` : "Welcome to Tubelore"}
      </h2>
      <p className="-mt-3 text-ink-2">
        Tubelore answers only from the videos you add here, and links every claim to the moment it was said.
      </p>
      <ol className="grid">
        <Step n={1} state={named ? "done" : "now"} title="Name your workspace">
          {named ? (
            <p className={NOTE}>{workspaceName}</p>
          ) : (
            <div className="mt-2.5">
              <AddForm label="Workspace name" submitLabel="Create workspace" maxLength={80} onSubmit={onCreate} />
            </div>
          )}
        </Step>
        <Step n={2} state={named ? "now" : "todo"} title="Add a channel, playlist or video">
          <p className={NOTE}>Paste a YouTube link or a channel handle.</p>
          {named && (
            <div className="mt-2.5">
              <AddForm
                label="Channel, playlist or video"
                submitLabel="Add source"
                placeholder="Channel URL, @handle, playlist or video URL"
                onSubmit={onAddSource}
              />
            </div>
          )}
        </Step>
        <Step n={3} state="todo" title="Ask your first question">
          <p className={NOTE}>
            You can ask as soon as the first videos are indexed; the rest keep indexing in the background.
          </p>
        </Step>
      </ol>
    </section>
  );
}
