import { getTranslations, setRequestLocale } from "next-intl/server";
import type { ReactNode } from "react";

import { logout } from "@/app/actions/auth";
import { auth } from "@/auth";
import { AccountMenu } from "@/components/layout/account-menu";
import { HeaderControls } from "@/components/layout/header-controls";
import { Card } from "@/components/ui/card";
import { Link, redirect } from "@/i18n/navigation";
import { type AppLocale, routing } from "@/i18n/routing";

export default async function LocalizedDashboardLayout({
  children,
  params,
}: Readonly<{
  children: ReactNode;
  params: Promise<{ locale: string }>;
}>) {
  const { locale: rawLocale } = await params;
  const locale = routing.locales.includes(rawLocale as AppLocale)
    ? (rawLocale as AppLocale)
    : routing.defaultLocale;
  setRequestLocale(locale);

  const session = await auth();
  const user = session?.user;

  if (!user) {
    redirect({ href: "/login", locale });
    return null;
  }

  const [common, accounts] = await Promise.all([
    getTranslations({ locale, namespace: "Common" }),
    getTranslations({ locale, namespace: "UserCreation" }),
  ]);
  const userLabel = user.name ?? user.login ?? common("unknownUser");
  const roleLabel = accounts(`roles.${user.role ?? "OPERATOR"}`);

  return (
    <div className="min-h-dvh pt-3 pb-10 sm:pt-6">
      <div className="shell grid min-w-0 gap-4 sm:gap-5">
        <Card className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-3 rounded-[24px] p-3.5 sm:px-5 lg:grid-cols-[minmax(0,1fr)_auto_auto]">
          <div className="grid min-w-0 gap-0.5">
            <Link
              className="w-fit max-w-full truncate font-[family-name:var(--font-display)] text-xl sm:text-[1.6rem]"
              href="/dashboard"
              locale={locale}
            >
              {common("appName")}
            </Link>
            <span className="muted truncate text-xs sm:text-sm">
              {userLabel} · {roleLabel}
            </span>
          </div>
          <HeaderControls
            className="col-span-2 row-start-2 lg:col-span-1 lg:col-start-2 lg:row-start-1"
            currentLocale={locale}
            headerControlsLabel={common("headerControlsLabel")}
            languageLabel={common("language")}
            localeLabels={{
              en: common("localeEn"),
              ru: common("localeRu"),
              uk: common("localeUk"),
            }}
            themeLabel={common("theme")}
            themeLabels={{
              dark: common("themeDark"),
              light: common("themeLight"),
              system: common("themeSystem"),
            }}
          />
          <div className="col-start-2 row-start-1 lg:col-start-3">
            <AccountMenu
              canAddUser={user.role === "ADMIN"}
              locale={locale}
              logoutAction={logout.bind(null, locale)}
            />
          </div>
        </Card>
        {children}
      </div>
    </div>
  );
}
