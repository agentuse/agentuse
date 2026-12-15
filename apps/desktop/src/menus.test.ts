import { describe, expect, it, mock } from "bun:test";
import type { MenuItemConstructorOptions } from "electron";
import { createEditMenu, createNavigationMenu, createTrayMenu, createViewMenu, type BrowserPaneCommands } from "./menus";

function browserPaneCommands(overrides: Partial<BrowserPaneCommands> = {}): BrowserPaneCommands {
  return {
    toggle: () => {},
    newTab: () => {},
    openLocation: () => {},
    closeTab: () => {},
    canCloseTab: () => false,
    ...overrides,
  };
}

describe("desktop application menus", () => {
  it("keeps the menu-bar menu focused on dashboard, settings, and quit", () => {
    const showDashboard = mock(() => undefined);
    const showSettings = mock(() => undefined);
    const quit = mock(() => undefined);
    const items = createTrayMenu({ showDashboard, showSettings, quit });

    expect(items.map((item) => item.label).filter(Boolean)).toEqual([
      "Show Dashboard",
      "Settings…",
      "Quit AgentUse",
    ]);
    items[0]?.click?.({} as never, undefined as never, {} as never);
    items[2]?.click?.({} as never, undefined as never, {} as never);
    items[4]?.click?.({} as never, undefined as never, {} as never);
    expect(showDashboard).toHaveBeenCalledTimes(1);
    expect(showSettings).toHaveBeenCalledTimes(1);
    expect(quit).toHaveBeenCalledTimes(1);
  });

  it("uses native editing roles in standard macOS order", () => {
    const menu = createEditMenu({ open: () => {} }, { copyPageLink: () => {} });
    const items = menu.submenu as Array<{ role?: string }>;
    expect(items.map((item) => item.role).filter(Boolean)).toEqual([
      "undo",
      "redo",
      "cut",
      "copy",
      "paste",
      "pasteAndMatchStyle",
      "delete",
      "selectAll",
    ]);
  });

  it("provides standard macOS find commands", () => {
    const open = mock(() => undefined);
    const menu = createEditMenu({ open }, { copyPageLink: () => {} });
    const find = (menu.submenu as MenuItemConstructorOptions[]).find((item) => item.label === "Find");
    const items = find?.submenu as MenuItemConstructorOptions[];

    expect(items.map((item) => item.accelerator)).toEqual(["Command+F"]);
    items[0]?.click?.({} as never, undefined as never, {} as never);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("binds Copy Link to Page to Command+Shift+C in the Edit menu", () => {
    const copyPageLink = mock(() => undefined);
    const menu = createEditMenu({ open: () => {} }, { copyPageLink });
    const item = (menu.submenu as MenuItemConstructorOptions[]).find((entry) => entry.label === "Copy Link to Page");

    expect(item?.accelerator).toBe("Command+Shift+C");
    item?.click?.({} as never, undefined as never, {} as never);
    expect(copyPageLink).toHaveBeenCalledTimes(1);
  });

  it("provides standard reload and sidebar shortcuts in the View menu", () => {
    const reload = mock(() => undefined);
    const toggle = mock(() => undefined);
    const menu = createViewMenu({ reload, toggle }, browserPaneCommands(), { close: () => {} });
    const items = menu.submenu as MenuItemConstructorOptions[];
    const reloadItem = items.find((item) => item.label === "Reload");
    const sidebarItem = items.find((item) => item.label === "Toggle Sidebar");

    expect(reloadItem?.accelerator).toBe("Command+R");
    expect(sidebarItem?.accelerator).toBe("Command+B");
    reloadItem?.click?.({} as never, undefined as never, {} as never);
    sidebarItem?.click?.({} as never, undefined as never, {} as never);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(toggle).toHaveBeenCalledTimes(1);
  });

  it("gives the side pane standard browser shortcuts in the View menu", () => {
    const toggle = mock(() => undefined);
    const newTab = mock(() => undefined);
    const openLocation = mock(() => undefined);
    const closeTab = mock(() => undefined);
    const items = createViewMenu(
      { reload: () => {}, toggle: () => {} },
      browserPaneCommands({ toggle, newTab, openLocation, closeTab, canCloseTab: () => true }),
      { close: () => {} },
    ).submenu as MenuItemConstructorOptions[];
    const byLabel = (label: string) => items.find((item) => item.label === label)!;

    expect([
      byLabel("Toggle Side Pane").accelerator,
      byLabel("New Browser Tab").accelerator,
      byLabel("Open Location…").accelerator,
      byLabel("Close Browser Tab").accelerator,
    ]).toEqual(["Command+Shift+B", "Command+T", "Command+L", "Command+W"]);
    expect(byLabel("Close Browser Tab").enabled).toBe(true);
    for (const label of ["Toggle Side Pane", "New Browser Tab", "Open Location…", "Close Browser Tab"]) {
      byLabel(label).click?.({} as never, undefined as never, {} as never);
    }
    expect([toggle, newTab, openLocation, closeTab].map((command) => command.mock.calls.length)).toEqual([1, 1, 1, 1]);
  });

  it("gives Command+W to the window when the side pane has no tab to close", () => {
    const close = mock(() => undefined);
    const items = createViewMenu({ reload: () => {}, toggle: () => {} }, browserPaneCommands(), { close }).submenu as MenuItemConstructorOptions[];
    expect(items.find((item) => item.label === "Close Browser Tab")?.enabled).toBe(false);
    const holders = items.filter((item) => item.accelerator === "Command+W");
    expect(holders.map((item) => item.label)).toEqual(["Close Window"]);
    holders[0]?.click?.({} as never, undefined as never, {} as never);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("gives Command+W to the tab alone while one is open", () => {
    const items = createViewMenu({ reload: () => {}, toggle: () => {} }, browserPaneCommands({ canCloseTab: () => true }), { close: () => {} }).submenu as MenuItemConstructorOptions[];
    expect(items.filter((item) => item.accelerator === "Command+W").map((item) => item.label)).toEqual(["Close Browser Tab"]);
  });

  it("reflects navigation availability and delegates navigation", () => {
    const open = mock(() => undefined);
    const goBack = mock(() => undefined);
    const goForward = mock(() => undefined);
    const menu = createNavigationMenu({
      open,
      canGoBack: () => true,
      canGoForward: () => false,
      goBack,
      goForward,
    });
    const items = menu.submenu as Array<{
      label?: string;
      accelerator?: string;
      enabled?: boolean;
      click?: () => void;
    }>;

    expect(items.slice(0, 6).map((item) => [item.label, item.accelerator])).toEqual([
      ["Home", "Command+1"],
      ["Agents", "Command+2"],
      ["Sessions", "Command+3"],
      ["Schedules", "Command+4"],
      ["Stores", "Command+5"],
      ["Approvals", "Command+6"],
    ]);
    items[0]?.click?.();
    items[5]?.click?.();
    expect(open).toHaveBeenNthCalledWith(1, "/");
    expect(open).toHaveBeenNthCalledWith(2, "/approvals");

    const back = items.find((item) => item.label === "Back")!;
    const forward = items.find((item) => item.label === "Forward")!;

    expect(back.accelerator).toBe("Command+[");
    expect(back.enabled).toBe(true);
    expect(forward.accelerator).toBe("Command+]");
    expect(forward.enabled).toBe(false);
    back.click?.();
    forward.click?.();
    expect(goBack).toHaveBeenCalledTimes(1);
    expect(goForward).toHaveBeenCalledTimes(1);
  });
});
