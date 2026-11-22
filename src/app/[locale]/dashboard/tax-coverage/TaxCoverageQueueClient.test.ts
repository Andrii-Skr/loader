import { beforeEach, expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({
  confirm: vi.fn(),
  error: vi.fn(),
  completed: vi.fn(),
  hook: 0,
  pending: null as Promise<void> | null,
}));
vi.mock("react", async () => ({
  ...(await vi.importActual<typeof import("react")>("react")),
  useState: (initial: unknown) => [
    typeof initial === "function" ? initial() : initial,
    state.hook++ === 0 ? state.error : state.completed,
  ],
  useTransition: () => [
    false,
    (callback: () => Promise<void>) => {
      state.pending = callback();
    },
  ],
}));
vi.mock("@/app/actions/documents", () => ({ confirmTaxInvoiceCoverage: state.confirm }));
import { TaxCoverageQueueClient } from "./TaxCoverageQueueClient";
beforeEach(() => {
  vi.clearAllMocks();
  state.confirm.mockReset();
  state.hook = 0;
  state.pending = null;
});
it("keeps the candidate available for retry after a rejected confirmation request", async () => {
  state.confirm.mockRejectedValueOnce(new Error("Network unavailable"));
  const tree = TaxCoverageQueueClient({
    locale: "ru",
    labels: {
      choose: "Choose",
      error: "Retry",
      pending: "Saving",
      noItems: "Empty",
      matched: "Matched",
    },
    items: [
      {
        taxInvoiceDocumentId: 9,
        sourceFileName: "tax.pdf",
        documentNumber: "9",
        candidates: [
          {
            invoiceDocumentId: 7,
            sourceFileName: "scan.pdf",
            documentNumber: "7",
            matchedLineCount: 1,
            totalLineCount: 1,
          },
        ],
      },
    ],
  });
  const section = tree.props.children[1][0];
  section.props.children[1].props.children[0].props.children[1].props.onClick();
  await state.pending;
  expect(state.error).toHaveBeenCalledWith("Retry");
  expect(state.completed).not.toHaveBeenCalled();
});
