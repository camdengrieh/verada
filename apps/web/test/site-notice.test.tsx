import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { envDefaults, type AppConfig } from "@/lib/config";

let config: AppConfig = envDefaults();
vi.mock("@/components/providers", () => ({ useAppConfig: () => config }));

import { SiteNotice } from "@/components/site-notice";

describe("SiteNotice", () => {
  beforeEach(() => {
    config = envDefaults();
  });

  it("renders nothing without a notice", () => {
    const { container } = render(<SiteNotice />);
    expect(container).toBeEmptyDOMElement();
  });

  it("shows the notice as a status message", () => {
    config = { ...envDefaults(), siteNotice: "Varada is migrating to Base." };
    render(<SiteNotice />);
    expect(screen.getByRole("status")).toHaveTextContent("Varada is migrating to Base.");
  });
});
