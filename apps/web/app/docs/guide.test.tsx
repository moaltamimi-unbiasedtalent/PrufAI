import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync, existsSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import DemoDocsPage from "./page";
import { AppShell } from "../../lib/auth";

const context = vi.hoisted(() => ({
  pathname: "/candidate",
  value: {} as Record<string, unknown>,
}));
vi.mock("react", async () => ({
  ...(await vi.importActual<typeof import("react")>("react")),
  useContext: () => context.value,
}));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
  usePathname: () => context.pathname,
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
}));
vi.mock("next/link", () => ({
  default: ({
    href,
    children,
  }: {
    href: string;
    children: React.ReactNode;
  }) => <a href={href}>{children}</a>,
}));

const root = new URL("../../../../", import.meta.url);
const source =
  "https://github.com/moaltamimi-unbiasedtalent/PrufAI/blob/5f0c51ebc4df5f50e5b96a0a79e939766ff43e3d/docs/";
function guide() {
  return renderToStaticMarkup(<DemoDocsPage />);
}
function shell() {
  return renderToStaticMarkup(
    <AppShell>
      <p>Workspace</p>
    </AppShell>,
  );
}

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubEnv("NODE_ENV", "development");
  vi.stubEnv("PRUFAI_DEMO_ENABLED", "1");
  context.pathname = "/candidate";
  const membership = {
    organisation_id: "synthetic-school",
    organisation_name: "Synthetic school",
    status: "ACTIVE",
    role_keys: ["EXAMINER"],
    permissions: ["organisation.read"],
  };
  context.value = {
    user: {
      id: "synthetic-user",
      email: "candidate@example.invalid",
      memberships: [membership],
      platform_permissions: [],
      v1_pilot_profile: "DISABLED",
    },
    membership,
    organisationId: membership.organisation_id,
    loading: false,
    demoMode: true,
    german: false,
    error: null,
    signingOut: false,
    signOut: vi.fn(),
    selectOrganisation: vi.fn(),
  };
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("development walkthrough rendering", () => {
  it("explains objective, human Writing and private-audio Speaking separately", () => {
    const html = guide();
    expect(html).toContain("Original objective practice");
    expect(html).toContain("Governed human Writing");
    expect(html).toContain("Private-audio human Speaking");
    for (const step of [
      "rubric",
      "assignment",
      "finalize",
      "attach",
      "submit",
      "different",
      "release",
    ])
      expect(html).toContain(step);
    expect(html).toContain(
      "separately configured private S3-compatible storage",
    );
    expect(html).toContain("supported media validation");
    expect(html).not.toContain(
      "Local audio playback, transcription and AI proposals are unavailable",
    );
  });

  it("references this checkout's setup guide without pinning its outdated predecessor", () => {
    expect(guide()).toContain("docs/local-demo.md");
    expect(guide()).not.toContain(`href="${source}local-demo.md"`);
  });

  it.each([
    "integrated-writing.md",
    "speaking-human-foundation.md",
    "integrated-speaking-results.md",
    "recorded-audio.md",
    "transcription-execution.md",
  ])("links the existing pinned runbook %s", (name) => {
    expect(guide()).toContain(`href="${source}${name}"`);
    expect(existsSync(new URL(`docs/${name}`, root))).toBe(true);
  });

  it.each([
    ["development", "0"],
    ["development", undefined],
    ["production", "1"],
    ["test", "1"],
  ])("refuses guide rendering for %s / %s", (environment, flag) => {
    vi.stubEnv("NODE_ENV", environment);
    vi.stubEnv("PRUFAI_DEMO_ENABLED", flag);
    expect(() => guide()).toThrow("NEXT_NOT_FOUND");
  });

  it("keeps provider execution and formal acceptance separate from fixtures", () => {
    const html = guide();
    expect(html).toContain(
      "separately approved/configured workers and providers",
    );
    expect(html).toContain("H10 remains OPEN");
    expect(html).toContain("E03A remains BLOCKED");
    expect(html).toContain("Pilot launch is NOT AUTHORIZED");
    expect(html).toContain("operator for the password");
    expect(html).not.toMatch(
      /Demo-PrufAI|Bearer |prufai_refresh=|prufai_csrf=|postgresql:\/\//,
    );
  });

  it("renders conditional audio guidance without inspecting configuration or starting work", () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    try {
      vi.stubEnv("OBJECT_STORAGE_BACKEND", "memory");
      const memory = guide();
      vi.stubEnv("OBJECT_STORAGE_BACKEND", "s3");
      const configured = guide();
      expect(configured).toBe(memory);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("updates only the general development banner; the pilot banner remains unchanged", () => {
    expect(shell()).toContain(
      "recorded audio requires separately configured private S3-compatible storage",
    );
    expect(shell()).not.toContain("demonstration unavailable");
    context.value.user = {
      ...(context.value.user as object),
      v1_pilot_profile: "BERLIN_LID_SYNTHETIC",
    };
    const pilot = shell();
    expect(pilot).toContain(
      "Berlin LiD practice · Not official · Not certified",
    );
    expect(pilot).not.toContain("recorded audio requires");
  });

  it("does not render a development banner when the established demo gate is off", () => {
    context.value.demoMode = false;
    expect(shell()).not.toContain("recorded audio requires");
    expect(shell()).not.toContain("LOCAL DEMO");
  });

  it("keeps documentation aligned with the current seed scenarios, without credentials", () => {
    const markdown = readFileSync(new URL("docs/local-demo.md", root), "utf8");
    expect(markdown).not.toContain("All seven accounts");
    for (const email of [
      "writing.candidate",
      "audio.candidate",
      "speaking.candidate",
      "speaking.results.candidate",
      "transcription.candidate",
      "ai-writing.candidate",
      "ai-speaking.candidate",
    ])
      expect(markdown).toContain(`${email}@demo.prufai.local`);
    expect(markdown).toContain("Objective-only memory-storage walkthrough");
    expect(markdown).toContain("Governed human Writing workflow");
    expect(markdown).toContain("Private-audio human Speaking workflow");
    expect(markdown).not.toMatch(
      /Demo-PrufAI|Bearer |prufai_refresh=|prufai_csrf=/,
    );
  });
});
