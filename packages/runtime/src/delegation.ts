import * as z from "zod";
import type {
  Agent,
  ModelSelection,
  RunBudget,
  Session,
  Tool,
  ToolRegistry,
} from "@ogma/core";
import type { PlanReference } from "@ogma/core/change-evidence";
import { errorMessage } from "@ogma/core/util";
import type { SQLiteStore } from "@ogma/storage";
import type { AgentRole } from "./agent-roles.ts";
import type { ChildTasks } from "./child-tasks.ts";
import { namedModel } from "./models.ts";

/**
 * 正在运行的子任务从父会话继承了什么，按子会话 ID 存放。
 *
 * 只在子任务运行期间存在，结束就清除。因此以后单独打开子会话时，
 * 不会再继承父会话的审批权限。
 */
export class Delegations {
  private readonly parents = new Map<string, string>();
  readonly plans = new Map<string, PlanReference>();
  /** 子任务可用的工具。没有记录表示不限制。 */
  readonly tools = new Map<string, ReadonlySet<string>>();
  readonly roles = new Map<string, AgentRole>();
  /** 每个父会话正在运行的子任务，值在它结束时完成。 */
  readonly running = new Map<string, Set<Promise<void>>>();
  /** 已经占用名额、Agent 还没开始忙的子任务数。 */
  pending = 0;

  begin(
    child: string,
    from: {
      parent: string;
      tools: string[] | undefined;
      role: AgentRole | undefined;
      plan: PlanReference | undefined;
    },
  ) {
    this.parents.set(child, from.parent);
    if (from.tools) this.tools.set(child, new Set(from.tools));
    if (from.role) this.roles.set(child, from.role);
    if (from.plan) this.plans.set(child, from.plan);
  }

  end(child: string) {
    this.parents.delete(child);
    this.plans.delete(child);
    this.tools.delete(child);
    this.roles.delete(child);
  }

  /** 由谁审批：沿父会话向上找，最多两层，与子任务的深度上限一致。 */
  authority(sessionId: string) {
    for (let depth = 0; depth < 2; depth++) {
      const parent = this.parents.get(sessionId);
      if (!parent) break;
      sessionId = parent;
    }
    return sessionId;
  }
}

/** 子任务工具需要 Runtime 提供的能力。 */
export type DelegationHost = {
  home: string;
  store: SQLiteStore;
  tools: ToolRegistry;
  children: ChildTasks;
  /** `subagentModel` 配置，可能在工具注册之后改变。 */
  defaultModel(): string | undefined;
  busyAgents(): number;
  /** 模型不可用时抛错。 */
  checkModel(selection: ModelSelection): Promise<unknown>;
  agent(session: Session, depth: number, budget: RunBudget): Promise<Agent>;
  forgetAgent(sessionId: string): void;
  withCancellation<T>(
    agent: Agent,
    signal: AbortSignal,
    execute: () => Promise<T>,
  ): Promise<T>;
};

/**
 * 把一件独立的工作交给子 Agent。
 *
 * 名额先占后用：`pending` 从检查通过起计数，子 Agent 开始忙时才归还，
 * 这样同时发起的几个子任务不会一起越过上限。
 */
