# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

<!-- The product itself is a terminal TUI. This file scopes the brand presentation surface; the identity must also survive at one terminal cell. -->

## Users

Developers working in real repositories from a terminal, on macOS first. They run an agent against live code, not a chat sandbox: they watch it read files, edit, run checks, and stop for permission. They value local control, visible state, and a tool that behaves like an instrument rather than an assistant persona.

## Product Purpose

Ogma is an independent TypeScript coding agent. It opens a real project, reads code, edits files, runs checks, and recovers from failures inside a fullscreen terminal UI. It talks to model providers through its own transports and renders with its own terminal kernel and editor, ported from `pi-tui` 1.5.2; it does not launch, embed or talk to the Pi coding agent. Success means a developer can hand over a real coding loop without losing sight of what changed or who approved it.

## Positioning

The agent loop, the file boundaries, and the approval surface are Ogma's own; it is not a wrapper around Pi's agent loop. Execution stays local, credentials stay on the host, and every privileged operation is a visible, reviewable decision rather than an opaque capability. The interface refuses decorative activity: status changes are immediate, and nothing animates just to look busy.

## Operating Context

A fullscreen TUI for an 18–36 row terminal; keyboard-first navigation; approval panels above the editor; session history in SQLite; data in `~/.ogma`; macOS workspace sandbox for commands; optional MCP, Skills, LSP, index, browser, plugins, subagents, scheduled jobs. The brand also appears in the README, package metadata, documentation, and release pages. A terminal cell is a first-class size.

## Capabilities and Constraints

Node 26.12.1+, pnpm 12.21.0, `rg`, and a C11 compiler are required to run from source. macOS is the initial supported host. No cloud execution, no central account, no cloud history backup. Command execution is sandboxed with no network by default. TypeScript and SQLite are implementation facts, not brand claims. No pricing, customer logos, benchmarks, or availability claims exist to reuse.

## Brand Commitments

The name is _ogma_; the command is `ogma`, or `og` for short. The product was renamed from hikaro on 2026-11-11: the earlier red sun mark read too easily as a national flag. A first ogma identity written in Ogham strokes was retired on 2026-11-12 because nobody could read it without an explanation; its files were removed on 2026-11-23 and stay in Git history. The current identity is a heavy lowercase wordmark set in Bricolage Grotesque Bold, and a mark made of the command, `og`, in paper on a square of Ogma Blue `#2B5FA6`; the terminal accent uses Ogma Blue on light terminals and Night `#7AA8EA` on dark ones. The visual philosophy is in `brand/identity/philosophy.md` and the rules in `brand/identity/README.md`. Forbidden by the brief: circles, discs, suns, rays or flags; borrowed runic or Celtic symbols; abstract marks that need explaining; gradients, shadows or glow.

## Evidence on Hand

The current identity lives in `brand/identity/`; superseded icon, wordmark and exploration files were removed on 2026-11-01 and remain in git history. Product documentation is in `README.md`, `PLAN.md`, `TODO.md`, and `docs/`. There are no approved customer stories, press, or marketing claims; none may be invented.

## Product Principles

1. **Agency is visible.** The human grants or withholds permission; the interface makes that act legible without ceremony.
2. **Light, not glow.** Illumination comes from precision, contrast, and negative space, never from added effects.
3. **Calm under constraint.** Boundaries, budgets, and approvals produce steadiness rather than noise.
4. **Work at real scale.** The identity must hold at 16 px, in one terminal cell, in pure black and white, and at billboard size.
5. **Craft over costume.** Every form is drawn from the product's own mechanics, not from generic AI or Japanese surface cues.

## Accessibility & Inclusion

The identity must survive monochrome, low-resolution terminals, dark and light grounds, and reduced-motion contexts. Motion in the brand presentation must respect `prefers-reduced-motion` and never rely on color alone for meaning.
