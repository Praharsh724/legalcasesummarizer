'use client';

import React, { useEffect, useState } from "react";
import Link from "next/link";
import {
  ChevronLeft,
  ChevronRight,
  FileText,
  LayoutGrid,
  LogIn,
  LogOut,
  Menu,
  MessageSquareText,
  Moon,
  Sun,
  Upload,
  UserPlus,
  X,
} from "lucide-react";
import { LegalAssistLogo } from "@/components/brand/legalassist-logo";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export type WorkspaceNavSection = "overview" | "upload" | "documents" | "summaries";

interface AppShellProps {
  userEmail?: string | null;
  authLoading?: boolean;
  onLogout?: () => void;
  activeSection?: WorkspaceNavSection;
  onSelectSection?: (section: WorkspaceNavSection) => void;
  activeCaseLabel?: string | null;
  children?: React.ReactNode;
}

export function AppShell({
  userEmail,
  authLoading = false,
  onLogout,
  activeSection = "overview",
  onSelectSection,
  activeCaseLabel,
  children,
}: AppShellProps) {
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [isDark, setIsDark] = useState(false);

  useEffect(() => {
    try {
      const saved = window.localStorage.getItem("legalassist-theme");
      const prefersDark =
        saved === "dark" ||
        (!saved && window.matchMedia?.("(prefers-color-scheme: dark)").matches);
      setIsDark(Boolean(prefersDark));
      document.documentElement.classList.toggle("dark", Boolean(prefersDark));
    } catch {
      // Ignore storage access errors
    }
  }, []);

  const toggleTheme = () => {
    const next = !isDark;
    setIsDark(next);
    document.documentElement.classList.toggle("dark", next);
    try {
      window.localStorage.setItem("legalassist-theme", next ? "dark" : "light");
    } catch {
      // Ignore storage access errors
    }
  };

  const navItems: Array<{
    id: WorkspaceNavSection;
    label: string;
    icon: React.ReactNode;
    href: string;
  }> = [
    {
      id: "overview",
      label: "Workspace",
      icon: <LayoutGrid className="w-4 h-4" aria-hidden="true" />,
      href: "#workspace-top",
    },
    {
      id: "upload",
      label: "PDF Upload & FILAC",
      icon: <Upload className="w-4 h-4" aria-hidden="true" />,
      href: "#upload-section",
    },
    {
      id: "documents",
      label: "Uploaded Judgments",
      icon: <FileText className="w-4 h-4" aria-hidden="true" />,
      href: "#documents-section",
    },
    {
      id: "summaries",
      label: "FILAC & Case Q&A",
      icon: <MessageSquareText className="w-4 h-4" aria-hidden="true" />,
      href: "#summaries-section",
    },
  ];

  const handleNavClick = (item: (typeof navItems)[number]) => {
    onSelectSection?.(item.id);
    setMobileNavOpen(false);
    const target = document.querySelector(item.href);
    if (target) {
      target.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  };

  return (
    <div className="min-h-screen flex flex-col">
      <header className="glass-nav sticky top-0 z-40 h-16 px-4 sm:px-6 flex items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="lg:hidden shrink-0"
            aria-label={mobileNavOpen ? "Close navigation menu" : "Open navigation menu"}
            aria-expanded={mobileNavOpen}
            aria-controls="mobile-sidebar"
            onClick={() => setMobileNavOpen((prev) => !prev)}
          >
            {mobileNavOpen ? <X className="w-5 h-5" /> : <Menu className="w-5 h-5" />}
          </Button>
          <Link href="/" className="flex items-center gap-2.5 min-w-0">
            <LegalAssistLogo
              variant={sidebarCollapsed ? "symbol" : "full"}
              height={sidebarCollapsed ? 32 : 34}
            />
            <span className="sr-only">LegalAssist</span>
          </Link>
        </div>

        <nav aria-label="Breadcrumb" className="hidden md:flex items-center gap-2 text-xs text-muted-foreground">
          <span>Workspace</span>
          <span aria-hidden="true">/</span>
          <span className="text-foreground font-medium truncate max-w-[220px]">
            {activeCaseLabel || "Legal Case Summarizer"}
          </span>
        </nav>

        <div className="flex items-center gap-2 shrink-0">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={toggleTheme}
            aria-label={isDark ? "Switch to light mode" : "Switch to dark mode"}
            title={isDark ? "Light mode" : "Dark mode"}
          >
            {isDark ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
          </Button>

          {userEmail ? (
            <>
              <span
                className="hidden sm:inline-flex items-center px-2.5 py-1 rounded-full text-xs glass-panel max-w-[190px] truncate"
                title={userEmail}
              >
                {userEmail}
              </span>
              <Button type="button" variant="ghost" size="sm" onClick={onLogout}>
                <LogOut className="w-4 h-4 sm:mr-1.5" aria-hidden="true" />
                <span className="hidden sm:inline">Logout</span>
              </Button>
            </>
          ) : !authLoading ? (
            <>
              <Button asChild variant="ghost" size="sm">
                <Link href="/login">
                  <LogIn className="w-4 h-4 mr-1.5" aria-hidden="true" />
                  Login
                </Link>
              </Button>
              <Button asChild size="sm">
                <Link href="/signup">
                  <UserPlus className="w-4 h-4 mr-1.5" aria-hidden="true" />
                  Sign Up
                </Link>
              </Button>
            </>
          ) : null}
        </div>
      </header>

      <div className="flex flex-1 min-w-0">
        {/* Desktop Sidebar */}
        <aside
          aria-label="Workspace navigation"
          className={cn(
            "hidden lg:flex lg:flex-col shrink-0 glass-sidebar p-3 gap-1.5 transition-all duration-200",
            sidebarCollapsed ? "lg:w-16" : "lg:w-64"
          )}
        >
          <div className="flex items-center justify-between px-2 py-1">
            {!sidebarCollapsed && (
              <p className="text-[10px] font-semibold uppercase tracking-[0.18em] text-muted-foreground">
                Case Workflow
              </p>
            )}
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="h-7 w-7 ml-auto"
              aria-label={sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar"}
              onClick={() => setSidebarCollapsed((v) => !v)}
            >
              {sidebarCollapsed ? (
                <ChevronRight className="w-4 h-4" aria-hidden="true" />
              ) : (
                <ChevronLeft className="w-4 h-4" aria-hidden="true" />
              )}
            </Button>
          </div>
          {navItems.map((item) => (
            <button
              key={item.id}
              type="button"
              title={sidebarCollapsed ? item.label : undefined}
              onClick={() => handleNavClick(item)}
              className={cn(
                "flex items-center gap-2.5 px-3 py-2.5 rounded-lg text-sm font-medium text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                sidebarCollapsed && "justify-center px-2",
                activeSection === item.id
                  ? "bg-primary text-primary-foreground shadow-sm"
                  : "text-foreground/80 hover:bg-primary/10 hover:text-foreground"
              )}
            >
              {item.icon}
              {!sidebarCollapsed && <span>{item.label}</span>}
            </button>
          ))}
        </aside>

        {/* Mobile Drawer */}
        {mobileNavOpen && (
          <div className="fixed inset-0 z-50 lg:hidden flex">
            <div
              className="fixed inset-0 bg-slate-950/50 backdrop-blur-xs"
              onClick={() => setMobileNavOpen(false)}
              aria-hidden="true"
            />
            <aside
              id="mobile-sidebar"
              aria-label="Mobile navigation"
              className="relative z-10 w-72 max-w-[85vw] glass-modal h-full p-4 flex flex-col gap-2"
            >
              <div className="flex items-center justify-between pb-3 border-b">
                <span className="font-semibold">Navigation</span>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label="Close navigation menu"
                  onClick={() => setMobileNavOpen(false)}
                >
                  <X className="w-4 h-4" />
                </Button>
              </div>
              {navItems.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => handleNavClick(item)}
                  className={cn(
                    "flex items-center gap-2.5 px-3 py-2.5 rounded-lg text-sm font-medium text-left",
                    activeSection === item.id
                      ? "bg-primary text-primary-foreground"
                      : "hover:bg-primary/10"
                  )}
                >
                  {item.icon}
                  <span>{item.label}</span>
                </button>
              ))}
            </aside>
          </div>
        )}

        <main id="workspace-top" className="flex-1 min-w-0 p-4 sm:p-6 lg:p-8">
          <div className="max-w-5xl mx-auto space-y-8">{children}</div>
        </main>
      </div>
    </div>
  );
}
