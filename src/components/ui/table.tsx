import type * as React from "react";

import { cn } from "@/lib/utils";

function TableShell({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      className={cn(
        "min-w-0 max-w-full overflow-auto overscroll-x-contain rounded-[24px] border border-[color:var(--line)] bg-[color:var(--panel)]",
        className,
      )}
      {...props}
    />
  );
}

// Keep native table semantics when responsive layouts change the display values.
function Table({ className, role = "table", ...props }: React.ComponentProps<"table">) {
  return (
    <table
      className={cn("w-full caption-bottom border-collapse", className)}
      role={role}
      {...props}
    />
  );
}

function TableHeader({ className, role = "rowgroup", ...props }: React.ComponentProps<"thead">) {
  return <thead className={cn("[&_tr]:border-b", className)} role={role} {...props} />;
}

function TableBody({ className, role = "rowgroup", ...props }: React.ComponentProps<"tbody">) {
  return <tbody className={cn("[&_tr:last-child]:border-0", className)} role={role} {...props} />;
}

function TableRow({ className, role = "row", ...props }: React.ComponentProps<"tr">) {
  return (
    <tr
      className={cn("border-b border-[color:var(--line)] transition-colors", className)}
      role={role}
      {...props}
    />
  );
}

function TableHead({
  className,
  scope,
  role = scope === "row" || scope === "rowgroup" ? "rowheader" : "columnheader",
  ...props
}: React.ComponentProps<"th">) {
  return (
    <th
      className={cn(
        "px-4 py-[14px] text-left align-top text-[0.8rem] font-semibold tracking-[0.08em] text-[color:var(--ink)] uppercase",
        className,
      )}
      role={role}
      scope={scope}
      {...props}
    />
  );
}

function TableCell({ className, role = "cell", ...props }: React.ComponentProps<"td">) {
  return <td className={cn("px-4 py-[14px] align-top", className)} role={role} {...props} />;
}

function TableCaption({ className, ...props }: React.ComponentProps<"caption">) {
  return (
    <caption className={cn("mt-4 text-sm text-[color:var(--ink-soft)]", className)} {...props} />
  );
}

export { Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow, TableShell };
