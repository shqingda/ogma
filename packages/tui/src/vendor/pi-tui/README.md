# Vendored from pi-tui

These files are copied from [earendil-works/pi](https://github.com/earendil-works/pi),
`packages/tui/src`, so Hikaro owns the editor it extends instead of patching a
dependency's private members.

- Upstream version: **1.5.2** (tag `v1.5.2`, commit `b4afdddf44e059c67ccf5097e5317d913521b470`)
- License: MIT, see [LICENSE](LICENSE)
- Files: `components/editor.ts` → `editor.ts`, `kill-ring.ts`, `undo-stack.ts`, `word-navigation.ts`

## Local changes

Every change is marked with a `HIKARO:` comment, except type-only assertions.

1. Imports of pi-tui modules go through `../../kernel.ts`, the only file that imports pi-tui.
2. `Editor.segment` is `protected` (upstream: `private`) so `ActivityEditor` can merge image tokens.
3. Four non-null assertions (`!`) in `editor.ts` satisfy Hikaro's `noUncheckedIndexedAccess`. They do not change runtime behavior.

The upstream formatting is kept, and Prettier ignores this folder, so the files can be diffed against upstream.

## Upgrading pi-tui

`tests/pi-tui-guard.test.ts` fails when the installed pi-tui version differs from the version above. When it fails:

1. Diff these files against the new tag, for example
   `gh api -H "Accept: application/vnd.github.raw" "repos/earendil-works/pi/contents/packages/tui/src/components/editor.ts?ref=vX.Y.Z"`.
2. Merge the upstream changes you want, then re-apply the local changes listed above.
3. Update the version and commit above, then run `pnpm check`.
