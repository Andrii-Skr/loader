import { getLocale, getTranslations, setRequestLocale } from "next-intl/server";

import { auth } from "@/auth";
import { buttonVariants } from "@/components/ui/button";
import { Link } from "@/i18n/navigation";
import { type AppLocale, routing } from "@/i18n/routing";

export default async function LocalizedNotFound() {
  const rawLocale = await getLocale();
  const locale = routing.locales.includes(rawLocale as AppLocale)
    ? (rawLocale as AppLocale)
    : routing.defaultLocale;
  setRequestLocale(locale);

  const [t, session] = await Promise.all([
    getTranslations({ locale, namespace: "Common" }),
    auth(),
  ]);
  const href = session ? "/dashboard" : "/login";

  return (
    <main className="grid min-h-dvh place-items-center px-3 py-6">
      <div className="panel grid w-full max-w-sm justify-items-center gap-4 rounded-[24px] p-5 text-center sm:p-7">
        <h1 className="font-[family-name:var(--font-display)] text-5xl tracking-[-0.04em]">404</h1>
        <p className="muted">{t("pageNotFound")}</p>
        <Link className={buttonVariants()} href={href} locale={locale}>
          {session ? t("goToDashboard") : t("goToLogin")}
        </Link>
      </div>
    </main>
  );
}
