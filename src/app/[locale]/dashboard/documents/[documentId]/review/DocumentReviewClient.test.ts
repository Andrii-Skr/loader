import type { DocumentReviewData, DocumentReviewValues } from "@/lib/documents/review-schema";
import { beforeEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  save: vi.fn(),
  reset: vi.fn(),
  setError: vi.fn(),
  refresh: vi.fn(),
  replace: vi.fn(),
  feedback: vi.fn(),
  dirty: false,
  hook: 0,
  preview: null as unknown,
  setPreview: vi.fn(),
  setValue: vi.fn(),
  values: {} as DocumentReviewValues,
  fields: [] as Array<DocumentReviewValues["lineItems"][number] & { formKey: string }>,
  sourceRows: {} as NonNullable<DocumentReviewData["sourceRows"]>,
  append: vi.fn(),
}));
vi.mock("react", async () => ({
  ...(await vi.importActual<typeof import("react")>("react")),
  useEffect: (callback: () => void) => callback(),
  useState: (initial: unknown) =>
    state.hook++ === 0 ? [initial, state.feedback] : [state.preview, state.setPreview],
  useTransition: () => [false, (callback: () => void) => callback()],
}));
vi.mock("next-intl", () => ({
  useLocale: () => "ru",
  useTranslations: () => (key: string, values?: { number?: number }) =>
    key === "row" ? `row:${values?.number}` : key,
}));
vi.mock("@/i18n/navigation", () => ({
  Link: () => null,
  useRouter: () => ({ refresh: state.refresh, replace: state.replace }),
}));
vi.mock("@/app/actions/document-review", () => ({ updateDocumentReview: state.save }));
vi.mock("react-hook-form", async () => ({
  ...(await vi.importActual<typeof import("react-hook-form")>("react-hook-form")),
  useFieldArray: () => ({ fields: state.fields, append: state.append, remove: vi.fn() }),
  useFormContext: () => ({ control: {} }),
  useForm: () => ({
    control: {},
    formState: { isDirty: state.dirty, isSubmitting: false, errors: {} },
    reset: state.reset,
    setError: state.setError,
    getValues: () => state.values,
    setValue: (field: keyof DocumentReviewValues, value: unknown, options: unknown) => {
      state.setValue(field, value, options);
      Object.assign(state.values, { [field]: value });
    },
    handleSubmit: (callback: (values: DocumentReviewValues) => unknown) => () =>
      callback(state.values),
  }),
}));
import { DocumentReviewClient } from "./DocumentReviewClient";

const render = (sourceFileName = "scan.pdf") =>
  DocumentReviewClient({
    data: {
      values: state.values,
      sourceRows: state.sourceRows,
      sourceFileName,
      hasSource: true,
      reviewRequired: true,
      isCurrent: true,
    },
    suppliers: [],
    recipients: [],
  });

beforeEach(() => {
  vi.clearAllMocks();
  state.save.mockReset();
  state.dirty = false;
  state.hook = 0;
  state.preview = null;
  state.fields = [];
  state.sourceRows = {};
  state.values = {
    documentId: 7,
    expectedUpdatedAt: "2026-11-03T10:00:00.000Z",
    intent: "draft",
    contour: "RU",
    documentTypeId: 2,
    documentType: "Счет",
    documentNumber: "40",
    documentDate: "2026-04-27",
    supplierId: 1,
    recipientId: 2,
    baseAmount: "10",
    vatAmount: "0",
    totalAmount: "10",
    lineItems: [
      {
        id: null,
        description: "Журнал",
        unitName: "шт",
        quantity: "1",
        unitPrice: "10",
        vatRate: "",
        lineBaseAmount: "10",
        lineVatAmount: "0",
        lineTotalAmount: "10",
      },
    ],
  };
});

it("keeps edits and their optimistic-lock token when refreshed props arrive", () => {
  state.dirty = true;
  render();
  expect(state.reset).not.toHaveBeenCalled();
});

it("uses the returned lock token and persisted line IDs for the next save", async () => {
  state.save.mockResolvedValue({
    errorKey: null,
    updatedAt: "2026-11-03T11:00:00.000Z",
    lineIds: [91],
  });
  const tree = render();
  state.reset.mockClear();
  await tree.props.children[1].props.children.props.onSubmit({ preventDefault: vi.fn() });
  expect(state.save).toHaveBeenCalledWith({
    locale: "ru",
    values: expect.objectContaining({ intent: "draft" }),
  });
  expect(state.reset).toHaveBeenCalledWith(
    expect.objectContaining({
      expectedUpdatedAt: "2026-11-03T11:00:00.000Z",
      lineItems: [expect.objectContaining({ id: 91 })],
    }),
  );
  expect(state.refresh).toHaveBeenCalledOnce();
  expect(state.replace).not.toHaveBeenCalled();
});

