"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { ChevronDown } from "lucide-react";
import { useLocale, useTranslations } from "next-intl";
import { type ReactNode, useEffect, useId, useState, useTransition } from "react";
import { type FieldPath, useFieldArray, useForm, useFormContext } from "react-hook-form";

import { updateDocumentReview } from "@/app/actions/document-review";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import {
  Form,
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { Link, useRouter } from "@/i18n/navigation";
import {
  type DocumentReviewData,
  type DocumentReviewValues,
  type ReviewPartyOption,
  createDocumentReviewSchema,
} from "@/lib/documents/review-schema";
import type { InferredInvoiceField } from "@/lib/pdf/types";
import {
  IncompleteReviewTotalsError,
  type ReviewTotalsPreview,
  previewReviewTotals,
} from "./review-totals";

const inferredFieldLabels = {
  quantity: "quantity",
  unitPrice: "price",
  lineBaseAmount: "base",
  lineVatAmount: "vat",
  lineTotalAmount: "total",
} as const satisfies Record<InferredInvoiceField, string>;

function ReviewTextField({
  name,
  label,
  type = "text",
  inputMode,
  multiline = false,
  unrecognized,
}: {
  name: FieldPath<DocumentReviewValues>;
  label: string;
  type?: string;
  inputMode?: "decimal";
  multiline?: boolean;
  unrecognized?: string;
}) {
  const { control } = useFormContext<DocumentReviewValues>();
  return (
    <FormField
      control={control}
      name={name}
      render={({ field }) => (
        <FormItem className="min-w-0">
          <FormLabel>{label}</FormLabel>
          <FormControl>
            {multiline ? (
              <Textarea
                {...field}
                value={String(field.value ?? "")}
                placeholder={unrecognized}
                className="min-h-20 min-w-0"
              />
            ) : (
              <Input
                {...field}
                value={String(field.value ?? "")}
                type={type}
                inputMode={inputMode}
                placeholder={unrecognized}
                className="h-11 min-w-0 px-3 tabular-nums sm:h-12 sm:px-4"
              />
            )}
          </FormControl>
          {unrecognized && String(field.value ?? "").trim() === "" ? (
            <FormDescription>{unrecognized}</FormDescription>
          ) : null}
          <FormMessage />
        </FormItem>
      )}
    />
  );
}
function ReviewSelectField({
  name,
  label,
  options,
  numeric = false,
  placeholder,
}: {
  name: "contour" | "documentTypeId" | "supplierId" | "recipientId";
  label: string;
  options: Array<{ value: string; label: string }>;
  numeric?: boolean;
  placeholder: string;
}) {
  const { control } = useFormContext<DocumentReviewValues>();
  return (
    <FormField
      control={control}
      name={name}
      render={({ field }) => (
        <FormItem className="min-w-0">
          <FormLabel>{label}</FormLabel>
          <Select
            value={field.value ? String(field.value) : ""}
            onValueChange={(value) => field.onChange(numeric ? Number(value) : value)}
          >
            <FormControl>
              <SelectTrigger className="w-full min-w-0">
                <SelectValue placeholder={placeholder} />
              </SelectTrigger>
            </FormControl>
            <SelectContent>
              {options.map((option) => (
                <SelectItem value={option.value} key={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <FormMessage />
        </FormItem>
      )}
    />
  );
}

function ReviewSource({ title, children }: { title: string; children: ReactNode }) {
  const [expanded, setExpanded] = useState(false);
  const contentId = useId();

  return (
    <section
      aria-label={title}
      className="grid min-w-0 gap-3 rounded-2xl border border-[color:var(--line)] bg-[color:var(--panel)] p-2 xl:sticky xl:top-5 xl:rounded-none xl:border-0 xl:bg-transparent xl:p-0"
    >
      <h2 className="hidden text-lg font-semibold xl:block">{title}</h2>
      <Button
        type="button"
        variant="ghost"
        className="h-auto min-h-11 w-full justify-between px-2 whitespace-normal xl:hidden"
        aria-expanded={expanded}
        aria-controls={contentId}
        onClick={() => setExpanded((open) => !open)}
      >
        {title}
        <ChevronDown
          aria-hidden="true"
          className={expanded ? "rotate-180 transition-transform" : "transition-transform"}
        />
      </Button>
      <div
        id={contentId}
        className={expanded ? "grid min-w-0 gap-3" : "hidden min-w-0 gap-3 xl:grid"}
      >
        {children}
      </div>
    </section>
  );
}

export function DocumentReviewClient({
  data,
  suppliers,
  recipients,
}: { data: DocumentReviewData; suppliers: ReviewPartyOption[]; recipients: ReviewPartyOption[] }) {
  const t = useTranslations("DocumentReview");
  const locale = useLocale();
  const router = useRouter();
  const [navigating, startNavigation] = useTransition();
  const [feedback, setFeedback] = useState<{ kind: "error" | "success"; text: string } | null>(
    null,
  );
  const [totalsPreview, setTotalsPreview] = useState<ReviewTotalsPreview | null>(null);
  const form = useForm<DocumentReviewValues>({
    resolver: zodResolver(createDocumentReviewSchema((key) => t(`validation.${key}`))),
    defaultValues: data.values,
  });
  const { fields, append, remove } = useFieldArray({
    control: form.control,
    name: "lineItems",
    keyName: "formKey",
  });
  useEffect(() => {
    // A token from refreshed props belongs to the complete server snapshot.
    // Keep edits made during a refresh on their original optimistic-lock token.
    if (!form.formState.isDirty) form.reset(data.values);
  }, [data.values, form]);
  const busy = form.formState.isSubmitting || navigating;
  const sourceUrl = `/api/documents/${data.values.documentId}/source`;
  const partyOptions = (options: ReviewPartyOption[]) =>
    options.map((party) => ({ value: String(party.id), label: `${party.name} · ${party.taxId}` }));
  const submit = async (values: DocumentReviewValues) => {
    setFeedback(null);
    try {
      const result = await updateDocumentReview({ locale, values });
      if (result.errorKey) {
        for (const [path, message] of Object.entries(result.fieldErrors ?? {}))
          form.setError(path as FieldPath<DocumentReviewValues>, { type: "server", message });
        setFeedback({ kind: "error", text: t(`errors.${result.errorKey}`) });
        return;
      }
      if (values.intent === "confirm") {
        startNavigation(() => router.replace(`/dashboard/documents/${values.documentId}`));
        return;
      }
      form.reset({
        ...values,
        expectedUpdatedAt: result.updatedAt ?? values.expectedUpdatedAt,
        lineItems: values.lineItems.map((row, index) => ({
          ...row,
          id: result.lineIds?.[index] ?? row.id,
          draftKey: result.draftKeys?.[index] ?? row.draftKey,
        })),
      });
      setFeedback({ kind: "success", text: t("draftSaved") });
      startNavigation(() => router.refresh());
    } catch {
      setFeedback({ kind: "error", text: t("errors.saveFailed") });
    }
  };
  const confirm = () => {
    form.setValue("intent", "confirm");
    void form.handleSubmit(submit, () => setFeedback({ kind: "error", text: t("fixErrors") }))();
  };
  const applyPreview = (preview: ReviewTotalsPreview) => {
    for (const field of ["baseAmount", "vatAmount", "totalAmount"] as const)
      form.setValue(field, preview[field].proposed, { shouldDirty: true, shouldValidate: true });
    setTotalsPreview(null);
  };
  const fillTotals = () => {
    try {
      const preview = previewReviewTotals(form.getValues());
      if (Object.values(preview).every((value) => value.difference === "0.00"))
        applyPreview(preview);
      else setTotalsPreview(preview);
    } catch (error) {
      setTotalsPreview(null);
      setFeedback({
        kind: "error",
        text: t(
          error instanceof IncompleteReviewTotalsError
            ? "totalsUnknownFields"
            : "validation.invalidNumber",
        ),
      });
    }
  };
  const applyTotals = () => {
    try {
      const latest = previewReviewTotals(form.getValues());
      // A preview belongs to the exact values the user saw. Refresh it after further edits.
      if (JSON.stringify(latest) !== JSON.stringify(totalsPreview)) {
        setTotalsPreview(latest);
        return;
      }
      applyPreview(latest);
    } catch (error) {
      setTotalsPreview(null);
      setFeedback({
        kind: "error",
        text: t(
          error instanceof IncompleteReviewTotalsError
            ? "totalsUnknownFields"
            : "validation.invalidNumber",
        ),
      });
    }
  };

  return (
    <div className="grid min-w-0 items-start gap-5 xl:grid-cols-[minmax(0,0.95fr)_minmax(0,1.05fr)]">
      <ReviewSource title={t("original")}>
        <p className="muted wrap-anywhere px-2 text-sm xl:px-0">{data.sourceFileName}</p>
        {data.hasSource ? (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 px-2 xl:px-0">
            <a
              className="inline-flex min-h-11 items-center text-sm underline underline-offset-4"
              href={`${sourceUrl}?download=1`}
            >
              {t("download")}
            </a>
            <a
              href={sourceUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex min-h-11 items-center text-sm underline underline-offset-4"
            >
              {t("openSource")}
            </a>
          </div>
        ) : null}
        {data.hasSource && /\.(?:pdf|png|jpe?g)$/iu.test(data.sourceFileName) ? (
          <iframe
            title={t("original")}
            src={sourceUrl}
            loading="lazy"
            className="h-[55svh] min-h-56 w-full min-w-0 rounded-2xl border border-[color:var(--line)] bg-white xl:h-[calc(100dvh-14rem)]"
          />
        ) : (
          <Card className="grid gap-3 p-4 sm:p-6">
            <p>{t(data.hasSource ? "downloadToCompare" : "missingSource")}</p>
          </Card>
        )}
      </ReviewSource>
      <Form {...form}>
        <form
          noValidate
          className="grid min-w-0 gap-4"
          onSubmit={(event) => {
            form.setValue("intent", "draft");
            void form.handleSubmit(submit, () =>
              setFeedback({ kind: "error", text: t("fixErrors") }),
            )(event);
          }}
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="text-lg font-semibold">{t("recognized")}</h2>
            <Badge>{t(data.reviewRequired ? "needsReview" : "processed")}</Badge>
          </div>
          {!data.isCurrent ? (
            <p role="alert" className="rounded-xl border border-[color:var(--line)] p-4">
              {t("errors.historicalVersion")}
            </p>
          ) : null}
          <fieldset disabled={busy || !data.isCurrent} className="contents">
            <Card className="grid min-w-0 gap-4 rounded-2xl p-3 sm:p-5">
              <h3 className="font-semibold">{t("header")}</h3>
              <div className="grid gap-4 sm:grid-cols-2">
                <ReviewSelectField
                  name="contour"
                  label={t("contour")}
                  placeholder={t("choose")}
                  options={[
                    { value: "RU", label: t("contourRu") },
                    { value: "UA", label: t("contourUa") },
                  ]}
                />
                <ReviewSelectField
                  name="documentTypeId"
                  label={t("type")}
                  placeholder={t("choose")}
                  numeric
                  options={[
                    { value: "2", label: t("invoice") },
                    { value: "1", label: t("taxInvoice") },
                  ]}
                />
                <ReviewTextField name="documentNumber" label={t("number")} />
                <ReviewTextField name="documentDate" label={t("date")} type="date" />
              </div>
              <ReviewTextField name="documentType" label={t("originalType")} />
              <ReviewSelectField
                name="supplierId"
                label={t("supplier")}
                placeholder={t("choose")}
                numeric
                options={partyOptions(suppliers)}
              />
              <ReviewSelectField
                name="recipientId"
                label={t("recipient")}
                placeholder={t("choose")}
                numeric
                options={partyOptions(recipients)}
              />
              <Link
                href="/dashboard/counterparties"
                className="inline-flex min-h-11 w-fit items-center text-sm underline underline-offset-4"
                target="_blank"
              >
                {t("manageParties")}
              </Link>
            </Card>
            <section className="grid min-w-0 gap-3" aria-label={t("lines")}>
              <h3 className="font-semibold">{t("lines")}</h3>
              {!fields.length ? <p className="muted text-sm">{t("emptyLines")}</p> : null}
              {form.formState.errors.lineItems?.root?.message ||
              form.formState.errors.lineItems?.message ? (
                <p role="alert" className="text-sm text-[color:var(--accent-strong)]">
                  {form.formState.errors.lineItems.root?.message ??
                    form.formState.errors.lineItems.message}
                </p>
              ) : null}
              {fields.map((row, index) => {
                const source = data.sourceRows?.[row.draftKey ?? `id:${row.id}`];
                return (
                  <Card className="grid min-w-0 gap-4 rounded-2xl p-3 sm:p-5" key={row.formKey}>
                    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                      <h4 className="font-semibold">
                        {t("row", { number: source?.sourceLineNo ?? index + 1 })}
                      </h4>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="min-h-11"
                        onClick={() => remove(index)}
                      >
                        {t("removeRow")}
                      </Button>
                    </div>
                    {source?.rawRowText ? (
                      <details className="text-sm">
                        <summary className="cursor-pointer py-3">{t("sourceRowText")}</summary>
                        <p className="whitespace-pre-wrap break-words text-[color:var(--ink-soft)]">
                          {source.rawRowText}
                        </p>
                      </details>
                    ) : null}
                    {source?.inferredFields?.length ? (
                      <p className="muted text-sm">
                        {t("calculatedFields", {
                          fields: source.inferredFields
                            .map((field) => t(inferredFieldLabels[field]))
                            .join(", "),
                        })}
                      </p>
                    ) : null}
                    <ReviewTextField
                      name={`lineItems.${index}.description`}
                      unrecognized={t("unrecognized")}
                      label={t("descriptionField")}
                      multiline
                    />
                    <div className="grid grid-cols-2 gap-x-3 gap-y-4 sm:gap-4">
                      <ReviewTextField
                        name={`lineItems.${index}.quantity`}
                        unrecognized={t("unrecognized")}
                        label={t("quantity")}
                        inputMode="decimal"
                      />
                      <ReviewTextField name={`lineItems.${index}.unitName`} label={t("unit")} />
                      <ReviewTextField
                        name={`lineItems.${index}.unitPrice`}
                        unrecognized={t("unrecognized")}
                        label={t("price")}
                        inputMode="decimal"
                      />
                      <ReviewTextField name={`lineItems.${index}.vatRate`} label={t("vatRate")} />
                      <ReviewTextField
                        name={`lineItems.${index}.lineBaseAmount`}
                        unrecognized={t("unrecognized")}
                        label={t("base")}
                        inputMode="decimal"
                      />
                      <ReviewTextField
                        name={`lineItems.${index}.lineVatAmount`}
                        unrecognized={t("unrecognized")}
                        label={t("vat")}
                        inputMode="decimal"
                      />
                      <ReviewTextField
                        name={`lineItems.${index}.lineTotalAmount`}
                        unrecognized={t("unrecognized")}
                        label={t("total")}
                        inputMode="decimal"
                      />
                    </div>
                  </Card>
                );
              })}
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                onClick={() =>
                  append({
                    id: null,
                    draftKey: crypto.randomUUID(),
                    description: "",
                    unitName: "",
                    quantity: "",
                    unitPrice: "",
                    vatRate: "",
                    lineBaseAmount: "",
                    lineVatAmount: "",
                    lineTotalAmount: "",
                  })
                }
              >
                {t("addRow")}
              </Button>
            </section>
            <Card className="grid min-w-0 gap-4 rounded-2xl p-3 sm:p-5">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <h3 className="font-semibold">{t("documentTotals")}</h3>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-auto min-h-11 whitespace-normal"
                  onClick={fillTotals}
                >
                  {t("fillTotals")}
                </Button>
              </div>
              {totalsPreview ? (
                <div
                  className="grid gap-3 rounded-xl border border-[color:var(--line)] p-3"
                  aria-live="polite"
                >
                  <p className="text-sm">{t("totalsPreviewWarning")}</p>
                  <div className="min-w-0 overflow-x-auto">
                    <table className="w-full border-separate border-spacing-x-2 border-spacing-y-1 text-left text-sm tabular-nums">
                      <thead>
                        <tr>
                          <th scope="col">{t("documentTotals")}</th>
                          <th scope="col">{t("totalsCurrent")}</th>
                          <th scope="col">{t("totalsProposed")}</th>
                          <th scope="col">{t("totalsDifference")}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {(
                          [
                            ["baseAmount", "base"],
                            ["vatAmount", "vat"],
                            ["totalAmount", "total"],
                          ] as const
                        ).map(([field, label]) => (
                          <tr key={field}>
                            <th scope="row">{t(label)}</th>
                            <td>{totalsPreview[field].current}</td>
                            <td>{totalsPreview[field].proposed}</td>
                            <td>{totalsPreview[field].difference}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    className="h-auto min-h-11 whitespace-normal"
                    onClick={applyTotals}
                  >
                    {t("applyTotals")}
                  </Button>
                </div>
              ) : null}
              <div className="grid grid-cols-2 gap-3 sm:gap-4">
                <ReviewTextField name="baseAmount" label={t("base")} inputMode="decimal" />
                <ReviewTextField name="vatAmount" label={t("vat")} inputMode="decimal" />
                <div className="col-span-2">
                  <ReviewTextField name="totalAmount" label={t("total")} inputMode="decimal" />
                </div>
              </div>
            </Card>
            <p id="document-review-confirmation-hint" className="muted text-sm">
              {t("confirmationHint")}
            </p>
            <div className="sticky bottom-[max(0.5rem,env(safe-area-inset-bottom))] z-10 grid gap-2 rounded-2xl border border-[color:var(--line)] bg-[color:var(--panel-strong)] p-2 shadow-lg sm:gap-3 sm:p-4">
              {feedback ? (
                <p
                  role={feedback.kind === "error" ? "alert" : "status"}
                  className="wrap-anywhere px-1 text-sm"
                >
                  {feedback.text}
                </p>
              ) : null}
              <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap sm:gap-3">
                <Button
                  type="submit"
                  variant="outline"
                  className="h-auto min-h-11 px-2 py-2 whitespace-normal sm:px-5"
                >
                  {t(busy ? "saving" : "saveDraft")}
                </Button>
                <Button
                  type="button"
                  className="h-auto min-h-11 px-2 py-2 whitespace-normal sm:px-5"
                  aria-describedby="document-review-confirmation-hint"
                  onClick={confirm}
                >
                  {t("confirm")}
                </Button>
              </div>
            </div>
          </fieldset>
        </form>
      </Form>
    </div>
  );
}
