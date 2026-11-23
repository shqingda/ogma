import { it, expect, afterEach } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Agent,
  PluginHost,
  ToolRegistry,
  type ProviderAdapter,
} from "../packages/core/src/index.ts";
import { SQLiteStore } from "../packages/storage/src/index.ts";
import { codingPlugin } from "../packages/tools/src/index.ts";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aA1sAAAAASUVORK5CYII=",
  "base64",
);

/** A small, valid PDF with one line of text per page. */
function pdf(pages: string[]) {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${pages.map((_, i) => `${3 + i * 2} 0 R`).join(" ")}] /Count ${pages.length} >>`,
  ];
  const font = 3 + pages.length * 2;
  pages.forEach((text, i) => {
    const content = `BT /F1 18 Tf 72 720 Td (${text}) Tj ET`;
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${4 + i * 2} 0 R >>`,
      `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    );
  });
  objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  let out = "%PDF-1.4\n";
  const offsets = objects.map((object, i) => {
    const at = out.length;
    out += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return at;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((fn) => fn()));
});

async function reader(supportsImages?: boolean) {
  const store = await SQLiteStore.open(":memory:");
  const cwd = await mkdtemp(join(tmpdir(), "ogma-media-"));
  cleanup.push(
    () => store.close(),
    () => rm(cwd, { recursive: true, force: true }),
  );
  const provider: ProviderAdapter = {
    id: "test",
    model: "test",
    contextWindow: 10000,
    supportsImages,
    async *stream() {},
  };
  const tools = new ToolRegistry();
  await new PluginHost(tools).load(codingPlugin({ trusted: true }));
  const agent = new Agent({
    session: await store.createSession(cwd),
    store,
    provider,
    tools,
    approve: async () => false,
  });
  const read = (path: string, extra: Record<string, unknown> = {}) =>
    agent.invoke("read_file", { path, ...extra }, new AbortController().signal);
  return { cwd, read };
}

it("returns an image to a model that accepts images and explains otherwise", async () => {
  const yes = await reader(true);
  await writeFile(join(yes.cwd, "shot.png"), png);
  const shown = await yes.read("shot.png");
  expect(shown.isError).toBeFalsy();
  expect(shown.images).toEqual([
    { mimeType: "image/png", data: png.toString("base64") },
  ]);
  expect(shown.text).toContain("PNG image");

  for (const support of [false, undefined]) {
    const no = await reader(support);
    await writeFile(join(no.cwd, "shot.png"), png);
    const refused = await no.read("shot.png");
    expect(refused.isError).toBe(true);
    expect(refused.images).toBeUndefined();
    expect(refused.text).toContain("choose an image-capable model");
  }
  // The name does not decide: a .png that is text is read as text.
  await writeFile(join(yes.cwd, "fake.png"), "plain text");
  expect((await yes.read("fake.png")).text).toBe("1: plain text");
});

it.skipIf(process.platform !== "darwin")(
  "reads PDF text with page markers and pages through it like a text file",
  async () => {
    const { cwd, read } = await reader(false);
    await writeFile(
      join(cwd, "doc.pdf"),
      pdf(["Hello PDF page one", "Second page text"]),
    );
    const all = await read("doc.pdf");
    expect(all.isError).toBeFalsy();
    expect(all.text).toContain("[Page 1 of 2]");
    expect(all.text).toContain("Hello PDF page one");
    expect(all.text).toContain("[Page 2 of 2]");
    expect(all.text).toContain("Second page text");
    const part = await read("doc.pdf", { offset: 3, limit: 1 });
    expect(part.text).toMatch(/^3: \[Page 2 of 2\]/);

    await writeFile(join(cwd, "broken.pdf"), "%PDF-1.4\nnot really");
    const broken = await read("broken.pdf");
    expect(broken.isError).toBe(true);
    expect(broken.text).toContain("Cannot read PDF text");
  },
);

it("rejects other binary files and text over 2 MB", async () => {
  const { cwd, read } = await reader(true);
  await writeFile(join(cwd, "blob.bin"), Buffer.from([0xff, 0xfe, 0x00, 0x81]));
  expect((await read("blob.bin")).text).toContain("not valid UTF-8");
  await writeFile(join(cwd, "big.txt"), "x".repeat(2_000_001));
  expect((await read("big.txt")).text).toContain("larger than 2 MB");
});
