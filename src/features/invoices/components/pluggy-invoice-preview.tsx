"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";

import { SectionCard } from "@/components/ui/section-card";
import { StatusBadge } from "@/components/ui/status-badge";
import type { PluggyInvoicePreview } from "@/features/pluggy/invoice-reconciliation";
import { ActionButton } from "@/features/shared/crud-ui";
import { formatCurrency, formatDate } from "@/features/shared/format";
import { isDateInPeriod, type PeriodValue } from "@/features/shared/period";

type PreviewState =
  | { status: "idle" | "loading" }
  | { status: "error"; message: string }
  | { status: "loaded"; configured: boolean; invoices: PluggyInvoicePreview[] };

const matchLabels = {
  unmatched: "Sem correspondência no Hub",
  ambiguous: "Correspondência ambígua",
  open: "Fatura existente no Hub",
  settled: "Fatura protegida no Hub",
} as const;

const money = (cents: number | null) => cents === null ? "A confirmar" : formatCurrency(cents / 100);

export function PluggyInvoicePreviewPanel({ period }: { period: PeriodValue }) {
  const [preview, setPreview] = useState<PreviewState>({ status: "idle" });
  const [showAll, setShowAll] = useState(false);
  const request = useRef<AbortController | null>(null);

  useEffect(() => () => request.current?.abort(), []);

  async function loadPreview() {
    const controller = new AbortController();
    request.current?.abort();
    request.current = controller;
    setPreview({ status: "loading" });

    try {
      const response = await fetch("/api/pluggy/invoices", { cache: "no-store", signal: controller.signal });
      if (controller.signal.aborted) return;
      if (response.status === 401 || response.status === 403) {
        setPreview({ status: "error", message: "Entre como proprietário da integração para consultar as faturas." });
        return;
      }
      if (!response.ok) throw new Error("Consulta indisponível");
      const data = await response.json() as { configured: boolean; invoices: PluggyInvoicePreview[] };
      if (typeof data.configured !== "boolean" || !Array.isArray(data.invoices)) throw new Error("Resposta inválida");
      if (!controller.signal.aborted) setPreview({ status: "loaded", configured: data.configured, invoices: data.invoices });
    } catch {
      if (!controller.signal.aborted) {
        setPreview({ status: "error", message: "Não foi possível carregar as faturas do Meu Pluggy. Tente novamente." });
      }
    }
  }

  const visible = preview.status === "loaded"
    ? preview.invoices.filter((invoice) => showAll || isDateInPeriod(invoice.dueDate, period))
    : [];

  return (
    <SectionCard title="Prévia de faturas do Meu Pluggy" description="Compare os saldos e pagamentos do banco com as faturas oficiais do Hub.">
      <div className="flex flex-wrap items-center gap-3">
        <ActionButton type="button" variant="secondary" disabled={preview.status === "loading"} onClick={() => void loadPreview()}>
          {preview.status === "loading" ? "Carregando prévia…" : preview.status === "loaded" ? "Recarregar prévia" : preview.status === "error" ? "Tentar novamente" : "Conferir faturas"}
        </ActionButton>
        {preview.status === "loaded" && preview.invoices.length > 0 && period.preset !== "all" ? (
          <label className="flex items-center gap-2 text-sm text-ink-700 dark:text-slate-200">
            <input type="checkbox" checked={showAll} onChange={(event) => setShowAll(event.target.checked)} />
            Todos os vencimentos
          </label>
        ) : null}
      </div>
      {preview.status === "error" ? <p role="alert" className="mt-3 text-sm text-amber-800 dark:text-amber-300">{preview.message}</p> : null}
      {preview.status === "loaded" ? (
        <div className="mt-4 space-y-3">
          <p role="status" className="text-sm text-ink-600 dark:text-slate-300">
            {!preview.configured ? "A integração Meu Pluggy ainda precisa ser configurada."
              : !preview.invoices.length ? "Nenhuma fatura de cartão encontrada nas coletas salvas."
              : !visible.length ? "Nenhum vencimento no período selecionado."
              : `${visible.length} de ${preview.invoices.length} faturas do banco. Os valores da prévia ficam fora dos totais do Hub.`}
          </p>
          {visible.map((invoice) => <ExternalInvoice key={invoice.sourceKey} invoice={invoice} />)}
          <Link className="text-sm font-semibold text-mint-600 underline underline-offset-2 dark:text-mint-300" href="/dashboard/imports/pluggy">
            Abrir conexões Meu Pluggy
          </Link>
        </div>
      ) : null}
    </SectionCard>
  );
}

