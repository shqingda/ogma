import type { ToolRegistry } from "./tool-registry.ts";
import type {
  AgentEvent,
  Plugin,
  PluginCommand,
  PluginView,
  ProviderAdapter,
  Tool,
} from "./types.ts";

/**
 * 加载插件，并记录它们注册了什么。
 *
 * 加载要么全部生效，要么全部撤回：`setup` 中途失败时，已经注册的内容会被移除。
 */
export class PluginHost {
  readonly observedTools = new WeakSet<Tool>();
  readonly providers = new Map<string, () => Promise<ProviderAdapter>>();
  readonly views = new Map<string, PluginView>();
  private eventListeners: Array<(e: AgentEvent) => void> = [];
  dispatch(event: AgentEvent) {
    for (const listener of this.eventListeners) listener(event);
  }
  readonly commands = new Map<string, PluginCommand>();
  private cleanups: Array<() => Promise<void>> = [];
  constructor(readonly tools: ToolRegistry) {}
  async load(plugin: Plugin, observeChanges = false) {
    if (plugin.apiVersion !== 1)
      throw Error(`Unsupported plugin API: ${plugin.id}`);
    const ownedTools = new Map<string, Tool>(),
      commands = new Set(this.commands.keys()),
      providers = new Set(this.providers.keys()),
      views = new Set(this.views.keys()),
      listenerCount = this.eventListeners.length;
    try {
      const cleanup = await plugin.setup({
        registerProvider: (id, factory) => {
          if (this.providers.has(id)) throw Error(`Duplicate provider: ${id}`);
          this.providers.set(id, factory);
        },
        onEvent: (listener) => {
          this.eventListeners.push(async (event) => {
            try {
              await listener(event);
            } catch (error) {
              console.error(
                `Plugin ${plugin.id} event handler failed on ${event.type}: ${String(error)}`,
              );
            }
          });
        },
        registerView: (id, render) => {
          if (this.views.has(id)) throw Error(`Duplicate view: ${id}`);
          this.views.set(id, render);
        },
        registerTool: (t) => {
          this.tools.register(t);
          ownedTools.set(t.name, t);
          if (observeChanges) this.observedTools.add(t);
        },
        registerTools: (tools) => {
          this.tools.registerAll(tools);
          for (const tool of tools) ownedTools.set(tool.name, tool);
          if (observeChanges)
            for (const tool of tools) this.observedTools.add(tool);
        },
        unregisterTools: (names) => {
          for (const name of names)
            if (!ownedTools.has(name))
              throw Error(`Tool not owned by ${plugin.id}: ${name}`);
          for (const name of names) {
            const tool = ownedTools.get(name)!;
            if (this.tools.get(name) === tool) this.tools.remove(name);
            this.observedTools.delete(tool);
            ownedTools.delete(name);
          }
        },
        registerCommand: (n, r) => {
          if (this.commands.has(n)) throw Error(`Duplicate command: ${n}`);
          this.commands.set(n, r);
        },
      });
      if (cleanup) this.cleanups.push(cleanup);
    } catch (e) {
      for (const [name, tool] of ownedTools)
        if (this.tools.get(name) === tool) this.tools.remove(name);
      for (const name of this.commands.keys())
        if (!commands.has(name)) this.commands.delete(name);
      for (const name of this.providers.keys())
        if (!providers.has(name)) this.providers.delete(name);
      for (const name of this.views.keys())
        if (!views.has(name)) this.views.delete(name);
      this.eventListeners.length = listenerCount;
      throw e;
    }
  }
  async close() {
    await Promise.allSettled(this.cleanups.reverse().map((f) => f()));
  }
}
