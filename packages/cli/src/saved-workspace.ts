/** 上次退出时附加式界面打开的会话，以及各自使用的客户端 ID。 */
export type SavedWorkspace = {
  sessions?: Array<{ id: string; clientId: string }>;
  open?: string[];
  selected?: string;
};

/**
 * 检查保存的工作台，返回会话到客户端 ID 的对应关系。
 *
 * 文件可能被手改或损坏。客户端 ID 决定连到主机上的哪份状态，两个会话共用同一个
 * 会互相顶掉连接，所以有任何不对就整体拒绝，不做部分恢复。
 */
export function savedClientIds(saved: SavedWorkspace | null) {
  const known = new Map<string, string>();
  if (
    saved !== null &&
    (typeof saved !== "object" ||
      Array.isArray(saved) ||
      (saved.sessions !== undefined && !Array.isArray(saved.sessions)) ||
      (saved.open !== undefined &&
        (!Array.isArray(saved.open) ||
          saved.open.length > 8 ||
          saved.open.some((id) => typeof id !== "string"))) ||
      (saved.selected !== undefined && typeof saved.selected !== "string"))
  )
    throw Error("Invalid saved workspace");
  const scopes = new Set<string>();
  for (const entry of saved?.sessions ?? []) {
    if (
      known.size >= 1024 ||
      typeof entry?.id !== "string" ||
      !entry.id ||
      entry.id.length > 128 ||
      typeof entry.clientId !== "string" ||
      !/^[A-Za-z0-9_-]{1,64}$/.test(entry.clientId) ||
      known.has(entry.id) ||
      scopes.has(entry.clientId)
    )
      throw Error("Invalid saved workspace sessions");
    known.set(entry.id, entry.clientId);
    scopes.add(entry.clientId);
  }
  return known;
}