it("retains edits and shows field errors when the server rejects a stale or invalid save", async () => {
  state.save.mockResolvedValue({
    errorKey: "invalidInput",
    fieldErrors: { "lineItems.0.quantity": "positiveQuantity" },
  });
  const tree = render();
  state.reset.mockClear();
  await tree.props.children[1].props.children.props.onSubmit({ preventDefault: vi.fn() });
  expect(state.setError).toHaveBeenCalledWith("lineItems.0.quantity", {
    type: "server",
    message: "positiveQuantity",
  });
  expect(state.reset).not.toHaveBeenCalled();
  expect(state.refresh).not.toHaveBeenCalled();
  expect(state.feedback).toHaveBeenLastCalledWith({ kind: "error", text: "errors.invalidInput" });
});

it("keeps unsaved edits when the connection fails during save", async () => {
  state.save.mockRejectedValue(new Error("Connection lost"));
  const tree = render();
  state.reset.mockClear();
  await tree.props.children[1].props.children.props.onSubmit({ preventDefault: vi.fn() });
  expect(state.reset).not.toHaveBeenCalled();
  expect(state.feedback).toHaveBeenLastCalledWith({ kind: "error", text: "errors.saveFailed" });
});

function click(tree: unknown, label: string): boolean {
  if (Array.isArray(tree)) return tree.some((child) => click(child, label));
  if (!tree || typeof tree !== "object" || !("props" in tree)) return false;
  const props = (tree as { props: { children?: unknown; onClick?: () => void } }).props;
  if (props.children === label && props.onClick) {
    props.onClick();
    return true;
  }
  return click(props.children, label);
}

it("returns to the document after confirmation succeeds", async () => {
  state.save.mockResolvedValue({ errorKey: null });
  expect(click(render(), "confirm")).toBe(true);

  await vi.waitFor(() => expect(state.replace).toHaveBeenCalledWith("/dashboard/documents/7"));
  expect(state.save).toHaveBeenCalledWith({
    locale: "ru",
    values: expect.objectContaining({ documentId: 7, intent: "confirm" }),
  });
  expect(state.refresh).not.toHaveBeenCalled();
});

it("stays on the review page if confirmation fails", async () => {
  state.save.mockResolvedValue({ errorKey: "staleDocument" });
  expect(click(render(), "confirm")).toBe(true);

  await vi.waitFor(() =>
    expect(state.feedback).toHaveBeenCalledWith({ kind: "error", text: "errors.staleDocument" }),
  );
  expect(state.replace).not.toHaveBeenCalled();
});

it("previews a lower total from incomplete OCR rows before replacing document totals", () => {
  state.values.totalAmount = "20";
  state.values.baseAmount = "20";
  const tree = render();
  expect(click(tree, "fillTotals")).toBe(true);
  expect(state.setValue).not.toHaveBeenCalled();
  expect(state.setPreview).toHaveBeenCalledWith(
    expect.objectContaining({
      totalAmount: { current: "20.00", proposed: "10.00", difference: "-10.00" },
    }),
  );
});

it("formats already equal totals directly without an extra confirmation", () => {
  expect(click(render(), "fillTotals")).toBe(true);
  expect(state.setValue).toHaveBeenCalledWith("totalAmount", "10.00", {
    shouldDirty: true,
    shouldValidate: true,
  });
  expect(state.setPreview).toHaveBeenCalledWith(null);
});

it("refreshes an outdated preview without overwriting edits made after previewing", async () => {
  const { previewReviewTotals } = await import("./review-totals");
  state.values.totalAmount = "20";
  state.preview = previewReviewTotals(state.values);
  state.values.lineItems[0].lineTotalAmount = "15";
  expect(click(render(), "applyTotals")).toBe(true);
  expect(state.setValue).not.toHaveBeenCalled();
  expect(state.setPreview).toHaveBeenCalledWith(
    expect.objectContaining({
      totalAmount: { current: "20.00", proposed: "15.00", difference: "-5.00" },
    }),
  );
});

