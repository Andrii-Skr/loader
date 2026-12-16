import { getTranslations, setRequestLocale } from "next-intl/server";

import { LoginForm } from "@/app/(auth)/login/LoginForm";
import { auth } from "@/auth";
import { Card } from "@/components/ui/card";
import { redirect } from "@/i18n/navigation";
import { type AppLocale, routing } from "@/i18n/routing";

export default async function LocalizedLoginPage({
  params,
}: {
  params: Promise<{ locale: string }>;
}) {
  const { locale: rawLocale } = await params;
  const locale = routing.locales.includes(rawLocale as AppLocale)
    ? (rawLocale as AppLocale)
    : routing.defaultLocale;
  setRequestLocale(locale);

  const session = await auth();

  if (session) {
    redirect({ href: "/dashboard", locale });
  }

  const [t, common] = await Promise.all([
    getTranslations({ locale, namespace: "Login" }),
    getTranslations({ locale, namespace: "Common" }),
  ]);

  return (
    <main className="grid min-h-dvh place-items-center px-3 py-6 sm:px-6">
      <Card className="grid w-full max-w-6xl gap-5 rounded-[26px] p-3.5 sm:gap-7 sm:rounded-[36px] sm:p-7 lg:grid-cols-[minmax(0,1fr)_minmax(320px,400px)]">
        <section className="grid min-w-0 content-center gap-3 px-1.5 py-2 sm:px-2 sm:py-3 lg:gap-5 lg:px-6">
          <span className="eyebrow w-fit">{common("restrictedRoom")}</span>
          <h1 className="font-[family-name:var(--font-display)] text-[clamp(1.95rem,5vw,4.7rem)] leading-[1.05] tracking-[-0.04em] [overflow-wrap:anywhere]">
            {t("titleLine1")} <br className="hidden lg:block" />
            {t("titleLine2")} <br className="hidden lg:block" />
            {t("titleLine3")}
          </h1>
        </section>

        <section className="min-w-0 rounded-[20px] border border-[color:var(--line)] bg-[color:var(--panel-strong)] p-4 sm:rounded-[30px] sm:p-6">
          <div className="mb-4 grid gap-1.5 sm:mb-5">
            <h2 className="text-lg font-semibold">{t("formTitle")}</h2>
            <p className="muted text-sm">{t("formDescription")}</p>
          </div>
          <LoginForm locale={locale} />
        </section>
      </Card>
    </main>
  );
}
