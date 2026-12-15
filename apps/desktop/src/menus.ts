import type { MenuItemConstructorOptions } from "electron";

export interface NavigationCommands {
  open(path: string): void;
  canGoBack(): boolean;
  canGoForward(): boolean;
  goBack(): void;
  goForward(): void;
}

export interface FindCommands {
  open(): void;
}

export interface ShareCommands {
  /** Copies a shareable URL for the page the dashboard is showing. */
  copyPageLink(): void;
}

export interface SidebarCommands {
  toggle(): void;
}

export interface ViewCommands extends SidebarCommands {
  reload(): void;
}

export interface BrowserPaneCommands {
  toggle(): void;
  newTab(): void;
  openLocation(): void;
  closeTab(): void;
  canCloseTab(): boolean;
}

export interface WindowCommands {
  close(): void;
}

export interface TrayMenuCommands {
  showDashboard(): void;
  showSettings(): void;
  quit(): void;
}

export function createTrayMenu(commands: TrayMenuCommands): MenuItemConstructorOptions[] {
  return [
    { label: "Show Dashboard", click: commands.showDashboard },
    { type: "separator" },
    { label: "Settings…", accelerator: "Command+,", click: commands.showSettings },
    { type: "separator" },
    { label: "Quit AgentUse", accelerator: "Command+Q", click: commands.quit },
  ];
}

export function createEditMenu(find: FindCommands, share: ShareCommands): MenuItemConstructorOptions {
  return {
    label: "Edit",
    submenu: [
      { role: "undo" },
      { role: "redo" },
      { type: "separator" },
      { role: "cut" },
      { role: "copy" },
      { role: "paste" },
      { role: "pasteAndMatchStyle" },
      { role: "delete" },
      { type: "separator" },
      { role: "selectAll" },
      { type: "separator" },
      { label: "Copy Link to Page", accelerator: "Command+Shift+C", click: share.copyPageLink },
      {
        label: "Find",
        submenu: [
          { label: "Find…", accelerator: "Command+F", click: find.open },
        ],
      },
    ],
  };
}

export function createViewMenu(commands: ViewCommands, browser: BrowserPaneCommands, appWindow: WindowCommands): MenuItemConstructorOptions {
  // Command+W closes the tab in front, and the window once there is no tab. Only one item holds the key at a time.
  const closesTab = browser.canCloseTab();
  return {
    label: "View",
    submenu: [
      { label: "Reload", accelerator: "Command+R", click: commands.reload },
      { type: "separator" },
      { label: "Toggle Sidebar", accelerator: "Command+B", click: commands.toggle },
      { label: "Toggle Side Pane", accelerator: "Command+Shift+B", click: browser.toggle },
      { type: "separator" },
      { label: "New Browser Tab", accelerator: "Command+T", click: browser.newTab },
      { label: "Open Location…", accelerator: "Command+L", click: browser.openLocation },
      { label: "Close Browser Tab", ...(closesTab && { accelerator: "Command+W" }), enabled: closesTab, click: browser.closeTab },
      { label: "Close Window", ...(!closesTab && { accelerator: "Command+W" }), click: appWindow.close },
    ],
  };
}

export function createNavigationMenu(commands: NavigationCommands): MenuItemConstructorOptions {
  return {
    label: "Go",
    submenu: [
      { label: "Home", accelerator: "Command+1", click: () => commands.open("/") },
      { label: "Agents", accelerator: "Command+2", click: () => commands.open("/agents") },
      { label: "Sessions", accelerator: "Command+3", click: () => commands.open("/sessions") },
      { label: "Schedules", accelerator: "Command+4", click: () => commands.open("/schedules") },
      { label: "Stores", accelerator: "Command+5", click: () => commands.open("/stores") },
      { label: "Approvals", accelerator: "Command+6", click: () => commands.open("/approvals") },
      { type: "separator" },
      {
        label: "Back",
        accelerator: "Command+[",
        enabled: commands.canGoBack(),
        click: commands.goBack,
      },
      {
        label: "Forward",
        accelerator: "Command+]",
        enabled: commands.canGoForward(),
        click: commands.goForward,
      },
    ],
  };
}