it("keeps an unknown row between known rows after a draft save and aligns returned row keys", async () => {
  const known = state.values.lineItems[0];
  state.values.lineItems = [
    { ...known, id: 1, draftKey: "source:1" },
    { ...known, id: null, draftKey: "source:2", unitPrice: "", lineBaseAmount: "" },
    { ...known, id: 3, draftKey: "source:3" },
  ];
  state.save.mockResolvedValue({
    errorKey: null,
    lineIds: [1, null, 3],
    draftKeys: ["source:1", "source:2", "source:3"],
  });
  await render().props.children[1].props.children.props.onSubmit({ preventDefault: vi.fn() });
  expect(state.save).toHaveBeenCalledWith({
    locale: "ru",
    values: expect.objectContaining({
      lineItems: [
        expect.objectContaining({ id: 1 }),
        expect.objectContaining({ id: null, unitPrice: "", lineBaseAmount: "" }),
        expect.objectContaining({ id: 3 }),
      ],
    }),
  });
  expect(state.reset).toHaveBeenLastCalledWith(
    expect.objectContaining({
      lineItems: [
        expect.objectContaining({ id: 1, draftKey: "source:1" }),
        expect.objectContaining({ id: null, draftKey: "source:2", unitPrice: "" }),
        expect.objectContaining({ id: 3, draftKey: "source:3" }),
      ],
    }),
  );
});

it("adds a stable-key row with unknown numbers rather than invented zeroes", () => {
  expect(click(render(), "addRow")).toBe(true);
  expect(state.append).toHaveBeenCalledWith(
    expect.objectContaining({
      id: null,
      draftKey: expect.any(String),
      description: "",
      quantity: "",
      unitPrice: "",
      lineBaseAmount: "",
      lineVatAmount: "",
      lineTotalAmount: "",
    }),
  );
});

it("does not calculate or overwrite document totals while a row price remains unknown", () => {
  state.values.lineItems[0].unitPrice = "";
  expect(click(render(), "fillTotals")).toBe(true);
  expect(state.setValue).not.toHaveBeenCalled();
  expect(state.feedback).toHaveBeenLastCalledWith({ kind: "error", text: "totalsUnknownFields" });
});

type Element = { type: unknown; props: Record<string, unknown> };
function findElement(tree: unknown, predicate: (element: Element) => boolean): Element | undefined {
  if (Array.isArray(tree)) {
    for (const child of tree) {
      const found = findElement(child, predicate);
      if (found) return found;
    }
    return;
  }
  if (!tree || typeof tree !== "object" || !("props" in tree)) return;
  const element = tree as Element;
  return predicate(element) ? element : findElement(element.props.children, predicate);
}

it.each(["scan.pdf", "scan.PNG", "scan.jpg", "scan.JPEG"])(
  "shows %s inline beside the review form",
  (fileName) => {
    const frame = findElement(render(fileName), (element) => element.type === "iframe");
    expect(frame?.props.src).toBe("/api/documents/7/source");
    expect(frame?.props.title).toBe("original");
  },
);

it("keeps spreadsheet originals download-only", () => {
  const tree = render("invoice.xls");
  expect(findElement(tree, (element) => element.type === "iframe")).toBeUndefined();
  expect(
    findElement(tree, (element) => element.props.children === "downloadToCompare"),
  ).toBeDefined();
});

it("retains the source ordinal and raw OCR without prefilling an uncertain price", () => {
  state.values.lineItems[0].draftKey = "source:9";
  state.values.lineItems[0].unitPrice = "";
  state.fields = [{ ...state.values.lineItems[0], formKey: "stable-9" }];
  state.sourceRows = {
    "source:9": { sourceLineNo: 9, rawRowText: "9 Печать 1671", missingFields: ["unitPrice"] },
  };
  const tree = render();
  expect(findElement(tree, (element) => element.props.children === "9 Печать 1671")).toBeDefined();
  expect(findElement(tree, (element) => element.props.children === "row:9")).toBeDefined();
  const textField = findElement(tree, (element) => element.props.name === "lineItems.0.unitPrice");
  expect(textField?.props.unrecognized).toBe("unrecognized");
  const field = (textField?.type as (props: unknown) => Element)(textField?.props);
  const inputTree = (field.props.render as (args: unknown) => unknown)({ field: { value: "" } });
  expect(
    findElement(
      inputTree,
      (element) => element.props.value === "" && element.props.placeholder === "unrecognized",
    ),
  ).toBeDefined();
  expect(state.values.lineItems[0].unitPrice).toBe("");
  const recognizedTree = (field.props.render as (args: unknown) => unknown)({
    field: { value: "16.71" },
  });
  expect(
    findElement(recognizedTree, (element) => element.props.children === "unrecognized"),
  ).toBeUndefined();
});
