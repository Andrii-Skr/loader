import { mkdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { prisma } from "@/lib/prisma";
import { expect, test } from "@playwright/test";
import { PDFDocument } from "pdf-lib";
import messages from "../messages/ru.json" with { type: "json" };

for (const { documentTypeId, contour } of [
  { documentTypeId: 1, contour: "RU" },
  { documentTypeId: 2, contour: "RU" },
  { documentTypeId: 2, contour: "UA" },
] as const) {
  test(`operator corrects, drafts and confirms ${contour} document type ${documentTypeId}`, async ({
    page,
  }) => {
    const login = process.env.E2E_ADMIN_LOGIN ?? process.env.ADMIN_LOGIN;
    const password = process.env.E2E_ADMIN_PASSWORD ?? process.env.ADMIN_PASSWORD;
    if (!login || !password) throw new Error("Local E2E credentials are required");
    const [supplier, recipient] = await Promise.all([
      prisma.supplier.findFirstOrThrow(),
      prisma.recipient.findFirstOrThrow(),
    ]);
    const t = messages.DocumentReview;
    const sourceFilePath = path.join(
      process.cwd(),
      "storage",
      "uploads",
      `e2e-review-${Date.now()}.pdf`,
    );
    const pdf = await PDFDocument.create();
    pdf.addPage().drawText("Invoice E2E original");
    await mkdir(path.dirname(sourceFilePath), { recursive: true });
    await writeFile(sourceFilePath, await pdf.save());
    const document = await prisma.document.create({
      data: {
        sourceFileName: `E2E review ${Date.now()}.pdf`,
        sourceFilePath,
        documentTypeId,
        documentContour: contour,
        documentNumber: `E2E-${Date.now()}`,
        documentDate: new Date("2026-05-01"),
        supplierId: supplier.id,
        recipientId: recipient.id,
        baseAmount: "100",
        vatAmount: "20",
        totalAmount: "120",
        currency: contour === "UA" ? "UAH" : "RUB",
        reviewRequired: true,
        extractionStatus: "NEEDS_REVIEW",
        rawText: "Original OCR text",
        lineItems: {
          create: {
            lineNo: 1,
            description: "E2E original row",
            quantity: "2",
            unitPrice: "50",
            vatRate: "20%",
            lineBaseAmount: "100",
            lineVatAmount: contour === "UA" ? "0" : "20",
            lineTotalAmount: contour === "UA" ? null : "120",
            rawRowText: "Original row text",
          },
        },
      },
    });
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    try {
      expect((await page.request.get(`/api/documents/${document.id}/source`)).status()).toBe(401);
      await page.goto("/ru/login");
      await page.getByLabel("Логин").fill(login);
      await page.getByLabel("Пароль").fill(password);
      await page.getByRole("button", { name: "Войти", exact: true }).click();
      await expect(page).toHaveURL(/\/ru\/dashboard\/?$/);
      await page.goto(`/ru/dashboard/documents/${document.id}`);
      await page.getByRole("link", { name: t.reviewLink, exact: true }).click();
      await expect(page.getByRole("heading", { name: t.title, exact: true })).toBeVisible();
      await page.screenshot({ path: "/tmp/loader-document-review.png", fullPage: false });
      const source = await page.request.get(`/api/documents/${document.id}/source`);
      expect(source.status()).toBe(200);
      expect(source.headers()["content-type"]).toBe("application/pdf");
      expect((await source.body()).subarray(0, 4).toString()).toBe("%PDF");
      if (contour === "RU" && documentTypeId === 2) {
        const total = page.getByLabel(t.total, { exact: true }).last();
        await total.fill("240");
        await page.getByRole("button", { name: t.fillTotals, exact: true }).click();
        await expect(page.getByText(t.totalsPreviewWarning, { exact: true })).toBeVisible();
        // Previewing a lower row sum must not silently replace the document's footer.
        await expect(total).toHaveValue("240");
        await page.getByRole("button", { name: t.applyTotals, exact: true }).click();
        await expect(total).toHaveValue("120.00");
      }
      await page.getByLabel(t.descriptionField, { exact: true }).fill("E2E corrected row");
      await page.getByRole("button", { name: t.saveDraft, exact: true }).click();
      await expect(page.getByRole("status")).toContainText(t.draftSaved);
      const draft = await prisma.document.findUniqueOrThrow({
        where: { id: document.id },
        include: { lineItems: true },
      });
      expect(draft.reviewRequired).toBe(true);
      expect(draft.lineItems[0].description).toBe("E2E corrected row");
      if (contour === "UA") {
        await page.getByRole("button", { name: t.fillTotals, exact: true }).click();
        await expect(page.getByLabel(t.vat, { exact: true }).last()).toHaveValue("20.00");
        await expect(page.getByLabel(t.total, { exact: true }).last()).toHaveValue("120.00");
      }
      await page.getByLabel(t.total, { exact: true }).last().fill("121");
      await page.getByRole("button", { name: t.confirm, exact: true }).click();
      await expect(page.getByRole("alert").first()).toBeVisible();
      expect(
        (await prisma.document.findUniqueOrThrow({ where: { id: document.id } })).reviewRequired,
      ).toBe(true);
      await page.getByLabel(t.total, { exact: true }).last().fill("120");
      await page.getByRole("button", { name: t.confirm, exact: true }).click();
      await expect(page).toHaveURL(`/ru/dashboard/documents/${document.id}`);
      await expect(
        page.getByRole("cell", { name: "E2E corrected row", exact: true }),
      ).toBeVisible();
      const confirmed = await prisma.document.findUniqueOrThrow({
        where: { id: document.id },
        include: { lineItems: true },
      });
      expect(confirmed.reviewRequired).toBe(false);
      expect(confirmed.extractionStatus).toBe("PROCESSED");
      expect(confirmed.rawText).toBe("Original OCR text");
      expect(confirmed.lineItems[0].rawRowText).toBe("Original row text");
      if (contour === "UA") {
        expect(confirmed.lineItems[0].lineVatAmount.toString()).toBe("0");
        expect(confirmed.lineItems[0].lineTotalAmount).toBeNull();
        expect(confirmed.vatAmount?.toString()).toBe("20");
      }
      await page.getByRole("link", { name: t.reviewLink, exact: true }).click();
      await expect(page.getByRole("heading", { name: t.title, exact: true })).toBeVisible();
      await page.getByRole("button", { name: t.saveDraft, exact: true }).click();
      await expect(page.getByRole("status")).toContainText(t.draftSaved);
      await expect(page.getByRole("button", { name: t.saveDraft, exact: true })).toBeEnabled();
      // Concurrent changes must not be overwritten by an already open form.
      await prisma.document.update({
        where: { id: document.id },
        data: { documentNumber: `${document.documentNumber}-updated` },
      });
      await page.getByLabel(t.number, { exact: true }).fill("stale browser value");
      await page.getByRole("button", { name: t.saveDraft, exact: true }).click();
      await expect(
        page.getByRole("alert").filter({ hasText: t.errors.staleDocument }),
      ).toBeVisible();
      expect(
        (await prisma.document.findUniqueOrThrow({ where: { id: document.id } })).documentNumber,
      ).toBe(`${document.documentNumber}-updated`);
      expect(errors).toEqual([]);
    } finally {
      await prisma.document.delete({ where: { id: document.id } });
      await unlink(sourceFilePath);
    }
  });
}
