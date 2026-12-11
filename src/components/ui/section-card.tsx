type SectionCardProps = {
  title: string;
  description?: string;
  children: React.ReactNode;
};

export function SectionCard({ title, description, children }: SectionCardProps) {
  return (
    <section className="hub-card hub-section min-w-0 rounded-lg border border-ink-950/10 p-5 shadow-sm">
      <h2 className="text-base font-semibold text-ink-950 dark:text-slate-100">{title}</h2>
      {description ? <p className="mt-1 text-sm leading-6 text-ink-600 dark:text-slate-300">{description}</p> : null}
      <div className="mt-4">{children}</div>
    </section>
  );
}
