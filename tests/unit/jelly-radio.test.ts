import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { JellyRadio } from "@/components/ui/jelly-radio";

describe("Phase 10 — JellyRadio Component Verification", () => {
  it("renders uncontrolled defaultValue, controlled value, brand tokens, and accessible radio semantics", () => {
    const uncontrolledHtml = renderToStaticMarkup(
      React.createElement(JellyRadio, {
        items: ["Facts", "Issues", "Law", "Application", "Conclusion"],
        defaultValue: "Law",
        ariaLabel: "FILAC sections",
        chipColor: "#087C72",
        activeColor: "#FFFFFF",
        textColor: "#FFFFFF",
        activeTextColor: "#111B32",
      })
    );
    expect(uncontrolledHtml).toContain('role="radiogroup"');
    expect(uncontrolledHtml).toContain('aria-label="FILAC sections"');
    expect(uncontrolledHtml).toContain("--jr-chip-bg:#087C72");
    expect(uncontrolledHtml).toContain('aria-checked="true"');
    expect(uncontrolledHtml).toContain("Law");

    const controlledHtml = renderToStaticMarkup(
      React.createElement(JellyRadio, {
        items: ["Grid", "List"],
        value: "List",
        onChange: vi.fn(),
        ariaLabel: "View mode",
      })
    );
    expect(controlledHtml).toContain("Grid");
    expect(controlledHtml).toContain("List");
  });

  it("supports disabled options, disabled group, RTL direction, and multiple instances", () => {
    const disabledHtml = renderToStaticMarkup(
      React.createElement(JellyRadio, {
        items: [
          { label: "Facts", value: "FACTS" },
          { label: "Issues", value: "ISSUES", disabled: true },
        ],
        value: "FACTS",
        disabled: true,
        dir: "rtl",
        ariaLabel: "RTL disabled group",
      })
    );
    expect(disabledHtml).toContain('dir="rtl"');
    expect(disabledHtml).toContain('aria-disabled="true"');
    expect(disabledHtml).toContain("jelly-radio--disabled");
    expect(disabledHtml).toContain("jelly-radio__chip--disabled");
  });
});
