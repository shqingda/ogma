// web_search against a results page served on this machine; no test reaches
// the real search site.
import { afterEach, expect, it, vi } from "vitest";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type {
  PermissionRequest,
  Tool,
  ToolContext,
} from "../packages/core/src/types.ts";
import { webSearchPlugin } from "../packages/tools/src/web-search.ts";
import { canAutoApprove } from "../packages/runtime/src/permissions.ts";
import { Runtime } from "../packages/runtime/src/index.ts";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

const result = (href: string, title: string, snippet: string) =>
  `<div class="result results_links web-result"><h2 class="result__title">
  <a rel="nofollow" class="result__a" href="${href}">${title}</a></h2>
  <a class="result__snippet" href="${href}">${snippet}</a></div>`;
const redirect = (url: string) =>
  `//duckduckgo.com/l/?uddg=${encodeURIComponent(url)}&amp;rut=abc`;
const page = `<html><body>
${result("https://duckduckgo.com/y.js?ad_domain=ads.example&amp;u3=x", "Buy now", "An advert")}
${result(redirect("https://nodejs.org/en/docs?a=1&b=2"), "Node.js <b>Docs</b>", "Read &amp; run\n <b>Node</b>.")}
${result("https://blog.example.com/post", "A post", "")}
${result(redirect("https://example.org/"), "Other", "Elsewhere")}
</body></html>`;

/** The tool, talking to a local page; `asked` holds the approval texts. */
async function search(
  answer: { status?: number; body: string; headers?: Record<string, string> },
  allow = true,
) {
  const requests: URL[] = [];
  const server = createServer((request, response) => {
    requests.push(new URL(request.url!, "http://localhost"));
    expect(request.headers.cookie).toBeUndefined();
    response.writeHead(answer.status ?? 200, {
      "content-type": "text/html; charset=utf-8",
      ...answer.headers,
    });
    response.end(answer.body);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  cleanup.push(() => {
    server.closeAllConnections();
    return new Promise((done) => server.close(done));
  });
  const site = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  let tool!: Tool;
  await webSearchPlugin({ url: `http://${site}/html/` }).setup({
    registerTool: (registered: Tool) => (tool = registered),
  } as never);
  const asked: string[] = [];
  const run = (args: Record<string, unknown>, signal?: AbortSignal) =>
    tool.execute(tool.schema.parse(args), {
      cwd: "/tmp",
      sessionId: "s",
      signal: signal ?? new AbortController().signal,
      approve: async (reason: string) => {
        asked.push(reason);
        return allow;
      },
    } as unknown as ToolContext);
  return { run, requests, asked, site, tool };
}

it("asks with the query and the site, then lists the results", async () => {
  const { run, requests, asked, site } = await search({ body: page });
  const found = await run({ query: " node  docs & more " });
  expect(asked).toEqual([
    `Search the web for "node docs & more". The query is sent to ${site}.`,
  ]);
  expect(requests).toHaveLength(1);
  expect(requests[0]!.searchParams.get("q")).toBe("node docs & more");
  expect(found.text).toContain("untrusted data");
  // Adverts are left out, redirect links resolved.
  expect((found.data as { results: unknown }).results).toEqual([
    {
      title: "Node.js Docs",
      url: "https://nodejs.org/en/docs?a=1&b=2",
      snippet: "Read & run Node.",
    },
    { title: "A post", url: "https://blog.example.com/post", snippet: "" },
    { title: "Other", url: "https://example.org/", snippet: "Elsewhere" },
  ]);
});

it("sends nothing when the search is refused or the query is empty", async () => {
  const { run, requests, tool } = await search({ body: page }, false);
  await expect(run({ query: "secret plan" })).rejects.toThrow(
    "Permission denied",
  );
  expect(requests).toEqual([]);
  expect(tool.schema.safeParse({ query: "  " }).success).toBe(false);
});

it("filters by domain, subdomains included", async () => {
  const { run } = await search({ body: page });
  const urls = async (args: Record<string, unknown>) =>
    (
      (await run({ query: "q", ...args })).data as {
        results: Array<{ url: string }>;
      }
    ).results.map(({ url }) => new URL(url).hostname);
  expect(await urls({ allowedDomains: ["Example.com"] })).toEqual([
    "blog.example.com",
  ]);
  expect(await urls({ blockedDomains: ["example.com", "nodejs.org"] })).toEqual(
    ["example.org"],
  );
  expect(
    (await run({ query: "q", allowedDomains: ["ample.com"] })).text,
  ).toContain("None of the 3 results");
});

it("tells no results from a page it cannot read", async () => {
  const none = await search({
    body: '<html><div class="no-results">No  results.</div></html>',
  });
  expect((await none.run({ query: "q" })).text).toBe(
    'No results found for "q".',
  );
  for (const [answer, message] of [
    [{ body: "<html><div class='card'>New layout</div></html>" }, /layout/],
    [{ body: "" }, /layout/],
    [
      { body: '<form id="challenge-form" action="/anomaly.js">' },
      /limiting automated searches/,
    ],
    [{ status: 202, body: page }, /limiting automated searches \(HTTP 202\)/],
    [{ status: 429, body: "" }, /limiting automated searches/],
    [{ status: 500, body: page }, /HTTP 500/],
    [
      { status: 302, body: "", headers: { location: "http://127.0.0.1:1/" } },
      /HTTP 302/,
    ],
  ] as const) {
    const { run } = await search(answer);
    await expect(run({ query: "q" })).rejects.toThrow(message);
  }
});

it("stops when the run is cancelled", async () => {
  const { run } = await search({ body: page });
  const controller = new AbortController();
  controller.abort(Error("stopped"));
  await expect(run({ query: "q" }, controller.signal)).rejects.toThrow(
    "stopped",
  );
});

it("is never approved by auto mode and stays available in Plan mode", async () => {
  expect(
    await canAutoApprove(
      {
        id: "1",
        sessionId: "s",
        tool: "web_search",
        reason: "",
        arguments: { query: "q" },
      } as PermissionRequest,
      "/tmp",
    ),
  ).toBe(false);
  const home = await mkdtemp(join(tmpdir(), "ogma-web-search-"));
  cleanup.push(() => rm(home, { recursive: true, force: true }));
  const approve = vi.fn(async () => false);
  const runtime = await Runtime.open({ home, cwd: home, demo: true, approve });
  cleanup.push(() => runtime.close());
  const session = await runtime.session();
  await runtime.setPlanning(session, true);
  const policy = (await runtime.agent(session)).options.toolPolicy!;
  expect(policy.allowed(runtime.tools.get("web_search")!)).toBe(true);
  expect(policy.instructions?.()).toContain("web_search");
});
