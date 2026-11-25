import { describe, expect, it } from "bun:test";
import {
  addressToUrl,
  browserUserAgent,
  clampLinkPaneWidth,
  defaultLinkPaneWidth,
  isLinkPaneUrl,
  isSessionArtifactPath,
  LINK_PANE_CHROME_HEIGHT,
  LINK_PANE_GUTTER,
  linkPaneLayout,
  MIN_DASHBOARD_WIDTH,
  MIN_LINK_PANE_WIDTH,
  parseLinkPaneCommand,
} from "./link-pane";

describe("link pane layout", () => {
  it("gives the whole window to the dashboard when the pane is closed", () => {
    expect(linkPaneLayout({ width: 1280, height: 860 }, undefined)).toEqual({
      dashboard: { x: 0, y: 0, width: 1280, height: 860 },
    });
  });

  it("puts the pane on the right with the page below its toolbar", () => {
    const layout = linkPaneLayout({ width: 1280, height: 860 }, 500);
    expect(layout.dashboard).toEqual({ x: 0, y: 0, width: 780, height: 860 });
    expect(layout.pane?.chrome).toEqual({ x: 780, y: 0, width: 500, height: 860 });
    expect(layout.pane?.page).toEqual({
      x: 780 + LINK_PANE_GUTTER,
      y: LINK_PANE_CHROME_HEIGHT,
      width: 500 - LINK_PANE_GUTTER,
      height: 860 - LINK_PANE_CHROME_HEIGHT,
    });
  });

  it("keeps both sides usable when resized", () => {
    expect(clampLinkPaneWidth(100, 1280)).toBe(MIN_LINK_PANE_WIDTH);
    expect(clampLinkPaneWidth(5000, 1280)).toBe(1280 - MIN_DASHBOARD_WIDTH);
    expect(linkPaneLayout({ width: 1280, height: 860 }, 5000).dashboard.width).toBe(MIN_DASHBOARD_WIDTH);
    expect(defaultLinkPaneWidth(1280)).toBe(576);
    expect(defaultLinkPaneWidth(900)).toBe(405);
    expect(defaultLinkPaneWidth(700)).toBe(MIN_LINK_PANE_WIDTH);
  });
});

describe("link pane addresses", () => {
  it("only opens web pages in the pane", () => {
    expect(isLinkPaneUrl("https://example.com")).toBe(true);
    expect(isLinkPaneUrl("http://localhost:3000")).toBe(true);
    expect(isLinkPaneUrl("mailto:someone@example.com")).toBe(false);
    expect(isLinkPaneUrl("file:///etc/passwd")).toBe(false);
    expect(isLinkPaneUrl("javascript:alert(1)")).toBe(false);
    expect(isLinkPaneUrl("not a url")).toBe(false);
  });

  it("reads typed addresses the way a browser does", () => {
    expect(addressToUrl("https://example.com/a?b=c")).toBe("https://example.com/a?b=c");
    expect(addressToUrl("example.com")).toBe("https://example.com");
    expect(addressToUrl("docs.agentuse.io/guides")).toBe("https://docs.agentuse.io/guides");
    expect(addressToUrl("localhost:3000/x")).toBe("http://localhost:3000/x");
    expect(addressToUrl("127.0.0.1:8080")).toBe("http://127.0.0.1:8080");
    expect(addressToUrl("how to fold a shirt")).toBe("https://www.google.com/search?q=how%20to%20fold%20a%20shirt");
    expect(addressToUrl("agentuse")).toBe("https://www.google.com/search?q=agentuse");
    expect(addressToUrl("   ")).toBeUndefined();
    expect(addressToUrl("file:///etc/passwd")).toBeUndefined();
  });

  it("drops Electron and app tokens from the user agent", () => {
    const electron = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) agentuse/0.25.0 Chrome/138.0.7204.251 Electron/37.10.3 Safari/537.36";
    expect(browserUserAgent(electron)).toBe(
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.7204.251 Safari/537.36",
    );
  });
});

describe("dashboard files in the pane", () => {
  it("recognizes a run's artifact and tool artifact files", () => {
    expect(isSessionArtifactPath("/sessions/01M874/artifacts/tmp/a/source-preview.png")).toBe(true);
    expect(isSessionArtifactPath("/sessions/01M874/tool-artifacts/out.txt")).toBe(true);
    expect(isSessionArtifactPath("/m/abc/sessions/01M874/artifacts/brief.md")).toBe(true);
  });

  it("leaves every other dashboard address out", () => {
    expect(isSessionArtifactPath("/sessions/01M874")).toBe(false);
    expect(isSessionArtifactPath("/sessions/01M874/artifacts/")).toBe(false);
    expect(isSessionArtifactPath("/api/sessions/01M874/approve")).toBe(false);
    expect(isSessionArtifactPath("/sessions/01M874/artifacts-list")).toBe(false);
  });
});

describe("link pane commands", () => {
  it("accepts well-formed commands from the pane toolbar", () => {
    expect(parseLinkPaneCommand({ type: "activate", tabId: 3 })).toEqual({ type: "activate", tabId: 3 });
    expect(parseLinkPaneCommand({ type: "navigate", input: "example.com" })).toEqual({ type: "navigate", input: "example.com" });
    expect(parseLinkPaneCommand({ type: "resize", screenX: 812.5 })).toEqual({ type: "resize", screenX: 812.5 });
    expect(parseLinkPaneCommand({ type: "back", extra: true })).toEqual({ type: "back" });
  });

  it("rejects anything else", () => {
    expect(parseLinkPaneCommand(null)).toBeUndefined();
    expect(parseLinkPaneCommand({ type: "activate", tabId: "3" })).toBeUndefined();
    expect(parseLinkPaneCommand({ type: "navigate" })).toBeUndefined();
    expect(parseLinkPaneCommand({ type: "resize", screenX: Number.NaN })).toBeUndefined();
    expect(parseLinkPaneCommand({ type: "eval", code: "x" })).toBeUndefined();
  });
});
