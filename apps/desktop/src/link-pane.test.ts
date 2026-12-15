import { describe, expect, it } from "bun:test";
import {
  addressToUrl,
  browserUserAgent,
  clampLinkPaneWidth,
  defaultLinkPaneWidth,
  easeOutCubic,
  isDashboardPath,
  isLinkPaneUrl,
  isPanelPath,
  isSessionArtifactPath,
  LINK_PANE_CHROME_HEIGHT,
  LINK_PANE_TABS_ONLY_HEIGHT,
  LINK_PANE_GUTTER,
  LINK_PANE_MARGIN,
  LINK_PANE_PAGE_INSET,
  LINK_PANE_PAGE_RADIUS,
  LINK_PANE_TITLE_STRIP,
  linkPaneLayout,
  MIN_DASHBOARD_WIDTH,
  MIN_LINK_PANE_WIDTH,
  normalizeSavedLinkPaneWidth,
  isFinishedRunStatus,
  paneScopeFor,
  isTypingKey,
  pageFailureReason,
  parseLinkPaneCommand,
  reusableLinkTab,
  runOfPaneScope,
  SHARED_PANE_SCOPE,
  slideProgress,
  tabsToCleanUp,
  terminalTabTitle,
  type LinkPaneTabKind,
} from "./link-pane";

