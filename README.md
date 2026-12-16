# Zenit Loader

Internal `Next.js` application scaffold for loading Ukrainian invoice PDFs into
an existing `PostgreSQL` database.

## Stack

- `Next.js` App Router
- `NextAuth` credentials auth
- `Prisma 7`
- `Tailwind CSS`
- `shadcn/ui`
- `Biome`
- `Vitest`

## Key Paths

- [auth.ts](auth.ts)
- [prisma/schema.prisma](prisma/schema.prisma)
- [src/app/(app)/dashboard/page.tsx](src/app/(app)/dashboard/page.tsx)
- [src/lib/pdf/parser.ts](src/lib/pdf/parser.ts)
- [src/lib/pdf/persist.ts](src/lib/pdf/persist.ts)

## Current State

- Auth and protected dashboard scaffolded.
- Prisma models include users, sessions, counterparties, documents, and line items.
- Invoice upload stores originals and extracts fields for the document registry.
- Local runtime config is expected in `.env.local`.
- Prisma CLI is configured via `prisma.config.ts` and generates the client into `src/generated/prisma`.

## Import invoices

Upload a PDF, PNG, JPEG or XLS in the dashboard. The application reads a usable PDF text layer
directly and uses OCR for scans and images. Rust OCR is enabled in the app and disabled when
`NODE_ENV=test`. The [OCR setup instructions](ocr/README.md) cover the standalone recognition tools.

If a counterparty needs confirmation, the upload form opens the directory selection. After
confirmation, Loader rechecks the other invoices awaiting confirmation in the same PDF.
When a Russian PDF packet includes a payment invoice and supporting documents, Loader keeps the
payment invoice pages and their continuations. XLS files use the spreadsheet parser.

## Rust OCR setup

The steps below apply when OCR is enabled. Scanned invoices can resolve a counterparty from a unique
directory name or known alias if its tax ID is missing or unreadable. A readable conflicting tax ID
or branch code prevents the name match. Loader checks publication titles and issues against the
configured external catalogue. An unavailable catalogue leaves the OCR rows available for review.

The Rust workflow accepts PDF, PNG and JPEG files up to 9 MiB. Loader saves the original, retains
observed rows and marks scanned documents for review. Unresolved numeric cells remain blank in the
review form. Calculated values are labeled and the original row text is available for comparison.
When Rust recognizes a new version of an existing document, Loader asks which version to keep active.

On macOS arm64, `pnpm dev` uses the Rust CLI and assets installed at the default paths in the
[OCR setup instructions](ocr/README.md). For PDF input, Loader looks for `pdfinfo` and `pdftoppm`
on the server's `PATH`. Set `LOADER_OCR_POPPLER_DIR` to their absolute directory if needed.
Development also looks in `tmp/ocr-assets/bin`.

For another installation or a production runtime, set all three server variables to paths that
the Loader process can read and execute as appropriate:

```dotenv
LOADER_OCR_BINARY=/opt/loader-ocr/loader-ocr
LOADER_OCR_MODELS_DIR=/opt/loader-ocr/models
LOADER_OCR_ORT_LIBRARY=/opt/loader-ocr/libonnxruntime.dylib
```

Use a binary and ONNX Runtime library built for the server's OS and architecture. The bundled
asset setup currently targets macOS arm64. When OCR is enabled, production installations without
Rust paths configured use the existing extractor when the PDF text layer cannot be verified.
`LOADER_PDF_OCR=rust` selects Rust as the PDF fallback, and `LOADER_PDF_OCR=legacy` selects the
existing extractor. PNG and JPEG require Rust. If Rust fails to run, Loader reports an OCR error.

## Browser E2E

Install Chromium once with `pnpm exec playwright install chromium`, then run `pnpm test:e2e`.
The test loads `.env.local` and uses `ADMIN_LOGIN`/`ADMIN_PASSWORD`; set
`E2E_ADMIN_LOGIN`/`E2E_ADMIN_PASSWORD` to override them. It starts `pnpm dev` on port 3000
when the app is not already running. `E2E_BASE_URL` overrides the URL.

