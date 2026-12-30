import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AppShell } from "@/components/app-shell";
import { AuthEditorialShell } from "@/components/auth-editorial-shell";
import { LandingPage } from "@/components/landing-page";

describe("Premium Legal Technology Platform UI", () => {
  it("renders LandingPage with editorial hero, FILAC stages, dark Q&A showcase, and footer", () => {
    const html = renderToStaticMarkup(React.createElement(LandingPage));
    expect(html).toContain("LegalAssist");
    expect(html).toContain("AI-Powered Legal Intelligence");
    expect(html).toContain("Clarity in Every");
    expect(html).toContain("Explore LegalAssist");
    expect(html).toContain("Discover the Platform");
    expect(html).toContain("FILAC Summarization");
    expect(html).toContain("Case-Based Q&amp;A");
    expect(html).toContain("Ask deeper questions.");
    expect(html).toContain("Bring clarity to your");
    expect(html).toContain("hero-legal-editorial.jpg");
    expect(html).toContain("courtroom-architecture.jpg");
  });

  it("renders AuthEditorialShell with split-screen legal workspace branding", () => {
    const html = renderToStaticMarkup(
      React.createElement(
        AuthEditorialShell,
        null,
        React.createElement("div", null, "Auth Form Content")
      )
    );
    expect(html).toContain("Your legal workspace.");
    expect(html).toContain("Auth Form Content");
    expect(html).toContain("courtroom-architecture.jpg");
  });

  it("renders AppShell with collapsible sidebar and editorial LegalAssist branding", () => {
    const html = renderToStaticMarkup(
      React.createElement(
        AppShell,
        { userEmail: "counsel@firm.com", activeSection: "overview" },
        React.createElement("div", null, "Workspace Body")
      )
    );
    expect(html).toContain("Collapse sidebar");
    expect(html).toContain("counsel@firm.com");
    expect(html).toContain("Workspace Body");
  });
});