describe("link pane layout", () => {
  it("gives the whole window to the dashboard when the pane is closed", () => {
    expect(linkPaneLayout({ width: 1280, height: 860 }, undefined)).toEqual({
      dashboard: { x: 0, y: 0, width: 1280, height: 860 },
    });
  });

  it("puts the pane on the right with the page below its toolbar, inside the card", () => {
    const layout = linkPaneLayout({ width: 1280, height: 860 }, 500);
    expect(layout.dashboard).toEqual({ x: 0, y: 0, width: 780, height: 860 });
    expect(layout.pane?.chrome).toEqual({ x: 780, y: 0, width: 500, height: 860 });
    expect(layout.pane?.page).toEqual({
      x: 780 + LINK_PANE_PAGE_INSET.left,
      y: LINK_PANE_CHROME_HEIGHT,
      width: 500 - LINK_PANE_PAGE_INSET.left - LINK_PANE_PAGE_INSET.right,
      height: 860 - LINK_PANE_CHROME_HEIGHT - LINK_PANE_PAGE_INSET.bottom,
    });
  });

  it("places pages where link-pane.html draws the card, tab row and toolbar", async () => {
    const html = await Bun.file(new URL("./link-pane.html", import.meta.url)).text();
    const px = (name: string) => {
      const match = new RegExp(`--${name}:\\s*(\\d+)px`).exec(html);
      if (!match) throw new Error(`link-pane.html has no --${name}`);
      return Number(match[1]);
    };
    expect(px("title-strip")).toBe(LINK_PANE_TITLE_STRIP);
    expect(px("gutter")).toBe(LINK_PANE_GUTTER);
    expect(px("margin")).toBe(LINK_PANE_MARGIN);
    expect(px("card-radius") - 1).toBe(LINK_PANE_PAGE_RADIUS);
    expect(px("title-strip") + 1 + px("tab-row")).toBe(LINK_PANE_TABS_ONLY_HEIGHT);
    expect(px("title-strip") + 1 + px("tab-row") + px("toolbar")).toBe(LINK_PANE_CHROME_HEIGHT);
  });

  it("keeps both sides usable when resized", () => {
    expect(clampLinkPaneWidth(100, 1280)).toBe(MIN_LINK_PANE_WIDTH);
    expect(clampLinkPaneWidth(5000, 1280)).toBe(1280 - MIN_DASHBOARD_WIDTH);
    expect(linkPaneLayout({ width: 1280, height: 860 }, 5000).dashboard.width).toBe(MIN_DASHBOARD_WIDTH);
  });

  it("puts a dashboard tab's page right under the tab row, since it has no toolbar", () => {
    const page = linkPaneLayout({ width: 1280, height: 860 }, 500, 1, false).pane?.page;
    expect(page?.y).toBe(LINK_PANE_TABS_ONLY_HEIGHT);
    expect(page?.height).toBe(860 - LINK_PANE_TABS_ONLY_HEIGHT - LINK_PANE_PAGE_INSET.bottom);
  });

  it("starts at about two fifths of the window, leaving the dashboard its full layout", () => {
    expect(defaultLinkPaneWidth(1280)).toBe(538);
    expect(1280 - defaultLinkPaneWidth(1280)).toBeGreaterThan(720);
    expect(defaultLinkPaneWidth(1440)).toBe(605);
    expect(defaultLinkPaneWidth(1728)).toBe(720);
    expect(defaultLinkPaneWidth(2560)).toBe(720);
    expect(defaultLinkPaneWidth(900)).toBe(400);
  });

  it("slides the pane in at full width while the dashboard gives up only what shows", () => {
    const half = linkPaneLayout({ width: 1280, height: 860 }, 500, 0.5);
    expect(half.dashboard.width).toBe(1030);
    expect(half.pane?.chrome).toEqual({ x: 1030, y: 0, width: 500, height: 860 });
    expect(half.pane?.page.x).toBe(1030 + LINK_PANE_PAGE_INSET.left);
    expect(linkPaneLayout({ width: 1280, height: 860 }, 500, 0)).toEqual({ dashboard: { x: 0, y: 0, width: 1280, height: 860 } });
    expect(easeOutCubic(0)).toBe(0);
    expect(easeOutCubic(1)).toBe(1);
    expect(easeOutCubic(0.5)).toBeGreaterThan(0.5);
  });

  it("has the pane on screen from the first frame of opening, so Command+T can type in it", () => {
    const first = easeOutCubic(slideProgress(0, 220));
    expect(linkPaneLayout({ width: 1280, height: 860 }, 500, first).pane).toBeDefined();
    expect(first).toBeLessThan(0.5);
    expect(slideProgress(220, 220)).toBe(1);
  });

  it("keeps only a believable saved width", () => {
    expect(normalizeSavedLinkPaneWidth(612.4)).toBe(612);
    expect(normalizeSavedLinkPaneWidth(100)).toBeNull();
    expect(normalizeSavedLinkPaneWidth(99999)).toBeNull();
    expect(normalizeSavedLinkPaneWidth("600")).toBeNull();
    expect(normalizeSavedLinkPaneWidth(Number.NaN)).toBeNull();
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
    expect(parseLinkPaneCommand({ type: "resizeEnd" })).toEqual({ type: "resizeEnd" });
  });

  it("rejects anything else", () => {
    expect(parseLinkPaneCommand(null)).toBeUndefined();
    expect(parseLinkPaneCommand({ type: "activate", tabId: "3" })).toBeUndefined();
    expect(parseLinkPaneCommand({ type: "navigate" })).toBeUndefined();
    expect(parseLinkPaneCommand({ type: "resize", screenX: Number.NaN })).toBeUndefined();
    expect(parseLinkPaneCommand({ type: "eval", code: "x" })).toBeUndefined();
  });
});

describe("dashboard tabs", () => {
  it("only panel pages open as a signed-in tab", () => {
    expect(isPanelPath("http://127.0.0.1:12233/revise?project=p&agent=a&panel=1")).toBe(true);
    expect(isPanelPath("http://127.0.0.1:12233/sessions/01ABC?project=p")).toBe(false);
    expect(isPanelPath("not a url")).toBe(false);
  });

  it("the dashboard may only name its own paths", () => {
    expect(isDashboardPath("/projects/p/changesets/01ABC?panel=1")).toBe(true);
    expect(isDashboardPath("//evil.example/x")).toBe(false);
    expect(isDashboardPath("/\\evil.example")).toBe(false);
    expect(isDashboardPath("https://evil.example/")).toBe(false);
    expect(isDashboardPath(42)).toBe(false);
  });
});

