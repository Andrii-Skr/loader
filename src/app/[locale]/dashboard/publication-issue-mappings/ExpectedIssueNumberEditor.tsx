"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { Ellipsis, Plus } from "lucide-react";
import { useTranslations } from "next-intl";
import { useId, useState } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { manualExpectedIssueNumberSchema } from "@/lib/publication-mappings/receipt-number";

export function ExpectedIssueNumberEditor({
  number,
  onChange,
}: {
  number?: string;
  onChange: (number: string | null) => void;
}) {
  const t = useTranslations("PublicationMappings.receipt");
  const [open, setOpen] = useState(false);
  const errorId = useId();
  const form = useForm<{ number: string }>({
    resolver: zodResolver(
      z.object({ number: manualExpectedIssueNumberSchema(t("invalidNumber")) }),
    ),
    defaultValues: { number: number ?? "" },
  });
  const error = form.formState.errors.number?.message;
  const triggerLabel = t(number ? "numberActions" : "enterNumber");

  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen) => {
        if (nextOpen) form.reset({ number: number ?? "" });
        setOpen(nextOpen);
      }}
    >
      <TooltipProvider>
        <Tooltip>
          <TooltipTrigger asChild>
            <PopoverTrigger asChild>
              <Button
                aria-label={triggerLabel}
                className="aria-expanded:bg-[color:var(--panel)] max-lg:size-11"
                size="icon"
                type="button"
                variant="ghost"
              >
                {number ? <Ellipsis aria-hidden="true" /> : <Plus aria-hidden="true" />}
              </Button>
            </PopoverTrigger>
          </TooltipTrigger>
          <TooltipContent>{triggerLabel}</TooltipContent>
        </Tooltip>
      </TooltipProvider>
      <PopoverContent
        align="end"
        aria-label={t("numberLabel")}
        className="max-w-[var(--radix-popover-content-available-width)]"
      >
        <form
          className="grid gap-3"
          onSubmit={form.handleSubmit(({ number: value }) => {
            onChange(value);
            setOpen(false);
          })}
        >
          <label className="grid gap-1 text-sm">
            {t("numberLabel")}
            <Input
              {...form.register("number")}
              aria-describedby={error ? errorId : undefined}
              aria-invalid={Boolean(error)}
              maxLength={160}
              placeholder={t("numberExample")}
            />
          </label>
          {error ? (
            <p className="text-sm text-destructive" id={errorId} role="alert">
              {error}
            </p>
          ) : null}
          <div className="flex flex-wrap justify-end gap-2">
            {number ? (
              <Button
                className="mr-auto max-lg:min-h-11"
                onClick={() => {
                  onChange(null);
                  setOpen(false);
                }}
                size="sm"
                type="button"
                variant="ghost"
              >
                {t("removeNumber")}
              </Button>
            ) : null}
            <Button className="max-lg:min-h-11" size="sm" type="submit">
              {t("applyNumber")}
            </Button>
          </div>
        </form>
      </PopoverContent>
    </Popover>
  );
}
