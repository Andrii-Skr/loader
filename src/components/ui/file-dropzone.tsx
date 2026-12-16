"use client";

import { FileUp } from "lucide-react";
import * as React from "react";

import { cn } from "@/lib/utils";

type FileDropzoneProps = Omit<
  React.ComponentProps<"input">,
  "type" | "onDragEnter" | "onDragLeave" | "onDragOver" | "onDrop"
> & {
  active?: boolean;
  hint: string;
  title: string;
  description: string;
  onFileSelect?: (files: File[]) => void;
  onDragEnter?: React.DragEventHandler<HTMLLabelElement>;
  onDragLeave?: React.DragEventHandler<HTMLLabelElement>;
  onDragOver?: React.DragEventHandler<HTMLLabelElement>;
  onDrop?: React.DragEventHandler<HTMLLabelElement>;
};

const FileDropzone = React.forwardRef<HTMLInputElement, FileDropzoneProps>(
  (
    {
      active = false,
      className,
      description,
      hint,
      id,
      onChange,
      onDragEnter,
      onDragLeave,
      onDragOver,
      onDrop,
      onFileSelect,
      title,
      ...props
    },
    ref,
  ) => {
    return (
      <div className={cn("grid gap-2", className)}>
        <input
          ref={ref}
          id={id}
          className="peer sr-only"
          type="file"
          onChange={(event) => {
            const files = Array.from(event.target.files ?? []);
            onFileSelect?.(files);
            onChange?.(event);
          }}
          {...props}
        />
        <label
          className={cn(
            "grid min-w-0 cursor-pointer grid-cols-[auto_minmax(0,1fr)] items-center gap-3 rounded-[24px] border-[1.5px] border-dashed border-[color:var(--line)] bg-[color:var(--panel-strong)] p-3.5 transition-[transform,border-color,background,box-shadow] duration-150 peer-focus-visible:ring-2 peer-focus-visible:ring-[color:var(--accent)] hover:-translate-y-px hover:border-[rgba(177,74,47,0.45)] hover:bg-[color:var(--panel)] hover:shadow-[0_18px_44px_rgba(32,22,12,0.1)] motion-reduce:transition-none motion-reduce:hover:translate-y-0 sm:gap-4 sm:p-[22px]",
            active &&
              "-translate-y-px border-[rgba(177,74,47,0.45)] bg-[color:var(--panel)] shadow-[0_18px_44px_rgba(32,22,12,0.1)]",
          )}
          htmlFor={id}
          onDragEnter={onDragEnter}
          onDragLeave={onDragLeave}
          onDragOver={onDragOver}
          onDrop={(event) => {
            const files = Array.from(event.dataTransfer.files ?? []);
            onFileSelect?.(files);
            onDrop?.(event);
          }}
        >
          <span className="grid size-10 place-items-center rounded-[14px] bg-[rgba(177,74,47,0.14)] text-[color:var(--accent-strong)] sm:size-[52px] sm:rounded-[18px]">
            <FileUp aria-hidden="true" className="size-5 sm:size-6" />
          </span>
          <span className="grid min-w-0 gap-1 break-words">
            <strong className="text-[color:var(--ink)]">{title}</strong>
            <span className="text-sm text-[color:var(--ink-soft)]">{description}</span>
            <span className="text-[0.92rem] text-[color:var(--accent-strong)]">{hint}</span>
          </span>
        </label>
      </div>
    );
  },
);

FileDropzone.displayName = "FileDropzone";

export { FileDropzone };
