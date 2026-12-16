import { mkdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { readOcrDraft } from "@/lib/documents/ocr-draft";
import { prisma } from "@/lib/prisma";
import { expect, test } from "@playwright/test";
import { PDFDocument } from "pdf-lib";
import messages from "../messages/ru.json" with { type: "json" };

test("an unresolved OCR cell survives draft save and reload until explicitly corrected", async ({
  page,
}) => {
  const login = process.env.E2E_ADMIN_LOGIN ?? process.env.ADMIN_LOGIN;
  const password = process.env.E2E_ADMIN_PASSWORD ?? process.env.ADMIN_PASSWORD;
  if (!login || !password) throw new Error("Local E2E credentials are required");
  const [supplier, recipient] = await Promise.all([
    prisma.supplier.findFirstOrThrow(),
    prisma.recipient.findFirstOrThrow(),
  ]);
  const sourceFilePath = path.join(
    process.cwd(),
    "storage",
    "uploads",
    `e2e-partial-${crypto.randomUUID()}.pdf`,
  );
  const pdf = await PDFDocument.create();
  pdf.addPage().drawText("Incomplete OCR invoice source");
  await mkdir(path.dirname(sourceFilePath), { recursive: true });
  await writeFile(sourceFilePath, await pdf.save());
  const t = messages.DocumentReview;
  const rawText = "Original OCR document text; suspect unit price 1671";
  const rows = [1, 2].map((number) => ({
    rowKey: `source:${number}`,
    id: null,
    sourceLineNo: number,
    rawRowText: `${number} OCR source row ${number === 1 ? "suspect price 1671" : "known price 50"}`,
    values: {
      description: `E2E source row ${number}`,
      unitName: "шт",
      vatRate: "20%",
      quantity: "1",
      unitPrice: number === 1 ? null : "50",
      lineBaseAmount: "50",
      lineVatAmount: "10",
      lineTotalAmount: "60",
    },
  }));
  let documentId: number | undefined;
  const browserErrors: string[] = [];
  page.on("pageerror", (error) => browserErrors.push(error.message));
  try {
    const document = await prisma.document.create({
      data: {
        sourceFileName: "E2E partial invoice.pdf",
        sourceFilePath,
        documentTypeId: 2,
        documentContour: "RU",
        documentNumber: `E2E-PARTIAL-${crypto.randomUUID()}`,
        documentDate: new Date("2026-05-01"),
        supplierId: supplier.id,
        recipientId: recipient.id,
        currency: "RUB",
        baseAmount: "100",
        vatAmount: "20",
        totalAmount: "120",
        reviewRequired: true,
        extractionStatus: "NEEDS_REVIEW",
        rawText,
        ocrDraft: { version: 1, rows },
      },
    });
    documentId = document.id;
    const load = () =>
      prisma.document.findUniqueOrThrow({
        where: { id: document.id },
        include: { lineItems: { include: { externalMatches: true } } },
      });
    await page.goto("/ru/login");
    await page.getByLabel("Логин").fill(login);
    await page.getByLabel("Пароль").fill(password);
    await page.getByRole("button", { name: "Войти", exact: true }).click();
    await expect(page).toHaveURL(/\/ru\/dashboard\/?$/);
    await page.goto(`/ru/dashboard/documents/${document.id}/review`);
    const prices = page.getByLabel(t.price, { exact: true });
    await expect(prices).toHaveCount(2);
    await expect(prices.first()).toHaveValue("");
    await expect(prices.first()).toHaveAttribute("placeholder", t.unrecognized);
    await page.getByText(t.sourceRowText, { exact: true }).first().click();
    await expect(page.getByText(rows[0].rawRowText, { exact: true })).toBeVisible();
    await page.getByRole("button", { name: t.fillTotals, exact: true }).click();
    await expect(page.getByRole("alert").filter({ hasText: t.totalsUnknownFields })).toBeVisible();
    await expect(page.getByLabel(t.total, { exact: true }).last()).toHaveValue("120");
    await page
      .getByLabel(t.descriptionField, { exact: true })
      .first()
      .fill("E2E corrected description");
    await page.getByRole("button", { name: t.saveDraft, exact: true }).click();
    await expect(page.getByRole("status")).toContainText(t.draftSaved);
    const draft = await load();
    expect(draft.lineItems).toHaveLength(0);
    expect(readOcrDraft(draft.ocrDraft)?.rows[0]).toMatchObject({
      rowKey: "source:1",
      sourceLineNo: 1,
      rawRowText: rows[0].rawRowText,
      values: { description: "E2E corrected description", unitPrice: null },
    });
    await page.reload();
    await expect(prices.first()).toHaveValue("");
    await expect(page.getByLabel(t.descriptionField, { exact: true }).first()).toHaveValue(
      "E2E corrected description",
    );
    await page.getByText(t.sourceRowText, { exact: true }).first().click();
    await expect(page.getByText(rows[0].rawRowText, { exact: true })).toBeVisible();
    await page.getByRole("button", { name: t.confirm, exact: true }).click();
    await expect(page.getByRole("alert").first()).toBeVisible();
    const unresolved = await load();
    expect(unresolved.reviewRequired).toBe(true);
    expect(unresolved.lineItems).toHaveLength(0);
    expect(readOcrDraft(unresolved.ocrDraft)?.rows[0].values.unitPrice).toBeNull();
    await prices.first().fill("50");
    await page.getByRole("button", { name: t.confirm, exact: true }).click();
    await expect(page).toHaveURL(`/ru/dashboard/documents/${documentId}`);
    await expect(
      page.getByRole("cell", { name: "E2E corrected description", exact: true }),
    ).toBeVisible();
    const confirmed = await load();
    expect(confirmed.ocrDraft).toBeNull();
    expect(confirmed.extractionStatus).toBe("PROCESSED");
    expect(confirmed.reviewRequired).toBe(false);
    expect(confirmed.lineItems).toHaveLength(2);
    expect(confirmed.lineItems.find((line) => line.lineNo === 1)?.unitPrice.toString()).toBe("50");
    expect(confirmed.lineItems.find((line) => line.lineNo === 1)?.rawRowText).toBe(
      rows[0].rawRowText,
    );
    expect(confirmed.lineItems.every((line) => line.externalMatches.length === 0)).toBe(true);
    expect(confirmed.rawText).toBe(rawText);
    expect(browserErrors).toEqual([]);
  } finally {
    if (documentId !== undefined) await prisma.document.delete({ where: { id: documentId } });
    await unlink(sourceFilePath);
  }
});
