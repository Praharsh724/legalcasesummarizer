'use client';

import React, { useState } from "react";
import Image from "next/image";
import Link from "next/link";
import { motion, useReducedMotion } from "motion/react";
import {
  ArrowRight,
  BookOpen,
  CheckCircle2,
  FileSearch,
  FileText,
  Layers,
  Menu,
  MessageSquareText,
  Scale,
  ShieldCheck,
  Sparkles,
  X,
} from "lucide-react";
import { LegalAssistLogo } from "@/components/brand/legalassist-logo";
import { Button } from "@/components/ui/button";
import { JellyRadio } from "@/components/ui/jelly-radio";

const CAPABILITIES = [
  {
    title: "Legal Judgment Analysis",
    description:
      "Deterministic PDF extraction and hierarchical legal segmentation preserve page and paragraph provenance across lengthy judgments.",
    icon: FileSearch,
    href: "#how-it-works",
  },
  {
    title: "FILAC Summarization",
    description:
      "Structured legal synthesis organized into Facts, Issues, Law, Application, and Conclusion with claim-level attribution.",
    icon: Scale,
    href: "#filac",
  },
  {
    title: "Evidence-Grounded Research",
    description:
      "Every finding links back to verbatim source passages, page numbers, and paragraph references for rapid counsel verification.",
    icon: BookOpen,
    href: "#showcase",
  },
  {
    title: "Case-Based Q&A",
    description:
      "Hybrid RAG retrieval combines structured FILAC knowledge and original document evidence to answer case-specific questions.",
    icon: MessageSquareText,
    href: "#qa",
  },
  {
    title: "Document Intelligence",
    description:
      "Durable background processing, checkpointed recovery, and pause/resume controls built for multi-hundred-page court records.",
    icon: Layers,
    href: "#how-it-works",
  },
] as const;

const FILAC_STAGES = [
  {
    key: "FACTS",
    label: "Facts",
    title: "Material Facts & Procedural Posture",
    summary:
      "Distills undisputed chronology, party allegations, and lower-court procedural history with exact page citations.",
    example:
      "Illustrative Example: The appellant entered into a supply agreement dated 14 March 2022. Following delayed delivery, notice of termination was issued on 19 August 2022 (Page 3, Para 6).",
  },
  {
    key: "ISSUES",
    label: "Issues",
    title: "Questions Framed for Determination",
    summary:
      "Isolates the precise legal and factual questions before the court without conflating party submissions with holdings.",
    example:
      "Illustrative Example: Whether time was of the essence under Section 55 of the Contract Act, and whether liquidated damages were enforceable absent proof of actual loss (Page 7, Para 14).",
  },
  {
    key: "LAW",
    label: "Law",
    title: "Governing Statutes & Precedents",
    summary:
      "Captures statutory provisions, constitutional principles, and binding judicial authorities cited by the bench.",
    example:
      "Illustrative Example: Sections 55 and 74 of the Indian Contract Act, 1872; principles governing reasonable compensation where damages are difficult to quantify (Page 11, Para 22).",
  },
  {
    key: "APPLICATION",
    label: "Application",
    title: "Judicial Reasoning & Synthesis",
    summary:
      "Traces how the court applied governing legal standards to the evidentiary record and weighed competing arguments.",
    example:
      "Illustrative Example: The bench held that acceptance of delayed partial shipments waived strict timelines, requiring fresh reasonable notice before rescission (Page 16, Para 31).",
  },
  {
    key: "CONCLUSION",
    label: "Conclusion",
    title: "Operative Disposition & Relief",
    summary:
      "Records the final order, decree modifications, costs, and directions with complete clarity.",
    example:
      "Illustrative Example: Appeal partly allowed; decree modified to award reasonable compensation with 6% simple interest from the date of institution (Page 21, Para 42).",
  },
] as const;