The mapping scenario uses the eight files under `e2e/1` and `e2e/2`. It stops before
uploading if those documents already exist or required external catalogue candidates are
missing. After a run, it removes the documents it uploaded and restores affected local
mapping records. Run it without other users changing the same local records concurrently.

## Docker production deployment

Docker runs the application and the receipt check service. PostgreSQL remains an external dependency
and is never created by Compose. The container port is published on host `127.0.0.1` so a reverse proxy can provide the
public HTTPS endpoint.

The `receipt-check` service checks provisional publication issues once a day at 09:00 Europe/Kyiv.
It catches up on the same day after a restart and records the date in PostgreSQL when the attempt
finishes. The `prod-logs` target includes the receipt check results.

1. Create the runtime environment file and replace every placeholder with production values:

   ```bash
   cp .env.docker.example .env.docker
   ```

   Set `DATABASE_URL` to the external database hostname or IP address for the runtime user, and
   `MIGRATION_DATABASE_URL` to the same database and schema for the migration user. The migration
   user needs the permissions to modify the `pdf_loader` schema; the runtime user does not. Do not
   use `127.0.0.1` or `localhost`: from inside the container those addresses refer to the container
   itself. Include any required TLS option (for example, `sslmode=require`) in both connection URLs.
   Do not commit `.env.docker`.

   The runtime role needs `SELECT`, `INSERT`, `UPDATE`, and `DELETE` on
   `pdf_loader.expected_publication_issues`, plus `SELECT` and `INSERT` on
   `pdf_loader.publication_receipt_check_runs`. Use the existing default privileges for tables
   created by the migration role or grant these privileges after migration.

2. Deploy with Make (the command updates the current Git branch with `git pull --ff-only`, applies
   migrations, then builds, starts, and health-checks the application):

   ```bash
   make prod-deploy
   ```

   To deploy the files already present on the server without fetching Git updates, use:

   ```bash
   SKIP_GIT_PULL=1 make prod-deploy
   ```

   The Make targets use `.env.docker` by default. To use a file at another path, pass it explicitly:

   ```bash
   make prod-deploy ENV_FILE=/etc/zenit-loader/production.env
   ```

   `scripts/deploy-prod.sh` is the underlying command and can also be invoked directly. Available
   commands are `deploy`, `migrate`, `seed`, `up`, `down`, `restart`, `logs`, and `status`.

3. Common production operations:

   ```bash
   make prod-status
   make prod-logs
   make prod-migrate
   make prod-down
   ```

4. Create or reset the administrator configured through `ADMIN_LOGIN`, `ADMIN_PASSWORD`, and the
   optional `ADMIN_NAME` and `ADMIN_EMAIL` values in `.env.docker`:

   ```bash
   make prod-seed
   ```

   The command is safe to repeat: it updates the matching administrator instead of creating a
   duplicate.

Uploaded PDFs are stored in the `uploads` named Docker volume and survive container recreation.
The `/api/health` endpoint reports ready only when the primary PostgreSQL connection succeeds.
Configure the reverse proxy to forward the public HTTPS hostname to `http://127.0.0.1:3000`.

For nginx, set the request body limit in the application's existing `server` block to match
the 10 MB Server Actions limit in `next.config.ts`:

```nginx
client_max_body_size 10m;
```

Validate and reload the configuration with `sudo nginx -t && sudo systemctl reload nginx`.
The default nginx limit is 1 MB; larger uploads are rejected with HTTP 413 before reaching
the application. For example, `e2e/1/invoce/СФ-9899.xls` is 1,342,464 bytes and exceeds that
default. If the UI reports that the file could not be sent, check the upload request in the
browser Network panel and the reverse proxy error log for HTTP 413 or
`client intended to send too large body`.
# loader