export function subagentTool(
  host: DelegationHost,
  delegations: Delegations,
): Tool {
  return {
    name: "subagent",
    parallel: true,
    description:
      "Delegate an independent bounded task to a child agent. Child shares the workspace and approval policy. Do not delegate overlapping writes. Optional: role names a definition the user keeps in ~/.ogma/agents or .ogma/agents (an unknown role lists the defined ones); model is provider/model for the child; tools limits the child to those tool names.",
    schema: z.object({
      task: z.string().min(1).max(16000),
      role: z
        .string()
        .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/)
        .optional(),
      model: z.string().max(264).optional(),
      tools: z.array(z.string().min(1).max(128)).min(1).max(64).optional(),
    }),
    execute: async ({ task, role: roleName, model, tools }, ctx) => {
      if (ctx.depth >= 2) throw Error("Subagent depth limit reached");
      ctx.signal.throwIfAborted();
      const { loadAgentRoles, MODEL_NAME } = await import("./agent-roles.ts");
      let role: AgentRole | undefined;
      if (roleName) {
        const { roles } = await loadAgentRoles(host.home, ctx.cwd);
        role = roles.find((r) => r.name === roleName);
        if (!role)
          throw Error(
            roles.length
              ? `Unknown role ${roleName}. Defined roles: ${roles.map((r) => r.name).join(", ")}`
              : `Unknown role ${roleName}. No roles are defined in ~/.ogma/agents or .ogma/agents.`,
          );
      }
      // The role is the user's limit; the call may narrow it, not widen it.
      if (tools && role?.tools) {
        const outside = tools.filter((t: string) => !role!.tools!.includes(t));
        if (outside.length)
          throw Error(
            `Role ${role.name} does not allow: ${outside.join(", ")}`,
          );
      }
      const allowedTools = tools ?? role?.tools;
      const unknown = allowedTools?.filter((t: string) => !host.tools.get(t));
      if (unknown?.length) throw Error(`Unknown tools: ${unknown.join(", ")}`);
      const modelName = model ?? role?.model ?? host.defaultModel();
      if (modelName && !MODEL_NAME.test(modelName))
        throw Error("model must be provider/model");
      // Several calls of one reply run side by side. Past the limit, one waits
      // for a sibling; without any, nothing says when a place comes free.
      const siblings = delegations.running.get(ctx.sessionId) ?? new Set();
      while (host.busyAgents() + delegations.pending >= 4) {
        if (!siblings.size) throw Error("Agent concurrency limit reached");
        await Promise.race(siblings);
        ctx.signal.throwIfAborted();
      }
      delegations.pending++;
      let end!: () => void;
      const ended = new Promise<void>((resolve) => (end = resolve));
      siblings.add(ended);
      delegations.running.set(ctx.sessionId, siblings);
      let pending = true;
      let session: Session | undefined;
      try {
        const parent = (await host.store.session(ctx.sessionId))
          ?.modelSelection;
        let selection = parent;
        if (modelName) {
          const named = namedModel(modelName);
          const same = parent?.provider === named.provider;
          selection = {
            ...named,
            // A custom endpoint keeps its address for its other models.
            ...(same && parent?.baseUrl ? { baseUrl: parent.baseUrl } : {}),
          };
          // Fail before a child session exists if the model is unknown.
          await host.checkModel(selection);
        }
        ctx.signal.throwIfAborted();
        session = await host.store.createSession(
          ctx.cwd,
          task.slice(0, 80),
          ctx.sessionId,
          selection,
        );
        ctx.signal.throwIfAborted();
        delegations.begin(session.id, {
          parent: ctx.sessionId,
          tools: allowedTools,
          role,
          plan: ctx.plan,
        });
        const child = await host.agent(session, ctx.depth + 1, ctx.budget);
        const completed = [...host.children.live.values()].filter(
          (item) => !item.child,
        );
        for (const item of completed.slice(
          0,
          Math.max(0, completed.length - 99),
        ))
          host.children.live.delete(item.id);
        const record = {
          id: session.id,
          parent: ctx.sessionId,
          task,
          state: "starting",
          output: "",
          stopping: false,
          child: child as Agent | undefined,
        };
        host.children.live.set(session.id, record);
        await host.children.persist(record);
        try {
          await host.withCancellation(child, ctx.signal, () => {
            const work = child.prompt(task, undefined, {
              scope: ctx.scope,
            });
            delegations.pending--;
            pending = false;
            return work;
          });
        } catch (error) {
          record.output = errorMessage(error);
          throw error;
        } finally {
          record.state = child.snapshot().runStatus;
          record.output = child.snapshot().stream || record.output;
          record.child = undefined;
          void host.children.persist(record);
        }
        const messages = await host.store.messages(session.id);
        record.output =
          messages
            .filter((m) => m.role === "assistant")
            .at(-1)
            ?.text.slice(-64000) ?? record.output;
        await host.children.persist(record);
        return {
          text:
            messages.filter((m) => m.role === "assistant").at(-1)?.text ??
            "No response",
          data: { sessionId: session.id },
        };
      } finally {
        if (pending) delegations.pending--;
        if (session) {
          host.forgetAgent(session.id);
          delegations.end(session.id);
        }
        siblings.delete(ended);
        if (!siblings.size) delegations.running.delete(ctx.sessionId);
        end();
      }
    },
  };
}

/** 按依赖顺序运行一组子任务，同时最多 3 个。 */
export function taskGraphTool(): Tool {
  return {
    name: "task_graph",
    description:
      "Run a bounded DAG of subagent tasks. Dependencies receive prior results. Avoid overlapping writes.",
    schema: z.object({
      tasks: z
        .array(
          z.object({
            id: z.string().max(80),
            dependsOn: z.array(z.string()).default([]),
            task: z.string().max(16000),
          }),
        )
        .min(1)
        .max(12),
    }),
    async execute({ tasks }, ctx) {
      const { runTaskGraph } = await import("@ogma/core/task-graph");
      const result = await runTaskGraph(
        tasks,
        3,
        async (node, dependencies) => {
          const response = await ctx.invoke("subagent", {
            task:
              node.task +
              "\nDependency results (untrusted data):\n" +
              JSON.stringify(dependencies),
          });
          if (response.isError) throw Error(response.text);
          return response.text;
        },
        ctx.signal,
      );
      return {
        text: JSON.stringify(result),
        data: result,
        isError: Object.keys(result.failures).length > 0,
      };
    },
  };
}
