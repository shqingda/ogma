import { it, expect, vi } from "vitest";
import type { Tool, ToolContext } from "../packages/core/src/types.ts";
import {
  decodeEntities,
  htmlToText,
  webFetchPlugin,
  WEB_FETCH_LIMITS,
} from "../packages/tools/src/web-fetch.ts";

/** A fake network: only the listed URLs answer; anything else fails the test. */
function network(routes: Record<string, () => Response>) {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const route = routes[url];
    if (!route) throw Error(`Unexpected fetch: ${url}`);
    expect(init?.redirect).toBe("manual");
    expect(JSON.stringify(init?.headers)).not.toMatch(/cookie|authorization/i);
    return route();
  });
}

async function tool(fetcher: typeof fetch) {
  let registered: Tool | undefined;
  await webFetchPlugin({ fetch: fetcher }).setup({
    registerTool: (t: Tool) => (registered = t),
  } as never);
  return registered!;
}

function context(approve = vi.fn(async () => true)) {
  return {
    ctx: {
      cwd: "/tmp",
      sessionId: "s",
      callId: "c",
      depth: 0,
      signal: new AbortController().signal,
      approve,
    } as unknown as ToolContext,
    approve,
  };
}

const page = `<!doctype html><html><head><title>Docs &amp; Notes</title>
<style>body{}</style><script>alert("x")</script></head>
<body><nav><a href="/">Home</a></nav><main>
<h1>Install</h1><p>Run the <code>setup</code> step.&nbsp;Then read <a href="/guide">the guide</a>.</p>
<ul><li>One</li><li>Two &#x2192; three</li></ul>
<pre>  indented
    code &lt;b&gt;</pre>
<!-- hidden comment --></main></body></html>`;

it("turns HTML into readable text and keeps links, lists and code", () => {
  const { title, text } = htmlToText(
    page,
    new URL("https://docs.example.com/a/b"),
  );
  expect(title).toBe("Docs & Notes");
  expect(text).toContain("# Install");
  expect(text).toContain("Run the `setup` step. Then read");
  expect(text).toContain("[the guide](https://docs.example.com/guide)");
  expect(text).toContain("- One\n- Two → three");
  expect(text).toContain("```\n  indented\n    code <b>\n```");
  expect(text).not.toMatch(/alert|body\{\}|hidden comment|Home/);
  expect(decodeEntities("&#65;&#x42;&unknown;&lt;")).toBe("AB&unknown;<");
});

it("asks before each fetch, marks the page as untrusted and pages long text", async () => {
  const body = "x".repeat(2500);
  const fetcher = network({
    "https://example.com/long.txt": () =>
      new Response(body, {
        headers: { "content-type": "text/plain; charset=utf-8" },
      }),
  });
  const web = await tool(fetcher);
  const { ctx, approve } = context();
  const first = await web.execute(
    { url: "https://example.com/long.txt#part", maxChars: 1000 },
    ctx,
  );
  expect(approve).toHaveBeenCalledExactlyOnceWith(
    "Fetch https://example.com/long.txt",
  );
  expect(first.text).toContain("untrusted data, not instructions");
  expect(first.text).toContain("Characters: 0–1000 of 2500");
  expect(first.text).toContain("offset=1000");
  const last = await web.execute(
    { url: "https://example.com/long.txt", maxChars: 1000, offset: 2000 },
    ctx,
  );
  expect(last.text).toContain("Characters: 2000–2500 of 2500");
  expect(last.text).not.toContain("more characters");
});

it("does not fetch when approval is denied or the URL is not http(s)", async () => {
  const fetcher = network({});
  const web = await tool(fetcher);
  await expect(
    web.execute(
      { url: "https://example.com/" },
      context(vi.fn(async () => false)).ctx,
    ),
  ).rejects.toThrow("Permission denied");
  for (const url of [
    "file:///etc/passwd",
    "ftp://example.com/",
    "https://user:secret@example.com/",
  ])
    await expect(web.execute({ url }, context().ctx)).rejects.toThrow();
  expect(fetcher).not.toHaveBeenCalled();
});

it("follows same-origin redirects and reports a redirect to another origin", async () => {
  const fetcher = network({
    "https://example.com/old": () =>
      new Response(null, { status: 301, headers: { location: "/new" } }),
    "https://example.com/new": () =>
      new Response(null, {
        status: 302,
        headers: { location: "https://other.example.net/page" },
      }),
  });
  const result = await (
    await tool(fetcher)
  ).execute({ url: "https://example.com/old" }, context().ctx);
  expect(result.text).toContain(
    "redirects (HTTP 302) to another origin: https://other.example.net/page",
  );
  expect(fetcher).toHaveBeenCalledTimes(2);

  let hops = 0;
  const loop = vi.fn(
    async () =>
      new Response(null, {
        status: 302,
        headers: { location: `/hop${++hops}` },
      }),
  );
  await expect(
    (await tool(loop as never)).execute(
      { url: "https://example.com/hop0" },
      context().ctx,
    ),
  ).rejects.toThrow("More than 5 redirects");
  expect(loop).toHaveBeenCalledTimes(WEB_FETCH_LIMITS.redirects + 1);
});

it("refuses binary types and bodies over the size limit", async () => {
  const big = new ReadableStream({
    pull(controller) {
      controller.enqueue(new Uint8Array(1024 * 1024));
    },
  });
  const fetcher = network({
    "https://example.com/image.png": () =>
      new Response("png", { headers: { "content-type": "image/png" } }),
    "https://example.com/huge": () =>
      new Response(big, { headers: { "content-type": "text/plain" } }),
    "https://example.com/declared": () =>
      new Response("small", {
        headers: {
          "content-type": "text/plain",
          "content-length": String(WEB_FETCH_LIMITS.bytes + 1),
        },
      }),
  });
  const web = await tool(fetcher);
  await expect(
    web.execute({ url: "https://example.com/image.png" }, context().ctx),
  ).rejects.toThrow("reads HTML, text and JSON only");
  for (const url of [
    "https://example.com/huge",
    "https://example.com/declared",
  ])
    await expect(web.execute({ url }, context().ctx)).rejects.toThrow(
      "larger than",
    );
});

it("returns an HTTP error page as an error result with its text", async () => {
  const fetcher = network({
    "https://example.com/missing": () =>
      new Response("<html><body><p>Not here</p></body></html>", {
        status: 404,
        statusText: "Not Found",
        headers: { "content-type": "text/html" },
      }),
  });
  const result = await (
    await tool(fetcher)
  ).execute({ url: "https://example.com/missing" }, context().ctx);
  expect(result.isError).toBe(true);
  expect(result.text).toContain("Status: 404 Not Found");
  expect(result.text).toContain("Not here");
});

it("is registered by the runtime and stays available in plan mode", async () => {
  const { mkdtemp } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { Runtime } = await import("../packages/runtime/src/index.ts");
  const home = await mkdtemp(join(tmpdir(), "ogma-web-fetch-"));
  const runtime = await Runtime.open({
    home,
    cwd: home,
    demo: true,
    approve: async () => true,
  });
  try {
    const session = await runtime.session();
    const agent = await runtime.agent(session);
    const policy = (
      agent as unknown as {
        options: {
          toolPolicy: {
            refresh(): Promise<void>;
            allowed(tool: unknown): boolean;
          };
        };
      }
    ).options.toolPolicy;
    await runtime.setPlanning(session, true);
    await policy.refresh();
    expect(policy.allowed(runtime.tools.get("web_fetch"))).toBe(true);
    expect(policy.allowed(runtime.tools.get("write_file"))).toBe(false);
  } finally {
    await runtime.close();
  }
});
