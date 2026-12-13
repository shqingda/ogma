// 本地与附加式界面启动时相同的部分。两者连接、保存和退出的方式不同，各自保留。
import { matchesKey } from "@ogma/tui/primitives";
import { promptCompletions } from "./prompt-commands.ts";
import { ripgrepNotice } from "./requirements.ts";
import type { SessionWorkspace } from "./session-workspace.ts";

/** 启动后要告诉用户的事，按显示顺序。 */
export async function startupNotices(
  home: string | undefined,
  cwd: string,
  keyNotice: string | undefined,
) {
  const missing = await ripgrepNotice();
  const { notice } = await promptCompletions(home, cwd);
  return [missing, notice, keyNotice].filter((text) => !!text) as string[];
}

/** 切换会话时没有视图接收按键，Ctrl+D 要在这里处理才能退出。 */
export function exitWhileSwitching(
  workspace: SessionWorkspace,
  exit: () => void,
) {
  return (data: string) => {
    if (workspace.switching && matchesKey(data, "ctrl+d")) {
      exit();
      return { consume: true as const };
    }
    return undefined;
  };
}
