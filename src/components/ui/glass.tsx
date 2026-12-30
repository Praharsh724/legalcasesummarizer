import * as React from "react";
import { cn } from "@/lib/utils";

export function GlassCard({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("glass-card", className)} {...props} />;
}

export function GlassPanel({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("glass-panel", className)} {...props} />;
}

export type StatusTone = "neutral" | "info" | "success" | "warning" | "danger";

const TONE_CLASSES: Record<StatusTone, string> = {
  neutral:
    "bg-slate-500/15 text-slate-700 dark:text-slate-200 border-slate-400/30",
  info: "bg-sky-500/15 text-sky-800 dark:text-sky-200 border-sky-400/40",
  success:
    "bg-emerald-500/15 text-emerald-800 dark:text-emerald-200 border-emerald-400/40",
  warning:
    "bg-amber-500/15 text-amber-800 dark:text-amber-200 border-amber-400/40",
  danger:
    "bg-rose-500/15 text-rose-800 dark:text-rose-200 border-rose-400/40",
};

export function GlassStatusBadge({
  tone = "neutral",
  icon,
  children,
  className,
}: {
  tone?: StatusTone;
  icon?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium backdrop-blur-sm",
        TONE_CLASSES[tone],
        className
      )}
    >
      {icon}
      <span>{children}</span>
    </span>
  );
}
