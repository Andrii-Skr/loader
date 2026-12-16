import { auth } from "@/auth";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Link, redirect } from "@/i18n/navigation";
import { type AppLocale, routing } from "@/i18n/routing";
import { getCounterpartyDirectory } from "@/lib/counterparties/manage";
import { getTranslations, setRequestLocale } from "next-intl/server";
import { CounterpartyDirectoryClient } from "./CounterpartyDirectoryClient";

export default async function CounterpartiesPage({
  params,
}: { params: Promise<{ locale: string }> }) {
  const { locale: raw } = await params;
  const locale = routing.locales.includes(raw as AppLocale)
    ? (raw as AppLocale)
    : routing.defaultLocale;
  setRequestLocale(locale);
  const session = await auth();
  if (!session?.user) redirect({ href: "/login", locale });
  const [t, entries] = await Promise.all([
    getTranslations({ locale, namespace: "Counterparties" }),
    getCounterpartyDirectory(),
  ]);
  return (
    <Card className="grid min-w-0 gap-5 rounded-[24px] p-4 sm:rounded-[32px] sm:p-6 lg:p-8">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="font-[family-name:var(--font-display)] text-2xl [overflow-wrap:anywhere] sm:text-3xl">
            {t("title")}
          </h1>
          <p className="muted mt-1.5 max-w-2xl text-sm">{t("description")}</p>
        </div>
        <Button asChild className="min-h-11 sm:min-h-9" size="sm" variant="outline">
          <Link href="/dashboard">{t("back")}</Link>
        </Button>
      </div>
      <CounterpartyDirectoryClient entries={entries} />
    </Card>
  );
}
