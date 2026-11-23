// /fork: choose where the branch starts. Both TUIs use this picker.
import type { OgmaView } from "./index.ts";

export type ForkPoint = { seq: number; text: string; timestamp?: number };
/** Fork everything, or end the branch before `beforeSeq` and offer `retry` again. */
export type ForkChoice = { beforeSeq?: number; retry?: string };

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

export async function chooseForkPoint(
  view: Pick<OgmaView, "openModelPanel" | "setError">,
  points: ForkPoint[],
): Promise<ForkChoice | undefined> {
  if (!points.length) return {};
  const { panel, signal, close } = view.openModelPanel();
  try {
    const selected = await panel.choose(
      "Fork from",
      [
        {
          value: "all",
          label: "Whole conversation",
          description: "Branch with every message",
        },
        ...points.map((point) => ({
          value: String(point.seq),
          label: oneLine(point.text).slice(0, 200) || "(empty message)",
          description: "Branch before this message and edit it again",
        })),
      ],
      "Newest first. A message you pick is not copied: it goes back in the composer of the new branch, to edit or send.",
      undefined,
      { search: true, cancelValue: "cancel" },
    );
    if (selected.value === "cancel") return undefined;
    if (selected.value === "all") return {};
    const point = points.find((p) => String(p.seq) === selected.value);
    return point ? { beforeSeq: point.seq, retry: point.text } : undefined;
  } catch (error) {
    if (!signal.aborted) view.setError(String(error));
    return undefined;
  } finally {
    close();
  }
}

/** `/fork` alone opens the picker; `/fork all` branches everything at once. */
export function parseForkArgument(arg: string) {
  const text = arg.trim();
  if (!text) return "pick" as const;
  if (text === "all") return "all" as const;
  throw Error("Use /fork to choose a point, or /fork all");
}
