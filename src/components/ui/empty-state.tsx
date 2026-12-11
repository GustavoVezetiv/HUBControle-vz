import { Search } from "lucide-react";

type EmptyStateProps = {
  title: string;
  description: string;
  actionLabel?: string;
};

export function EmptyState({ title, description, actionLabel }: EmptyStateProps) {
  return (
    <div className="rounded-lg px-6 py-10 text-center">
      <div className="mx-auto flex h-9 w-9 items-center justify-center rounded-lg bg-slate-100 text-ink-600">
        <Search className="h-4 w-4" aria-hidden="true" />
      </div>
      <h2 className="mt-3 text-sm font-semibold text-ink-950">{title}</h2>
      <p className="mx-auto mt-2 max-w-xl text-sm leading-6 text-ink-600">{description}</p>
      {actionLabel ? (
        <button
          type="button"
          disabled
          className="hub-action hub-action-secondary mt-5 rounded-md px-4 py-2.5 text-sm font-semibold opacity-60"
        >
          {actionLabel}
        </button>
      ) : null}
    </div>
  );
}
