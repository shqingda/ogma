import type { WorkbenchAction, WorkspaceTab } from "./workbench.ts";

/** 动作表用到的视图能力。 */
type ActionHost = {
  tabs: readonly WorkspaceTab[];
  /** 后端支持的动作，没有给出表示全部支持。 */
  available: readonly string[] | undefined;
  showTab(tab: WorkspaceTab): void;
  command(text: string): Promise<void>;
  inspect(): Promise<void>;
  draft(): string;
  queueDraft(): void;
  /** 不能停止的原因。 */
  stopBlocked(): string | undefined;
  stop(): Promise<void>;
  latest(): void;
  older(): Promise<void>;
  hasImage(): boolean;
  previewImage(): Promise<void>;
};

/** Ctrl+P 面板里的动作，顺序就是显示顺序。 */
export function workbenchActions(host: ActionHost): WorkbenchAction[] {
  return [
    ...host.tabs.map((tab) => ({
      id: `view.${tab}`,
      title: `Show ${tab.toLowerCase()}`,
      run: () => host.showTab(tab),
    })),
    {
      id: "sessions",
      title: "Switch session",
      shortcut: "Ctrl+O",
      run: () => host.command("/sessions"),
    },
    { id: "new", title: "New session", run: () => host.command("/new") },
    {
      id: "close",
      title: "Close this session view",
      description: "Running work remains monitored",
      run: () => host.command("/close"),
    },
    {
      id: "model",
      title: "Models and provider accounts",
      run: () => host.command("/model"),
    },
    {
      id: "settings",
      title: "Settings",
      run: () => host.command("/settings"),
    },
    {
      id: "permissions",
      title: "Review permissions",
      run: () => host.command("/permissions"),
    },
    {
      id: "search",
      title: "Search this conversation",
      run: () => host.command("/search"),
    },
    {
      id: "inspect",
      title: "Inspect messages and execution results",
      run: host.inspect,
    },
    {
      id: "queue",
      title: "Queue draft for later",
      shortcut: "Ctrl+X Enter",
      enabled: () => !!host.draft().trim() || "The draft is empty",
      run: host.queueDraft,
    },
    {
      id: "stop",
      title: "Stop current run",
      shortcut: "Ctrl+C",
      enabled: () => host.stopBlocked() ?? true,
      run: host.stop,
    },
    {
      id: "latest",
      title: "Return to latest messages",
      run: host.latest,
    },
    {
      id: "older",
      title: "Read earlier messages",
      run: host.older,
    },
    {
      id: "export",
      title: "Export conversation",
      run: () => host.command("/export"),
    },
    {
      // The keyboard path to what a click on [Image #N] opens.
      id: "image",
      title: "Preview an attached image",
      enabled: () => host.hasImage() || "The draft has no image",
      run: host.previewImage,
    },
  ].filter(
    (action) =>
      action.id.startsWith("view.") ||
      !host.available ||
      host.available.includes(action.id),
  );
}
