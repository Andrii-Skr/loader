"use client";

import { CircleUserRound, LogOut, UserPlus } from "lucide-react";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Link } from "@/i18n/navigation";
import type { AppLocale } from "@/i18n/routing";

export function AccountMenu({
  canAddUser,
  locale,
  logoutAction,
}: {
  canAddUser: boolean;
  locale: AppLocale;
  logoutAction: () => Promise<void>;
}) {
  const t = useTranslations("Common");

  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          aria-label={t("account")}
          className="size-11 rounded-full"
          size="icon"
          type="button"
          variant="outline"
        >
          <CircleUserRound aria-hidden="true" className="size-5" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" aria-label={t("account")} className="grid w-60 gap-1 p-2">
        {canAddUser ? (
          <Button asChild className="justify-start" variant="ghost">
            <Link href="/dashboard/users/new" locale={locale}>
              <UserPlus aria-hidden="true" />
              {t("addUser")}
            </Link>
          </Button>
        ) : null}
        <form action={logoutAction}>
          <Button className="w-full justify-start" type="submit" variant="ghost">
            <LogOut aria-hidden="true" />
            {t("logout")}
          </Button>
        </form>
      </PopoverContent>
    </Popover>
  );
}