describe("pane tabs per run", () => {
  const tab = (id: number, facts: { kind?: LinkPaneTabKind; pinned?: boolean; typed?: boolean; exited?: boolean } = {}) => ({
    id, kind: facts.kind ?? "web", pinned: facts.pinned ?? false, typed: facts.typed ?? false, ...(facts.exited !== undefined && { exited: facts.exited }),
  });

  it("gives each run its own tab set and every other page one shared set", () => {
    expect(paneScopeFor("http://127.0.0.1:4321/sessions/abc123")).toBe("run:abc123");
    expect(paneScopeFor("http://127.0.0.1:4321/sessions/abc%20123?project=eng")).toBe("run:abc 123");
    expect(paneScopeFor("http://127.0.0.1:4321/sessions")).toBe(SHARED_PANE_SCOPE);
    expect(paneScopeFor("http://127.0.0.1:4321/sessions/abc/artifacts/x.png")).toBe(SHARED_PANE_SCOPE);
    expect(paneScopeFor("http://127.0.0.1:4321/")).toBe(SHARED_PANE_SCOPE);
    expect(paneScopeFor("not a url")).toBe(SHARED_PANE_SCOPE);
    expect(runOfPaneScope("run:abc123")).toBe("abc123");
    expect(runOfPaneScope(SHARED_PANE_SCOPE)).toBeUndefined();
  });

  it("loads every new link into the one link tab, so ten links leave one tab", () => {
    const tabs = [tab(1)];
    for (let i = 0; i < 10; i++) expect(reusableLinkTab(tabs)).toBe(1);
  });

  it("never replaces a pinned tab, a page with typing or a dashboard tab", () => {
    expect(reusableLinkTab([tab(1, { pinned: true }), tab(2, { typed: true }), tab(3, { kind: "dashboard" })])).toBeUndefined();
    expect(reusableLinkTab([tab(1), tab(2, { typed: true }), tab(4)])).toBe(4);
  });

  it("closes only plain link tabs when the person leaves a finished run", () => {
    expect(tabsToCleanUp([tab(1), tab(2, { pinned: true }), tab(3, { typed: true }), tab(4, { kind: "dashboard" }), tab(5)])).toEqual([1, 5]);
    expect(["completed", "error", "expired", "failed"].every(isFinishedRunStatus)).toBe(true);
    expect(["running", "waiting", "resuming", "continuing", undefined].some(isFinishedRunStatus)).toBe(false);
  });

  it("closes a Claude tab only once Claude has stopped, and never reuses it for a link", () => {
    expect(tabsToCleanUp([tab(1, { kind: "terminal" }), tab(2, { kind: "terminal", exited: true })])).toEqual([2]);
    expect(reusableLinkTab([tab(1, { kind: "terminal" })])).toBeUndefined();
  });

  it("counts keys that put text on a page as typing, not ones that move around it", () => {
    expect(["a", "Z", "é", " ", "Backspace", "Delete", "Enter"].every(isTypingKey)).toBe(true);
    expect(["ArrowDown", "PageDown", "Tab", "Escape", "Shift", "F5"].some(isTypingKey)).toBe(false);
  });

  it("accepts a pin command for one tab", () => {
    expect(parseLinkPaneCommand({ type: "pin", tabId: 3 })).toEqual({ type: "pin", tabId: 3 });
    expect(parseLinkPaneCommand({ type: "pin", tabId: "3" })).toBeUndefined();
  });
});

describe("terminal tab title", () => {
  it("shows the title the program set, on one line", () => {
    expect(terminalTabTitle("✳ Check brand colors")).toBe("✳ Check brand colors");
    expect(terminalTabTitle("  two\nlines\x07 ")).toBe("two lines");
  });

  it("falls back when the title is empty, and shortens a long one", () => {
    expect(terminalTabTitle("   ")).toBeUndefined();
    expect(terminalTabTitle("x".repeat(80))).toBe(`${"x".repeat(59)}…`);
  });
});

describe("a page that fails to load", () => {
  it("says why in plain words, and stays quiet when the load was only cut short", () => {
    expect(pageFailureReason(-105, "ERR_NAME_NOT_RESOLVED")).toBe("The site's address could not be found.");
    expect(pageFailureReason(-202, "ERR_CERT_AUTHORITY_INVALID")).toBe("The site's security certificate is not valid.");
    expect(pageFailureReason(-310, "ERR_TOO_MANY_REDIRECTS")).toBe("The page did not load (ERR_TOO_MANY_REDIRECTS).");
    expect(pageFailureReason(-3, "ERR_ABORTED")).toBeUndefined();
  });
});
