import { Client } from "pg";

import { checkExpectedIssueReceipts } from "@/lib/publication-mappings/expected-issues";

const receiptCheckLockNamespace = 52931;

export const runDailyReceiptCheck = async (date: string) => {
  const database = new Client({
    connectionString: process.env.DATABASE_URL,
    connectionTimeoutMillis: 2_500,
  });

  try {
    await database.connect();
    await database.query("BEGIN");
    const lock = await database.query<{ acquired: boolean }>(
      "SELECT pg_try_advisory_xact_lock($1::int, $2::int) AS acquired",
      [receiptCheckLockNamespace, Number(date.replaceAll("-", ""))],
    );
    if (!lock.rows[0]?.acquired) return { status: "busy" } as const;

    const priorRun = await database.query(
      'SELECT 1 FROM "pdf_loader"."publication_receipt_check_runs" WHERE local_date = $1::date',
      [date],
    );
    if (priorRun.rowCount) return { status: "already-checked" } as const;

    console.info("Publication receipt check started", { date });
    const result = await checkExpectedIssueReceipts().then(
      (counts) => ({ status: "completed", counts }) as const,
      (error: unknown) => ({ status: "failed", error }) as const,
    );

    // A terminated process releases its lock. A finished attempt is recorded once, even on a handled failure.
    await database.query(
      'INSERT INTO "pdf_loader"."publication_receipt_check_runs" (local_date) VALUES ($1::date)',
      [date],
    );
    await database.query("COMMIT");
    return result;
  } finally {
    await database.end();
  }
};
