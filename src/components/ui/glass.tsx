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
    "bg-[#E5E7E2]/60 text-[#111B32] dark:bg-white/10 dark:text-[#F8F8F4] border-[#E5E7E2] dark:border-white/15",
  info: "bg-[#087C72]/12 text-[#075B55] dark:bg-[#087C72]/25 dark:text-[#86E2D9] border-[#087C72]/35",
  success:
    "bg-emerald-700/12 text-emerald-900 dark:bg-emerald-500/20 dark:text-emerald-200 border-emerald-700/30 dark:border-emerald-400/35",
  warning:
    "bg-[#F36B52]/12 text-[#B83B24] dark:bg-[#F36B52]/20 dark:text-[#FCA596] border-[#F36B52]/35",
  danger:
    "bg-rose-700/12 text-rose-900 dark:bg-rose-500/20 dark:text-rose-200 border-rose-700/30 dark:border-rose-400/35",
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