function ExternalInvoice({ invoice }: { invoice: PluggyInvoicePreview }) {
  const { match } = invoice;
  const captureDate = formatDate(invoice.capturedAt.slice(0, 10));
  const components = [
    { label: "Compras identificadas", cents: invoice.purchasesCents },
    { label: "Saldo anterior informado", cents: invoice.previousBalanceCents },
    { label: "Saldo financiado informado", cents: invoice.financedBalanceCents },
    { label: "Juros", cents: invoice.interestCents },
    { label: "IOF", cents: invoice.iofCents },
    { label: "Outros encargos", cents: invoice.feeCents },
  ];

  return (
    <article className="rounded-md border border-ink-950/10 px-4 py-3 dark:border-slate-700">
      <header className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-ink-950 dark:text-slate-100">{invoice.cardName || invoice.institution}</h3>
          <p className="mt-0.5 text-xs text-ink-600 dark:text-slate-300">
            {invoice.institution} · Vencimento {formatDate(invoice.dueDate)}
            {invoice.closingDate ? ` · Fechamento ${formatDate(invoice.closingDate)}` : ""}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <StatusBadge tone={invoice.sourceStatus === "provisional" ? "warning" : "info"}>
            {invoice.sourceStatus === "provisional" ? "Ciclo provisório" : "Informada pelo banco"}
          </StatusBadge>
          <StatusBadge tone={match.state === "ambiguous" ? "warning" : "neutral"}>{matchLabels[match.state]}</StatusBadge>
        </div>
      </header>
      <dl className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3">
        <InvoiceAmount label="Total no banco" cents={invoice.totalCents} />
        <InvoiceAmount label="Pago confirmado no ciclo" cents={invoice.paidCents} />
        <InvoiceAmount label="Saldo calculado" cents={invoice.outstandingCents} />
      </dl>
      {invoice.alerts.length > 0 ? (
        <ul className="mt-3 list-disc space-y-1 pl-4 text-xs text-amber-800 dark:text-amber-300" aria-label="Divergências e dados pendentes">
          {invoice.alerts.map((alert) => <li key={alert}>{alert}</li>)}
        </ul>
      ) : null}
      <details className="mt-3 border-t border-ink-950/10 pt-3 dark:border-slate-700">
        <summary className="cursor-pointer text-sm font-semibold text-ink-950 dark:text-slate-100">Composição e conciliação</summary>
        {captureDate !== "-" ? <p className="mt-2 text-xs text-ink-600 dark:text-slate-300">Coleta de {captureDate}</p> : null}
        <dl className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3">
          {components.map(({ label, cents }) => <InvoiceAmount key={label} label={label} cents={cents} />)}
          {invoice.priorOutstandingCents !== null ? (
            <InvoiceAmount label="Saldo da fatura anterior" cents={invoice.priorOutstandingCents} note="Referência histórica de outro ciclo." />
          ) : null}
        </dl>
        <PaymentList title="Pagamentos atribuídos ao ciclo" rows={invoice.payments} />
        <PaymentList title="Pagamentos com ciclo a confirmar" rows={invoice.unassignedPayments ?? []} />
        {match.invoiceId ? (
          <div className="mt-3 rounded-md border border-ink-950/10 p-3 dark:border-slate-700">
            <Link className="text-sm font-semibold text-mint-600 underline underline-offset-2 dark:text-mint-300" href={`/dashboard/invoices/${match.invoiceId}`}>
              Abrir fatura do Hub{match.cardName ? ` · ${match.cardName}` : ""}
            </Link>
            <dl className="mt-2 grid grid-cols-2 gap-3 sm:grid-cols-3">
              <InvoiceAmount label="Total no Hub" cents={match.totalCents} />
              <InvoiceAmount label="Pago no Hub" cents={match.paidCents} />
              <InvoiceAmount label="Saldo no Hub" cents={match.outstandingCents} />
            </dl>
          </div>
        ) : null}
      </details>
    </article>
  );
}

function PaymentList({ title, rows }: { title: string; rows: PluggyInvoicePreview["payments"] }) {
  if (!rows.length) return null;
  return (
    <div className="mt-3">
      <h4 className="text-xs font-semibold">{title}</h4>
      <ul className="mt-1 space-y-1 text-xs text-ink-700 dark:text-slate-300">
        {rows.map((payment) => (
          <li key={payment.id}>{formatDate(payment.date)} · {money(payment.amountCents)}</li>
        ))}
      </ul>
    </div>
  );
}

function InvoiceAmount({ label, cents, note }: { label: string; cents: number | null; note?: string }) {
  return (
    <div>
      <dt className="text-xs text-ink-600 dark:text-slate-300">{label}</dt>
      <dd className="mt-0.5 text-sm font-semibold tabular-nums text-ink-950 dark:text-slate-100">{money(cents)}</dd>
      {note ? <dd className="mt-0.5 text-xs text-ink-600 dark:text-slate-300">{note}</dd> : null}
    </div>
  );
}
