'use client';

import React from "react";
import Image from "next/image";
import Link from "next/link";
import { ArrowLeft, ShieldCheck } from "lucide-react";
import { LegalAssistLogo } from "@/components/brand/legalassist-logo";

export function AuthEditorialShell({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <div className="min-h-screen grid grid-cols-1 lg:grid-cols-12 bg-[#F8F8F4] text-[#111B32]">
      {/* Left Editorial Brand Panel (Desktop) */}
      <div className="hidden lg:flex lg:col-span-6 relative flex-col justify-between bg-[#075B55] text-[#FFFFFF] p-12 overflow-hidden">
        <Image
          src="/images/courtroom-architecture.jpg"
          alt="Classical courthouse architecture"
          fill
          sizes="50vw"
          className="object-cover opacity-25"
          priority
        />
        <div className="absolute inset-0 bg-gradient-to-t from-[#111B32]/90 via-[#075B55]/75 to-[#075B55]/85" />

        <div className="relative z-10 flex items-center justify-between">
          <Link href="/" className="inline-flex items-center rounded-xl bg-white/95 px-3 py-1.5 shadow-sm">
            <LegalAssistLogo variant="full" height={34} />
          </Link>
          <Link
            href="/"
            className="inline-flex items-center gap-1.5 text-xs text-white/80 hover:text-white transition-colors"
          >
            <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
            Back to platform
          </Link>
        </div>

        <div className="relative z-10 max-w-lg space-y-5">
          <p className="text-xs font-semibold uppercase tracking-[0.22em] text-[#F36B52]">
            Private Counsel Workspace
          </p>
          <h1 className="font-serif text-4xl xl:text-5xl font-medium leading-[1.1] text-white">
            Your legal workspace.{" "}
            <span className="italic font-normal text-[#F8F8F4]/90">
              Thoughtfully
            </span>{" "}
            intelligent.
          </h1>
          <p className="text-base text-white/80 leading-relaxed">
            Access structured FILAC legal analysis, evidence-grounded research,
            and intelligent document workflows in one calm, private environment.
          </p>
        </div>

        <div className="relative z-10 pt-6 border-t border-white/15 flex items-center gap-2 text-xs text-white/75">
          <ShieldCheck className="h-4 w-4 text-[#F36B52] shrink-0" aria-hidden="true" />
          <span>
            Authenticated workspace isolation • Encrypted storage • Page-verified citations
          </span>
        </div>
      </div>

      {/* Right Authentication Panel */}
      <div className="lg:col-span-6 flex flex-col justify-between p-6 sm:p-10 lg:p-14 bg-[#F8F8F4]">
        <div className="flex items-center justify-between lg:hidden pb-6">
          <Link href="/" className="inline-flex items-center">
            <LegalAssistLogo variant="full" height={32} />
          </Link>
          <Link
            href="/"
            className="inline-flex items-center gap-1 text-xs text-[#6B7280] hover:text-[#111B32]"
          >
            <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
            Home
          </Link>
        </div>

        <div className="my-auto mx-auto w-full max-w-md glass-surface p-7 sm:p-9">
          {children}
        </div>

        <p className="pt-6 text-center text-xs text-[#6B7280]">
          LegalAssist • Structured FILAC &amp; Hybrid RAG Intelligence
        </p>
      </div>
    </div>
  );
}
