import * as z from "zod";
import type { Tool } from "@ogma/core";
import type { RuntimeOptions } from "./index.ts";
import {
  proposalSchema,
  questionsSchema,
  stepStatusSchema,
  type Planning,
} from "./planning.ts";

/** 向用户提问。没有能回答的界面时，工具返回错误，模型不能自行编答案。 */
export function askUserTool(
  /** 每次提问时再取，客户端可能后来才接上。 */
  current: () => RuntimeOptions["askUser"],
): Tool {
  return {
    name: "ask_user",
    description:
      "Ask 1–3 structured questions. Provide distinct IDs and optional choices; the user may answer freely or cancel.",
    schema: questionsSchema,
    execute: async ({ questions }, ctx) => {
      const askUser = current();
      if (!askUser)
        throw Error("Structured questions require an interactive client");
      const answers = await askUser(
        questions,
        ctx.signal,
        ctx.sessionId,
        ctx.scope,
      );
      ctx.signal.throwIfAborted();
      return answers
        ? { text: JSON.stringify(answers), data: { answers } }
        : {
            text: "User cancelled the questions. Do not infer answers or execute a plan.",
            isError: true,
          };
    },
  };
}

/** 提交计划。只有用户能批准，模型提交之后必须结束本轮。 */
export function submitPlanTool(planning: Planning): Tool {
  return {
    name: "submit_plan",
    description:
      "Save a plan for user review. After saving, end the turn. Only the user can approve execution.",
    schema: proposalSchema,
    execute: async (proposal, ctx) => {
      await ctx.checkpoint?.();
      const plan = await planning.propose(ctx.sessionId, proposal);
      return {
        text: `Plan saved for review (${plan.id}). End this turn; remain read-only until the user confirms.`,
        data: { plan },
      };
    },
  };
}

/** 汇报计划进度。这是模型的自述，不代表工作已经验证。 */
export function updatePlanStepTool(planning: Planning): Tool {
  return {
    name: "update_plan_step",
    description:
      "Report the status of one step of the approved plan while executing it. Call when a step starts and when it completes, is blocked or is skipped. This records your report for the user; it does not verify the work.",
    schema: z.object({
      plan_id: z.string().uuid(),
      step: z.number().int().min(1).max(12),
      status: stepStatusSchema,
      note: z.string().min(1).max(500).optional(),
    }),
    execute: async ({ plan_id, step, status, note }, ctx) => {
      await ctx.checkpoint?.();
      await planning.load(ctx.sessionId, true);
      const progress = await planning.updateStep(ctx.sessionId, {
        planId: plan_id,
        step,
        status,
        ...(note ? { note } : {}),
      });
      return {
        text: `Step ${step} of ${progress.steps.length} recorded as ${status}.`,
        data: { progress },
      };
    },
  };
}
