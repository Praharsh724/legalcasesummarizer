'use client';

import React, { useState } from "react";
import Image from "next/image";
import { cn } from "@/lib/utils";

export const LEGALASSIST_LOGO_PATH = "/brand/legalassist-logo.webp";

interface LegalAssistLogoProps {
  variant?: "full" | "symbol";
  className?: string;
  height?: number;
}

/**
 * Renders the official LegalAssist brand asset from public/brand/legalassist-logo.webp
 * without redrawing, recoloring, or distorting its proportions.
 * If the asset has not yet been placed in public/brand/, renders an accessible text fallback
 * rather than substituting a fabricated logo.
 */
export function LegalAssistLogo({
  variant = "full",
  className,
  height = 40,
}: LegalAssistLogoProps) {
  const [assetMissing, setAssetMissing] = useState(false);

  if (assetMissing) {
    return (
      <span
        className={cn(
          "inline-flex items-center font-serif font-semibold tracking-tight text-current",
          variant === "symbol" ? "text-lg px-1" : "text-xl",
          className
        )}
      >
        {variant === "symbol" ? "L" : "LegalAssist"}
      </span>
    );
  }

  if (variant === "symbol") {
    return (
      <span
        className={cn(
          "relative inline-block overflow-hidden rounded-lg shrink-0",
          className
        )}
        style={{ width: height, height }}
      >
        <Image
          src={LEGALASSIST_LOGO_PATH}
          alt="LegalAssist"
          width={height * 3}
          height={height}
          unoptimized
          onError={() => setAssetMissing(true)}
          className="h-full w-auto max-w-none object-cover object-left"
        />
      </span>
    );
  }

  return (
    <span className={cn("inline-flex items-center shrink-0", className)}>
      <Image
        src={LEGALASSIST_LOGO_PATH}
        alt="LegalAssist — AI Legal Assistant"
        width={Math.round(height * 3.4)}
        height={height}
        unoptimized
        onError={() => setAssetMissing(true)}
        style={{ height, width: "auto" }}
        className="object-contain"
      />
    </span>
  );
}
