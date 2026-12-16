import { beforeEach, expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({
  select: vi.fn(),
  refresh: vi.fn(),
  error: vi.fn(),
  rowMode: false,
  pending: null as Promise<void> | null,
}));
vi.mock("react", async () => ({
  ...(await vi.importActual<typeof import("react")>("react")),
  useDeferredValue: (value: unknown) => value,
  useState: (initial: unknown) => [
    state.rowMode && initial === false ? true : initial,
    state.error,
  ],
  useTransition: () => [
    false,
    (callback: () => Promise<void>) => {
      state.pending = callback();
    },
  ],
}));
vi.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }));
vi.mock("@/i18n/navigation", () => ({
  Link: () => null,
  useRouter: () => ({ refresh: state.refresh }),
}));
vi.mock("@/app/actions/documents", () => ({ selectInvoiceVersion: state.select }));
vi.mock("@/app/(app)/dashboard/DeleteDocumentButton", () => ({ DeleteDocumentButton: () => null }));
import { DocumentRegistry } from "./DocumentRegistry";

type Element = { type: unknown; props: Record<string, unknown> };
function findElement(tree: unknown, matches: (element: Element) => boolean): Element | undefined {
  if (Array.isArray(tree)) {
    for (const child of tree) {
      const found = findElement(child, matches);
      if (found) return found;
    }
    return;
  }
  if (!tree || typeof tree !== "object" || !("props" in tree)) return;
  const element = tree as Element;
  return matches(element) ? element : findElement(element.props.children, matches);
}

beforeEach(() => {
  vi.clearAllMocks();
  state.select.mockReset();
  state.rowMode = false;
  state.pending = null;
});

it("preserves the version history and reports a transport failure without refreshing", async () => {
  const labels = {
    document: "",
    type: "",
    supplier: "",
    recipient: "",
    amount: "",
    status: "",
    rows: "",
    taxInvoice: "",
    actions: "",
  };
  const version = {
    id: 1,
    sourceFileName: "scan.pdf",
    documentNumber: "40",
    documentDate: "2026-04-27",
    supplierName: "",
    recipientName: "",
    totalAmount: "10",
    revision: 1,
    isCurrent: true,
  };
  const tree = DocumentRegistry({
    locale: "ru",
    pendingLabel: "",
    emptyRegistryLabel: "",
    emptySearchLabel: "",
    searchPlaceholder: "",
    searchLabels: { document: "", amount: "", rows: "", supplier: "", recipient: "" },
    dateRangeLabels: { title: "", from: "", to: "", clear: "" },
    supplierFilterPlaceholder: "",
    recipientFilterPlaceholder: "",
    supplierNames: [],
    recipientNames: [],
    typeFilterLabel: "",
    typeFilterPlaceholder: "",
    documentTypes: [],
    statusFilterLabel: "",
    statusFilterPlaceholder: "",
    sortLabels: { ascending: "", descending: "" },
    sortAlphabet: "",
    actionableSectionTitle: "",
    completedSectionTitle: "",
    completedMonthToggleLabel: "",
    canDeleteDocuments: false,
    reconciliationLabel: "",
    tableLabels: labels,
    mappingStatusLabels: { unparsed: "", unmatched: "", partiallyMatched: "", fullyMatched: "" },
    versionHistoryLabels: {
      toggle: "",
      title: "",
      current: "",
      makeCurrent: "Choose version",
      selectionFailed: "Retry selection",
      number: "{value}",
      date: "{value}",
      supplier: "{value}",
      recipient: "{value}",
    },
    completedGroups: [],
    actionableDocuments: [
      {
        id: 1,
        documentTypeId: 2,
        documentTypeName: "",
        label: "40",
        documentSearchValue: "40",
        documentDateIso: "2026-04-27",
        supplierTaxId: null,
        supplierName: null,
        recipientName: null,
        totalAmount: "10",
        totalAmountValue: 10,
        totalAmountRaw: "10",
        currency: "RUB",
        mappingStatus: "unparsed",
        reviewRequired: true,
        partySelectionRequired: true,
        lineItemsCount: 1,
        hasTaxInvoice: false,
        versionHistory: [version, { ...version, id: 2, revision: 2, isCurrent: false }],
      },
    ],
  });
  const row = findElement(
    tree,
    (element) =>
      typeof element.type === "function" && element.type.name === "RegistryDocumentTableRow",
  );
  expect(row).toBeDefined();
  state.rowMode = true;
  const rowTree = (row?.type as (props: unknown) => unknown)(row?.props);
  expect(
    findElement(rowTree, (element) => element.props.children === "partyReviewStatus"),
  ).toBeDefined();
  expect(
    findElement(rowTree, (element) => element.props.children === "chooseSupplier"),
  ).toBeDefined();
  const button = findElement(
    rowTree,
    (element) =>
      element.props.children === "Choose version" ||
      (Array.isArray(element.props.children) && element.props.children.includes("Choose version")),
  );
  expect(button).toBeDefined();
  state.select.mockRejectedValueOnce(new Error("Connection lost"));
  (button?.props.onClick as () => void)();
  await state.pending;
  expect(state.error).toHaveBeenLastCalledWith("Retry selection");
  expect(state.refresh).not.toHaveBeenCalled();
});