const SHOWCASE_TABS = [
  {
    id: "analysis",
    label: "Document Analysis",
    title: "Hierarchical Segmentation & Checkpoint Durability",
    description:
      "Long judgments are segmented cleanly at legal boundaries, analyzed with persistent checkpoints, and safely paused or resumed at any time.",
    highlight: "Page-level provenance • Durable job recovery • Multi-document queue",
  },
  {
    id: "filac",
    label: "FILAC Summary",
    title: "Five-Part Editorial Legal Briefing",
    description:
      "Review structured Facts, Issues, Law, Application, and Conclusion in a calm, distraction-free reading workspace built for counsel.",
    highlight: "Structured sections • Claim attribution • Exportable brief",
  },
  {
    id: "research",
    label: "Legal Research",
    title: "Dual-Collection Hybrid Retrieval",
    description:
      "Semantic 768-dimensional local Nomic embeddings pair with lexical matching across both FILAC knowledge and raw judgment passages.",
    highlight: "768-d pgvector index • HNSW cosine similarity • Dual-collection search",
  },
  {
    id: "qa",
    label: "Case-Based Q&A",
    title: "Answers Grounded in the Record",
    description:
      "Ask focused legal questions and inspect cited passages with page and paragraph references—or clear insufficiency notices when evidence is absent.",
    highlight: "No fabricated authority • Verbatim excerpts • Independent lifecycle",
  },
  {
    id: "evidence",
    label: "Evidence Explorer",
    title: "Trace Every Proposition to Its Source",
    description:
      "Audit every summarized claim against its supporting court passage so partners and associates can verify findings in seconds.",
    highlight: "Page & paragraph citations • Verbatim quotes • Audit-ready traceability",
  },
] as const;

const WORKFLOW_STEPS = [
  {
    step: "01",
    title: "Upload a legal judgment",
    description: "Drop a court judgment PDF into your private workspace with instant visibility.",
  },
  {
    step: "02",
    title: "Analyze the document",
    description: "Automated extraction and hierarchical legal segmentation preserve page structure.",
  },
  {
    step: "03",
    title: "Generate structured FILAC",
    description: "Synthesize Facts, Issues, Law, Application, and Conclusion with durable persistence.",
  },
  {
    step: "04",
    title: "Explore evidence",
    description: "Inspect grounded claims alongside verbatim passages and page references.",
  },
  {
    step: "05",
    title: "Ask case-based questions",
    description: "Query the judgment via Hybrid RAG once indexing completes in the background.",
  },
] as const;

