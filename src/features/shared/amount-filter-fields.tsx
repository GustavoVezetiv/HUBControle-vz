"use client";

import { FieldShell, inputClassName } from "@/features/shared/crud-ui";
import { getAmountRange, type AmountFilterFields } from "./amount-filter";

export function AmountFilterInput({ value, onChange, label = "Valor" }: {
  value: AmountFilterFields;
  onChange: (value: AmountFilterFields) => void;
  label?: string;
}) {
  const error = getAmountRange(value).error;
  return (
    <fieldset className="grid min-w-0 gap-3 sm:grid-cols-3">
      <legend className="sr-only">Filtrar por {label.toLowerCase()}</legend>
      {([ ["amount", "exato"], ["minAmount", "mínimo"], ["maxAmount", "máximo"] ] as const).map(([key, bound]) => (
        <FieldShell key={key} label={`${label} ${bound} (R$)`}>
          <input className={inputClassName} type="text" inputMode="decimal" maxLength={24}
            placeholder={key === "amount" ? "Ex. 213,55" : undefined} value={value[key]}
            onChange={(event) => onChange({ ...value, [key]: event.target.value })} />
        </FieldShell>
      ))}
      {error ? <p role="alert" className="text-xs text-danger-600 sm:col-span-3">{error}</p> : null}
    </fieldset>
  );
}
