import { describe, expect, it } from "vitest";
import { cn } from "@/lib/utils";

describe("Tailwind 4 class overrides", () => {
  it("keeps the caller's spacing and color", () => {
    expect(cn("px-2 py-1 bg-primary", "p-3 bg-secondary")).toBe("p-3 bg-secondary");
  });

  it("merges CSS-variable widths without losing the variable", () => {
    expect(cn("w-64", "w-(--sidebar-width)")).toBe("w-(--sidebar-width)");
    expect(cn("max-w-40", "max-w-(--skeleton-width)")).toBe("max-w-(--skeleton-width)");
  });

  it("preserves independent chart indicator border and fill", () => {
    expect(cn("border-red-500 bg-red-500", "border-(--color-border) bg-(--color-bg)"))
      .toBe("border-(--color-border) bg-(--color-bg)");
  });

  it("preserves accessible outlines and independent focus variants", () => {
    expect(cn("outline-hidden focus-visible:ring-2", "focus-visible:ring-ring focus-visible:ring-offset-2"))
      .toBe("outline-hidden focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2");
  });

  it("keeps active-state shadow overrides separate from idle shadows", () => {
    expect(cn("shadow-xs data-[state=active]:shadow-xs", "shadow-md"))
      .toBe("data-[state=active]:shadow-xs shadow-md");
  });
});
