import type { HikaroView } from "./index.ts";
import type { MessageSearchPage } from "../../protocol/src/contracts.ts";

export type SearchContent = { data: string; nextOffset: number | null };
/** Both backends forward this as `messages.content` params. */
type SearchContentRequest = {
  seq: number;
  field: "text";
  offset: number;
  limit: number;
};
const sectionSize = 16000;

/** Same bounded search and reader for local and attached TUI sessions. */
export async function openMessageSearch(
  view: HikaroView,
  query: string,
  search: (query: string, before?: number) => Promise<MessageSearchPage>,
  content: (request: SearchContentRequest) => Promise<SearchContent>,
) {
  const read = async (seq: number, start: number, end: number) => {
    // Inspect a code unit on each side so adjacent sections place a split
    // surrogate pair wholly in the later section.
    const from = Math.max(0, start - 1);
    let raw = "";
    let offset: number | null = from;
    do {
      signal.throwIfAborted();
      const limit = end + 1 - offset;
      const part: SearchContent = await content({
        seq,
        field: "text",
        offset,
        limit,
      });
      if (
        typeof part.data !== "string" ||
        part.data.length > limit ||
        (part.nextOffset !== null &&
          (!part.data.length || part.nextOffset !== offset + part.data.length))
      )
        throw Error("Invalid message page");
      raw += part.data;
      offset = part.nextOffset;
    } while (offset !== null && offset <= end);
    const boundary = (position: number) => {
      const index = position - from;
      return /[\uD800-\uDBFF][\uDC00-\uDFFF]/.test(
        raw.slice(Math.max(0, index - 1), index + 1),
      )
        ? index - 1
        : index;
    };
    const cut = boundary(end);
    return {
      data: raw.slice(boundary(start), cut),
      hasMore: offset !== null || cut < raw.length,
    };
  };
  const { panel, signal, close } = view.openModelPanel();
  try {
    if (!query.trim())
      query = await panel.prompt(
        "Search messages · Enter search · Esc cancel",
        false,
        "",
        { cancelValue: "" },
      );
    if (!query.trim()) return;
    const cursors: (number | undefined)[] = [undefined];
    let page = 0,
      selected: string | undefined;
    for (;;) {
      panel.progress("Searching message history…");
      const results = await search(query, cursors[page]);
      signal.throwIfAborted();
      const choice = await panel.choose(
        `Search: ${query} · page ${page + 1}`,
        [
          ...results.items.map((item) => ({
            value: String(item.seq),
            label: `${item.role} · #${item.seq}`,
            description: item.snippet,
          })),
          ...(page ? [{ value: "previous", label: "Previous results" }] : []),
          ...(results.nextBefore !== null
            ? [{ value: "next", label: "Older results" }]
            : []),
          { value: "close", label: "Close search" },
        ],
        results.items.length
          ? "Literal text · this session · newest first"
          : "No matching messages in this session",
        undefined,
        {
          search: false,
          cancelValue: "close",
          selectedValue: selected,
          enterAction: "open",
        },
      );
      if (choice.value === "close") return;
      if (choice.value === "previous") {
        page--;
        continue;
      }
      if (choice.value === "next") {
        cursors[++page] = results.nextBefore!;
        continue;
      }
      const item = results.items.find(
        (row) => String(row.seq) === choice.value,
      );
      if (!item) continue;
      selected = choice.value;
      // Place the hit near the top, including when it would have crossed a
      // fixed section boundary. Older hosts start at the beginning.
      const matchOffset = item.matchOffset ?? 0;
      const atBeginning =
        matchOffset <= 80 && !item.snippet.slice(0, matchOffset).includes("\n");
      const anchor =
        Number.isSafeInteger(matchOffset) && matchOffset > 0 && !atBeginning
          ? matchOffset
          : 0;
      const matchSection = Math.ceil(anchor / sectionSize);
      let section = matchSection;
      for (;;) {
        panel.progress("Loading message…");
        const end = anchor + (section - matchSection + 1) * sectionSize;
        const content = await read(
          item.seq,
          Math.max(0, end - sectionSize),
          end,
        );
        signal.throwIfAborted();
        const action = await panel.readDocument(
          `${item.role} · #${item.seq} · section ${section + 1}`,
          content.data,
          [
            ...(section
              ? [{ value: "previous", label: "Previous section" }]
              : []),
            ...(content.hasMore
              ? [{ value: "next", label: "Next section" }]
              : []),
          ],
        );
        if (action.value === "previous") section--;
        else if (action.value === "next") section++;
        else break;
      }
    }
  } finally {
    close();
  }
}
