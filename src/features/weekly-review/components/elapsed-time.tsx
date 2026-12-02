"use client";

import { useEffect, useState } from "react";

export function ElapsedTime({ startedAt, finishedAt }: { startedAt: number; finishedAt?: number | null }) {
  const [now, setNow] = useState(startedAt);
  useEffect(() => {
    if (finishedAt != null) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [startedAt, finishedAt]);

  const seconds = Math.max(0, Math.floor(((finishedAt ?? now) - startedAt) / 1000));
  const display = [Math.floor(seconds / 60), seconds % 60].map(part => String(part).padStart(2, "0")).join(":");
  return <span className="tabular-nums" aria-label={`Tempo decorrido: ${display}`}>{display}</span>;
}
