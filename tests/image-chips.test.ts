import { expect, it } from "vitest";
import {
  inlineImagePaths,
  presentUserText,
  textWithImageReferences,
} from "../packages/tui/src/image-chips.ts";

it("turns a pasted screenshot path into an inline image token", () => {
  const pasted =
    "看 /var/folders/xt/T/NSIRD_screencaptureui_QOgfNS/Screenshot\\ 2026-10-31\\ at\\ 00.02.44.png 这个";
  const inline = inlineImagePaths(pasted);
  expect(inline.text).toBe("看 [Image #1] 这个");
  expect(inline.chips).toEqual([
    {
      label: "Image #1",
      path: "/var/folders/xt/T/NSIRD_screencaptureui_QOgfNS/Screenshot 2026-10-31 at 00.02.44.png",
    },
  ]);
  const stored = textWithImageReferences(inline.text, inline.chips);
  expect(stored).toContain("Screenshot 2026-10-31");
  const shown = presentUserText(stored);
  expect(shown.text).toBe("看 [Image #1] 这个");
  expect(shown.chips[0]?.path).toContain("Screenshot 2026-10-31");
  const nested = inlineImagePaths("/tmp/archive.png/截屏.jpg");
  expect(nested.text).toBe("[Image #1]");
  expect(nested.chips[0]?.path).toBe("/tmp/archive.png/截屏.jpg");
  const backup = "/tmp/截屏.png.backup";
  expect(inlineImagePaths(backup)).toEqual({ text: backup, chips: [] });
  const code = "```sh\ncat /tmp/example.png\n```\n`cat /tmp/example.png `\n";
  const example = inlineImagePaths(code + "/tmp/actual.png");
  expect(example.text).toBe(code + "[Image #1]");
  expect(example.chips.map((chip) => chip.path)).toEqual(["/tmp/actual.png"]);
  for (const path of ['./截图\\原件 "最终".png', '"截图".png', " 截图.png"]) {
    const reference = "@" + JSON.stringify(path);
    const draft = inlineImagePaths(reference);
    expect(draft.chips[0]?.path).toBe(path);
    expect(textWithImageReferences(draft.text, draft.chips)).toBe(reference);
  }
});

it("numbers new images after known ones and drops deleted tokens on send", () => {
  const first = inlineImagePaths("/tmp/a.png ");
  const second = inlineImagePaths(first.text + "/tmp/b.png", first.chips);
  expect(second.text).toBe("[Image #1] [Image #2]");
  // Deleting #1 keeps it known for undo, but it is not sent.
  const edited = "[Image #2]x";
  expect(textWithImageReferences(edited, second.chips)).toBe('@"/tmp/b.png" x');
  expect(textWithImageReferences("[Image #2][Image #2]", second.chips)).toBe(
    '@"/tmp/b.png" @"/tmp/b.png"',
  );
  const again = inlineImagePaths(edited + " /tmp/c.png", second.chips);
  expect(again.text).toBe("[Image #2]x [Image #3]");
});

it("copies a pasted image so a vanished screenshot can still be sent", async () => {
  const {
    mkdtempSync,
    writeFileSync,
    rmSync,
    readFileSync,
    mkdirSync,
    symlinkSync,
  } = await import("node:fs");
  const { join, relative } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const { stashImage } = await import("../packages/tui/src/image-stash.ts");
  const root = mkdtempSync(join(tmpdir(), "hikaro-stash-"));
  try {
    const source = join(
      root,
      "NSIRD_screencaptureui_x",
      `${"a".repeat(240)}截屏 1.png`,
    );
    const store = join(root, "cache");
    mkdirSync(join(root, "store"));
    symlinkSync(join(root, "store"), store, "dir");
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    mkdirSync(join(root, "NSIRD_screencaptureui_x"));
    writeFileSync(source, png);
    const inline = inlineImagePaths(
      `看 ${source.replaceAll(" ", "\\ ")}`,
      [],
      (path) => stashImage(path, store),
    );
    const chip = inline.chips[0]!;
    expect(inline.text).toBe("看 [Image #1]");
    expect(chip.source).toBe(source);
    expect(chip.path.startsWith(store)).toBe(true);
    const relativeSource = relative(process.cwd(), source);
    expect.soft(stashImage(relativeSource, store)).toBe(relativeSource);
    expect.soft(stashImage(chip.path, store)).toBe(chip.path);
    rmSync(join(root, "NSIRD_screencaptureui_x"), { recursive: true });
    expect(readFileSync(chip.path)).toEqual(png);
    expect(textWithImageReferences(inline.text, inline.chips)).toContain(
      chip.path,
    );
    // Pasting the same source again reuses the chip.
    expect(
      inlineImagePaths(
        `${inline.text} ${source.replaceAll(" ", "\\ ")}`,
        inline.chips,
      ).text,
    ).toBe("看 [Image #1] [Image #1]");
    const text = join(root, "notes.png");
    writeFileSync(text, "not an image");
    expect(stashImage(text, store)).toBe(text);
    const secret = join(root, ".ssh", "key.png");
    mkdirSync(join(root, ".ssh"));
    writeFileSync(secret, png);
    expect(stashImage(secret, store)).toBe(secret);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
