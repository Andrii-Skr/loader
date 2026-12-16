"use client";

import { useState, useTransition } from "react";

import { confirmTaxInvoiceCoverage } from "@/app/actions/documents";
import { Button } from "@/components/ui/button";
import type { AppLocale } from "@/i18n/routing";

type Candidate = {
  invoiceDocumentId: number;
  sourceFileName: string;
  documentNumber: string | null;
  matchedLineCount: number;
  totalLineCount: number;
};

type QueueItem = {
  taxInvoiceDocumentId: number;
  sourceFileName: string;
  documentNumber: string | null;
  candidates: Candidate[];
};

export function TaxCoverageQueueClient({
  items,
  locale,
  labels,
}: {
  items: QueueItem[];
  locale: AppLocale;
  labels: { choose: string; error: string; pending: string; noItems: string; matched: string };
}) {
  const [isPending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [completed, setCompleted] = useState<Set<number>>(() => new Set());

  const confirm = (taxInvoiceDocumentId: number, invoiceDocumentId: number) => {
    startTransition(async () => {
      try {
        const result = await confirmTaxInvoiceCoverage({
          taxInvoiceDocumentId,
          invoiceDocumentId,
          locale,
        });

        if (result.errorKey) {
          setError(labels.error);
          return;
        }

        setError(null);
        setCompleted((current) => new Set(current).add(taxInvoiceDocumentId));
      } catch {
        setError(labels.error);
      }
    });
  };

  const activeItems = items.filter((item) => !completed.has(item.taxInvoiceDocumentId));

  if (activeItems.length === 0) {
    return <p className="muted">{labels.noItems}</p>;
  }

  return (
    <div className="grid min-w-0 gap-4">
      {error ? (
        <p className="text-sm text-[color:var(--destructive)]" role="alert">
          {error}
        </p>
      ) : null}
      {activeItems.map((item) => (
        <section
          className="grid min-w-0 gap-3 rounded-2xl border border-[color:var(--line)] p-3 sm:p-4"
          key={item.taxInvoiceDocumentId}
        >
          <div className="min-w-0 [overflow-wrap:anywhere]">
            <h2 className="font-semibold">{item.documentNumber ?? item.sourceFileName}</h2>
            {item.documentNumber ? (
              <p className="muted mt-0.5 text-sm">{item.sourceFileName}</p>
            ) : null}
          </div>
          <div className="grid gap-2">
            {item.candidates.map((candidate) => (
              <div
                className="grid min-w-0 gap-3 rounded-xl bg-[color:var(--panel-strong)] p-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center"
                key={candidate.invoiceDocumentId}
              >
                <div className="grid min-w-0 gap-1 [overflow-wrap:anywhere]">
                  <strong className="font-medium">
                    {candidate.documentNumber ?? candidate.sourceFileName}
                  </strong>
                  {candidate.documentNumber ? (
                    <span className="muted text-xs">{candidate.sourceFileName}</span>
                  ) : null}
                  <span className="muted text-xs tabular-nums">
                    {labels.matched} {candidate.matchedLineCount}/{candidate.totalLineCount}
                  </span>
                </div>
                <Button
                  className="min-h-11 w-full sm:w-auto"
                  disabled={isPending}
                  onClick={() => confirm(item.taxInvoiceDocumentId, candidate.invoiceDocumentId)}
                  size="sm"
                  type="button"
                >
                  {isPending ? labels.pending : labels.choose}
                </Button>
              </div>
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}
