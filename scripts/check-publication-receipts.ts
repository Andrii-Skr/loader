import { setTimeout } from "node:timers/promises";

import { prisma } from "@/lib/prisma";
import { runDailyReceiptCheck } from "@/lib/publication-mappings/receipt-check-job";
import { getDueReceiptCheckDate } from "@/lib/publication-mappings/receipt-check-schedule";

const stop = new AbortController();
process.once("SIGTERM", () => stop.abort());
process.once("SIGINT", () => stop.abort());

let observedDate: string | null = null;

while (!stop.signal.aborted) {
  try {
    const date = getDueReceiptCheckDate(new Date());
    if (date && date !== observedDate) {
      const result = await runDailyReceiptCheck(date);
      if (result.status !== "busy") observedDate = date;

      if (result.status === "completed") {
        console.info("Publication receipt check completed", { date, ...result.counts });
      }
      if (result.status === "failed") {
        console.error("Publication receipt check failed", { date, error: result.error });
      }
    }
  } catch (error) {
    console.error("Publication receipt check failed", error);
  }

  if (!stop.signal.aborted) {
    await setTimeout(30_000, undefined, { signal: stop.signal }).catch((error: unknown) => {
      if (!stop.signal.aborted) throw error;
    });
  }
}

await prisma.$disconnect();
