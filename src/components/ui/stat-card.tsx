import Link from "next/link";

import { StatusBadge, type StatusTone } from "@/components/ui/status-badge";

export type StatCardProps = {
  label: string;
  value: string;
  helper: string;
  tone?: StatusTone;
  href?: string;
};

export function StatCard({ label, value, helper, tone = "neutral", href }: StatCardProps) {
  const content = (
    <article
      className={[
        "hub-card hub-stat h-full rounded-lg border border-ink-950/10 p-5 shadow-sm",
        href ? "transition hover:border-mint-500 hover:shadow-md" : "",
      ].join(" ")}
    >
      <div className="flex items-start justify-between gap-3">
        <p className="text-sm font-medium text-ink-600 dark:text-slate-300">{label}</p>
        {tone !== "neutral" && <StatusBadge tone={tone}>{toneLabel[tone]}</StatusBadge>}
      </div>
      <p className="mt-3 text-2xl tabular-nums font-semibold tracking-tight text-ink-950 dark:text-slate-100">{value}</p>
      <p className="mt-2 text-sm leading-6 text-ink-600 dark:text-slate-300">{helper}</p>
    </article>
  );

  if (!href) {
    return content;
  }

  return (
    <Link href={href} className="block h-full focus:outline-none focus:ring-4 focus:ring-mint-100">
      {content}
    </Link>
  );
}

const toneLabel: Record<StatusTone, string> = {
  neutral: "Base",
  success: "Ok",
  warning: "Atenção",
  danger: "Crítico",
  info: "Info",
};
