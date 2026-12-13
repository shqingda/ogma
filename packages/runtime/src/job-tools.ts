import { randomUUID } from "node:crypto";
import * as z from "zod";
import type { Tool } from "@ogma/core";
import type { SQLiteStore } from "@ogma/storage";

/** 定时任务。新建一个会话存放它，到点后由 `JobScheduler` 执行。 */
export function scheduleTaskTool(store: SQLiteStore): Tool {
  return {
    name: "schedule_task",
    description:
      "Persist a one-shot task to run no earlier than an ISO timestamp. Requires a running Ogma host. Interrupted tasks are never automatically replayed.",
    schema: z.object({
      task: z.string().min(1).max(16000),
      runAt: z.iso.datetime(),
    }),
    async execute({ task, runAt }, ctx) {
      if (!(await ctx.approve(`Schedule task for ${runAt}: ${task}`)))
        throw Error("Permission denied");
      const session = await store.createSession(
        ctx.cwd,
        task.slice(0, 80),
        ctx.sessionId,
        (await store.session(ctx.sessionId))?.modelSelection,
      );
      const job = {
        id: randomUUID(),
        sessionId: session.id,
        task,
        runAt: Date.parse(runAt),
        state: "queued" as const,
      };
      await store.putJob(job);
      return { text: JSON.stringify(job), data: job };
    },
  };
}

export function listJobsTool(store: SQLiteStore): Tool {
  return {
    name: "list_jobs",
    description:
      "List persistent task states. Interrupted jobs require inspection before a new task is scheduled.",
    schema: z.object({}),
    async execute() {
      const jobs = await store.jobs();
      return { text: JSON.stringify(jobs), data: jobs };
    },
  };
}