export function LandingPage() {
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [activeFilacIdx, setActiveFilacIdx] = useState(0);
  const [activeShowcaseId, setActiveShowcaseId] = useState<string>(SHOWCASE_TABS[0].id);
  const shouldReduceMotion = useReducedMotion();

  const activeFilac = FILAC_STAGES[activeFilacIdx];
  const activeShowcase =
    SHOWCASE_TABS.find((t) => t.id === activeShowcaseId) ?? SHOWCASE_TABS[0];

  return (
    <div className="min-h-screen bg-[#F8F8F4] text-[#111B32] selection:bg-[#087C72]/20">
      {/* 4. Global Public Glass Navigation */}
      <header className="glass-navbar sticky top-0 z-50">
        <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8 py-3.5 flex items-center justify-between gap-4">
          <Link href="/" className="flex items-center gap-2.5">
            <LegalAssistLogo variant="full" height={36} />
          </Link>

          <nav
            aria-label="Primary navigation"
            className="hidden md:flex items-center gap-7 text-sm text-[#6B7280]"
          >
            <a href="#platform" className="hover:text-[#087C72] transition-colors">
              Platform
            </a>
            <a href="#capabilities" className="hover:text-[#087C72] transition-colors">
              Capabilities
            </a>
            <a href="#filac" className="hover:text-[#087C72] transition-colors">
              FILAC Analysis
            </a>
            <a href="#qa" className="hover:text-[#087C72] transition-colors">
              Case-Based Q&amp;A
            </a>
            <a href="#about" className="hover:text-[#087C72] transition-colors">
              About
            </a>
          </nav>

          <div className="hidden md:flex items-center gap-3">
            <Link href="/login">
              <Button
                variant="ghost"
                className="text-[#111B32] hover:bg-[#087C72]/10 rounded-[14px]"
              >
                Sign In
              </Button>
            </Link>
            <Link href="/signup">
              <Button className="bg-[#087C72] text-white hover:bg-[#075B55] px-5 rounded-[14px]">
                Get Started
              </Button>
            </Link>
          </div>

          <button
            type="button"
            className="md:hidden inline-flex items-center justify-center rounded-md p-2 text-[#111111] hover:bg-[#E4E2DB]/60"
            aria-label={mobileMenuOpen ? "Close menu" : "Open menu"}
            onClick={() => setMobileMenuOpen((v) => !v)}
          >
            {mobileMenuOpen ? <X className="h-5 w-5" /> : <Menu className="h-5 w-5" />}
          </button>
        </div>

        {mobileMenuOpen && (
          <div className="md:hidden border-t border-[#E4E2DB] bg-[#FBFAF6] px-4 py-4 space-y-3">
            <div className="flex flex-col space-y-2.5 text-sm text-[#111111]">
              <a href="#platform" onClick={() => setMobileMenuOpen(false)}>
                Platform
              </a>
              <a href="#capabilities" onClick={() => setMobileMenuOpen(false)}>
                AI Capabilities
              </a>
              <a href="#filac" onClick={() => setMobileMenuOpen(false)}>
                FILAC Analysis
              </a>
              <a href="#qa" onClick={() => setMobileMenuOpen(false)}>
                Case-Based Q&amp;A
              </a>
              <a href="#about" onClick={() => setMobileMenuOpen(false)}>
                About
              </a>
            </div>
            <div className="pt-3 border-t border-[#E4E2DB] flex items-center gap-2">
              <Link href="/login" className="flex-1">
                <Button variant="outline" className="w-full border-[#E4E2DB]">
                  Sign In
                </Button>
              </Link>
              <Link href="/signup" className="flex-1">
                <Button className="w-full bg-[#111111] text-[#F6F5EF]">
                  Get Started
                </Button>
              </Link>
            </div>
          </div>
        )}
      </header>

      {/* 3.2 Hero Section */}
      <section
        id="platform"
        className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8 pt-12 pb-20 lg:pt-20 lg:pb-28"
      >
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-12 lg:gap-10 items-center">
          <motion.div
            initial={shouldReduceMotion ? false : { opacity: 0, y: 14 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.45, ease: "easeOut" }}
            className="lg:col-span-6 min-w-0 space-y-7"
          >
            <p className="inline-flex items-center gap-2 text-xs font-semibold uppercase tracking-[0.22em] text-[#087C72]">
              <span className="h-px w-6 bg-[#F36B52]" aria-hidden="true" />
              AI-Powered Legal Intelligence
            </p>
            <h1 className="font-serif text-4xl sm:text-5xl lg:text-6xl font-medium leading-[1.08] tracking-tight text-[#111B32]">
              Clarity in Every{" "}
              <span className="italic font-normal text-[#087C72]">Complex</span>{" "}
              Legal Matter.
            </h1>
            <p className="text-base sm:text-lg text-[#6B7280] leading-relaxed max-w-xl">
              Transform complex legal judgments into structured insights through
              intelligent FILAC analysis and evidence-grounded legal research.
            </p>
            <div className="flex flex-wrap items-center gap-3.5 pt-1">
              <Link href="/signup">
                <Button
                  size="lg"
                  className="bg-[#087C72] text-white hover:bg-[#075B55] px-7 h-12 text-sm font-medium rounded-[14px]"
                >
                  Explore LegalAssist
                  <ArrowRight className="ml-2 h-4 w-4" aria-hidden="true" />
                </Button>
              </Link>
              <a href="#capabilities">
                <Button
                  size="lg"
                  variant="outline"
                  className="border-[#E5E7E2] bg-white/80 text-[#111B32] hover:bg-white px-7 h-12 text-sm font-medium rounded-[14px]"
                >
                  Discover the Platform
                </Button>
              </a>
            </div>
            <div className="pt-4 border-t border-[#E5E7E2] flex flex-wrap gap-x-6 gap-y-2 text-xs text-[#6B7280]">
              <span className="inline-flex items-center gap-1.5">
                <ShieldCheck className="h-3.5 w-3.5 text-[#087C72]" aria-hidden="true" />
                Structured FILAC Methodology
              </span>
              <span className="inline-flex items-center gap-1.5">
                <CheckCircle2 className="h-3.5 w-3.5 text-[#087C72]" aria-hidden="true" />
                Page &amp; Paragraph Provenance
              </span>
              <span className="inline-flex items-center gap-1.5">
                <Sparkles className="h-3.5 w-3.5 text-[#F36B52]" aria-hidden="true" />
                Hybrid RAG Grounding
              </span>
            </div>
          </motion.div>

          <div className="lg:col-span-6 min-w-0 space-y-4">
            <div className="hero-image-container border border-[#E5E7E2] bg-[#111B32] shadow-lg h-[340px] sm:h-[420px]">
              <Image
                src="/images/hero-legal-editorial.jpg"
                alt="Editorial legal consultation workspace with law volumes and natural lighting"
                fill
                sizes="(max-width: 1024px) 100vw, 50vw"
                className="object-cover object-center"
                priority
              />
            </div>

            {/* Clean Editorial FILAC Brief Card below the photograph */}
            <div className="rounded-[20px] border border-[#E5E7E2] bg-white/95 backdrop-blur-md p-5 shadow-sm border-l-4 border-l-[#087C72]">
              <div className="flex flex-wrap items-center justify-between gap-2 pb-2.5 border-b border-[#E5E7E2]">
                <span className="text-[11px] font-semibold uppercase tracking-[0.18em] text-[#087C72]">
                  Illustrative FILAC Brief
                </span>
                <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-[#111B32]">
                  <FileText className="h-3.5 w-3.5 text-[#F36B52] shrink-0" aria-hidden="true" />
                  <span>Page-Verified Excerpt</span>
                </span>
              </div>
              <p className="mt-3 text-xs sm:text-sm text-[#111B32] leading-relaxed">
                <span className="font-serif italic font-medium text-[#087C72]">
                  Application:
                </span>{" "}
                The bench determined that contractual notice requirements were
                satisfied prior to termination{" "}
                <span className="text-[#6B7280]">(Page 14, Para 28).</span>
              </p>
            </div>
          </div>
        </div>
      </section>

      {/* 3.3 Platform Capabilities */}
      <section
        id="capabilities"
        className="border-t border-[#E4E2DB] bg-[#FBFAF6] py-20 lg:py-24"
      >
        <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8 space-y-12">
          <div className="max-w-2xl space-y-3">
            <p className="text-xs font-semibold uppercase tracking-[0.2em] text-[#686B70]">
              Platform Capabilities
            </p>
            <h2 className="font-serif text-3xl sm:text-4xl lg:text-5xl font-medium leading-tight text-[#111111]">
              Intelligence designed for{" "}
              <span className="italic font-normal text-[#5C4B2C]">complex</span>{" "}
              legal work.
            </h2>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
            {CAPABILITIES.map((cap) => {
              const Icon = cap.icon;
              return (
                <a
                  key={cap.title}
                  href={cap.href}
                  className="group rounded-xl border border-[#E4E2DB] bg-[#F6F5EF]/60 p-6 transition-all duration-200 hover:border-[#C5AD83] hover:bg-[#FBFAF6] hover:shadow-md flex flex-col justify-between gap-5"
                >
                  <div className="space-y-4">
                    <span className="inline-flex h-10 w-10 items-center justify-center rounded-lg border border-[#E4E2DB] bg-[#FBFAF6] text-[#111111] group-hover:border-[#C5AD83] group-hover:text-[#5C4B2C] transition-colors">
                      <Icon className="h-4 w-4" aria-hidden="true" />
                    </span>
                    <div className="space-y-2">
                      <h3 className="font-serif text-xl font-medium text-[#111111]">
                        {cap.title}
                      </h3>
                      <p className="text-sm text-[#686B70] leading-relaxed">
                        {cap.description}
                      </p>
                    </div>
                  </div>
                  <span className="inline-flex items-center text-xs font-medium text-[#111111] group-hover:text-[#5C4B2C]">
                    Learn more
                    <ArrowRight className="ml-1.5 h-3.5 w-3.5 transition-transform group-hover:translate-x-0.5" />
                  </span>
                </a>
              );
            })}
          </div>
        </div>
      </section>

      {/* 5.3 FILAC Feature Section with JellyRadio */}
      <section
        id="filac"
        className="border-t border-[#E5E7E2] bg-[#F8F8F4] py-20 lg:py-24"
      >
        <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8 space-y-10">
          <div className="max-w-2xl space-y-4">
            <p className="text-xs font-semibold uppercase tracking-[0.2em] text-[#087C72]">
              Structured Methodology
            </p>
            <h2 className="font-serif text-3xl sm:text-4xl font-medium leading-tight text-[#111B32]">
              From complex judgments to{" "}
              <span className="italic font-normal text-[#087C72]">
                structured
              </span>{" "}
              legal clarity.
            </h2>
            <p className="text-sm sm:text-base text-[#6B7280] leading-relaxed">
              Every uploaded judgment is distilled into five disciplined legal
              dimensions. Demonstration excerpts below are illustrative only and
              do not constitute legal advice.
            </p>
          </div>

          <JellyRadio
            items={FILAC_STAGES.map((s) => s.label)}
            value={activeFilac.label}
            onChange={(_, idx) => setActiveFilacIdx(idx)}
            chipColor="#087C72"
            activeColor="#FFFFFF"
            textColor="#FFFFFF"
            activeTextColor="#111B32"
            size="md"
            gap={8}
            radius={18}
            ariaLabel="FILAC methodology stages"
          />

          <div className="glass-surface p-7 sm:p-10 space-y-6">
            <div className="flex items-center justify-between border-b border-[#E5E7E2] pb-4">
              <span className="text-xs font-semibold uppercase tracking-[0.2em] text-[#087C72]">
                Stage 0{activeFilacIdx + 1} • {activeFilac.label}
              </span>
              <span className="text-xs text-[#6B7280]">
                Illustrative Structure
              </span>
            </div>
            <div className="space-y-3">
              <h3 className="font-serif text-2xl sm:text-3xl font-medium text-[#111B32]">
                {activeFilac.title}
              </h3>
              <p className="text-sm sm:text-base text-[#6B7280] leading-relaxed">
                {activeFilac.summary}
              </p>
            </div>
            <div className="rounded-[18px] border border-[#E5E7E2] bg-[#F8F8F4] p-5 space-y-2">
              <p className="text-[11px] font-semibold uppercase tracking-[0.18em] text-[#F36B52]">
                Sample Grounded Output
              </p>
              <p className="text-sm text-[#111B32] leading-relaxed italic font-serif">
                {activeFilac.example}
              </p>
            </div>
          </div>
        </div>
      </section>

      {/* 5.4 Case-Based Q&A Dark Section */}
      <section id="qa" className="bg-[#075B55] text-[#FFFFFF] py-20 lg:py-24">
        <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8 space-y-12">
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-10 items-center">
            <div className="lg:col-span-6 space-y-5">
              <p className="text-xs font-semibold uppercase tracking-[0.22em] text-[#F36B52]">
                Hybrid RAG Architecture
              </p>
              <h2 className="font-serif text-3xl sm:text-4xl lg:text-5xl font-medium leading-tight">
                Ask deeper questions.{" "}
                <span className="italic font-normal text-[#F8F8F4]/90">Find</span>{" "}
                evidence-backed answers.
              </h2>
              <p className="text-sm sm:text-base text-white/80 leading-relaxed max-w-xl">
                LegalAssist retrieves across both structured FILAC findings and
                original document chunks so every answer is anchored to verifiable
                page and paragraph citations.
              </p>
              <div className="relative h-56 overflow-hidden rounded-[20px] border border-white/15">
                <Image
                  src="/images/courtroom-architecture.jpg"
                  alt="Dark classical courthouse colonnade with warm architectural lighting"
                  fill
                  sizes="(max-width: 1024px) 100vw, 50vw"
                  className="object-cover opacity-90"
                />
              </div>
            </div>

            <div className="lg:col-span-6">
              <div className="rounded-[24px] border border-white/20 bg-[#111B32]/90 backdrop-blur-xl p-6 sm:p-8 space-y-5 shadow-2xl">
                <div className="flex items-center justify-between border-b border-white/10 pb-3">
                  <span className="text-xs font-semibold uppercase tracking-[0.18em] text-[#F36B52]">
                    Illustrative Demonstration
                  </span>
                  <span className="text-[11px] text-white/60">
                    Not live case data
                  </span>
                </div>
                <div className="space-y-1.5">
                  <p className="text-xs uppercase tracking-wider text-white/60">
                    Counsel Query
                  </p>
                  <p className="text-sm sm:text-base font-medium text-white">
                    “What standard did the court apply to determine whether the
                    termination notice was legally valid?”
                  </p>
                </div>
                <div className="rounded-xl border border-white/10 bg-white/5 p-4 space-y-2.5">
                  <p className="text-xs uppercase tracking-wider text-[#86E2D9]">
                    Grounded Answer
                  </p>
                  <p className="text-sm text-white/90 leading-relaxed">
                    The court held that reasonable written notice specifying the
                    breach and cure period was mandatory under the contract’s
                    termination clause before rescission could take effect.
                  </p>
                </div>
                <div className="space-y-2">
                  <p className="text-xs uppercase tracking-wider text-white/60">
                    Retrieved Evidence
                  </p>
                  <div className="rounded-lg border-l-2 border-[#F36B52] bg-white/5 pl-3 pr-3 py-2 text-xs text-white/85">
                    <span className="font-semibold text-[#F36B52]">
                      [ORIGINAL_EVIDENCE • Page 14 • Para 28]
                    </span>{" "}
                    “Clause 12.2 requires fourteen days’ written notice setting
                    out the default prior to termination...”
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* 5.5 Interactive Feature Showcase with JellyRadio */}
      <section
        id="showcase"
        className="border-t border-[#E5E7E2] bg-white py-20 lg:py-24"
      >
        <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8 space-y-10">
          <div className="space-y-2">
            <p className="text-xs font-semibold uppercase tracking-[0.2em] text-[#087C72]">
              Workspace Capabilities
            </p>
            <h2 className="font-serif text-3xl sm:text-4xl font-medium text-[#111B32]">
              Built for every stage of{" "}
              <span className="italic font-normal text-[#087C72]">case review</span>.
            </h2>
          </div>

          <JellyRadio
            items={SHOWCASE_TABS.map((t) => ({ label: t.label, value: t.id }))}
            value={activeShowcaseId}
            onChange={(val) => setActiveShowcaseId(val)}
            chipColor="#111B32"
            activeColor="#FFFFFF"
            textColor="#FFFFFF"
            activeTextColor="#087C72"
            size="md"
            gap={8}
            radius={18}
            ariaLabel="Platform capability showcase"
          />

          <div className="glass-surface p-7 sm:p-10 grid grid-cols-1 lg:grid-cols-12 gap-8 items-center">
            <div className="lg:col-span-7 space-y-4">
              <span className="text-xs font-semibold uppercase tracking-[0.18em] text-[#F36B52]">
                {activeShowcase.label}
              </span>
              <h3 className="font-serif text-2xl sm:text-3xl font-medium text-[#111B32]">
                {activeShowcase.title}
              </h3>
              <p className="text-sm sm:text-base text-[#6B7280] leading-relaxed">
                {activeShowcase.description}
              </p>
              <p className="text-xs font-medium text-[#087C72] pt-1">
                {activeShowcase.highlight}
              </p>
            </div>
            <div className="lg:col-span-5 flex lg:justify-end">
              <Link href="/signup">
                <Button className="bg-[#087C72] text-white hover:bg-[#075B55] px-6 h-11 rounded-[14px]">
                  Open in LegalAssist
                  <ArrowRight className="ml-2 h-4 w-4" aria-hidden="true" />
                </Button>
              </Link>
            </div>
          </div>
        </div>
      </section>

      {/* 3.7 How It Works */}
      <section
        id="about"
        className="border-t border-[#E4E2DB] bg-[#F6F5EF] py-20 lg:py-24"
      >
        <div id="how-it-works" className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8 space-y-12">
          <div className="max-w-2xl space-y-3">
            <p className="text-xs font-semibold uppercase tracking-[0.2em] text-[#686B70]">
              How It Works
            </p>
            <h2 className="font-serif text-3xl sm:text-4xl font-medium text-[#111111]">
              A disciplined workflow from{" "}
              <span className="italic font-normal text-[#5C4B2C]">upload</span>{" "}
              to insight.
            </h2>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-5">
            {WORKFLOW_STEPS.map((item) => (
              <div
                key={item.step}
                className="rounded-xl border border-[#E4E2DB] bg-[#FBFAF6] p-5 space-y-3"
              >
                <span className="font-serif text-2xl font-medium text-[#C5AD83]">
                  {item.step}
                </span>
                <h3 className="font-serif text-lg font-medium text-[#111111]">
                  {item.title}
                </h3>
                <p className="text-xs sm:text-sm text-[#686B70] leading-relaxed">
                  {item.description}
                </p>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* 5.7 Final CTA */}
      <section className="bg-[#111B32] text-[#FFFFFF] py-20">
        <div className="mx-auto max-w-4xl px-4 sm:px-6 text-center space-y-6">
          <p className="text-xs font-semibold uppercase tracking-[0.22em] text-[#F36B52]">
            LegalAssist Platform
          </p>
          <h2 className="font-serif text-3xl sm:text-5xl font-medium leading-tight">
            Bring clarity to your{" "}
            <span className="italic font-normal text-[#86E2D9]">legal workflow</span>.
          </h2>
          <p className="text-sm sm:text-base text-white/75 max-w-xl mx-auto">
            Create your workspace account to upload court judgments, generate
            validated FILAC summaries, and run evidence-grounded Q&amp;A.
          </p>
          <div className="pt-2 flex flex-wrap justify-center gap-3">
            <Link href="/signup">
              <Button
                size="lg"
                className="bg-[#087C72] text-white hover:bg-[#075B55] px-8 h-12 font-medium rounded-[14px]"
              >
                Get Started with LegalAssist
                <ArrowRight className="ml-2 h-4 w-4" aria-hidden="true" />
              </Button>
            </Link>
            <Link href="/login">
              <Button
                size="lg"
                variant="outline"
                className="border-white/20 bg-transparent text-white hover:bg-white/10 px-7 h-12 rounded-[14px]"
              >
                Sign In
              </Button>
            </Link>
          </div>
        </div>
      </section>

      {/* Footer */}
      <footer className="border-t border-[#E5E7E2] bg-white py-12 text-sm text-[#6B7280]">
        <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8 grid grid-cols-1 md:grid-cols-4 gap-8">
          <div className="space-y-3">
            <LegalAssistLogo variant="full" height={34} />
            <p className="text-xs leading-relaxed">
              Editorial legal intelligence for structured FILAC analysis and
              evidence-grounded case research.
            </p>
          </div>
          <div className="space-y-2">
            <p className="text-xs font-semibold uppercase tracking-wider text-[#111111]">
              Platform
            </p>
            <ul className="space-y-1.5 text-xs">
              <li><a href="#platform" className="hover:text-[#111111]">Overview</a></li>
              <li><a href="#capabilities" className="hover:text-[#111111]">AI Capabilities</a></li>
              <li><a href="#filac" className="hover:text-[#111111]">FILAC Analysis</a></li>
              <li><a href="#qa" className="hover:text-[#111111]">Case-Based Q&amp;A</a></li>
            </ul>
          </div>
          <div className="space-y-2">
            <p className="text-xs font-semibold uppercase tracking-wider text-[#111111]">
              Access
            </p>
            <ul className="space-y-1.5 text-xs">
              <li><Link href="/login" className="hover:text-[#111111]">Sign In</Link></li>
              <li><Link href="/signup" className="hover:text-[#111111]">Create Account</Link></li>
              <li><Link href="/forgot-password" className="hover:text-[#111111]">Password Recovery</Link></li>
            </ul>
          </div>
          <div className="space-y-2">
            <p className="text-xs font-semibold uppercase tracking-wider text-[#111111]">
              Governance
            </p>
            <ul className="space-y-1.5 text-xs">
              <li><span>Contact: support@legalassist.app</span></li>
              <li><span>Privacy Policy</span></li>
              <li><span>Terms of Service</span></li>
            </ul>
          </div>
        </div>
        <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8 mt-10 pt-6 border-t border-[#E4E2DB] flex flex-col sm:flex-row items-center justify-between gap-2 text-xs">
          <span>© {new Date().getFullYear()} LegalAssist. All rights reserved.</span>
          <span>FILAC Summarization &amp; Hybrid RAG</span>
        </div>
      </footer>
    </div>
  );
}
