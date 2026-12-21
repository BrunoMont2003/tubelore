# Tubelore design system — Reading room

Source of truth: `apps/web/src/index.css` (`@theme`). Visual reference: `design/app-redesign/01-reading-room.html`.

## Colors

| Token | Value | Usage |
| --- | --- | --- |
| `--color-paper` | `#fbf8f3` | Page background, conversation column (`apps/web/src/index.css`) |
| `--color-paper-2` | `#f4efe6` | Rail, segmented control track, inline code (`apps/web/src/index.css`) |
| `--color-paper-hover` | `#ece5d9` | Hover on rail items and icon buttons (`apps/web/src/index.css`) |
| `--color-surface` | `#ffffff` | Cards, composer, Evidence column, inputs (`apps/web/src/index.css`) |
| `--color-ink` | `#1f1b16` | Primary text, user bubble background (`apps/web/src/index.css`) |
| `--color-ink-2` | `#4a433b` | Secondary text, control labels (`apps/web/src/index.css`) |
| `--color-muted` | `#6b6259` | Metadata, hints (≥ 4.5:1 on paper) (`apps/web/src/index.css`) |
| `--color-line` | `#e7dfd3` | Dividers, card borders (`apps/web/src/index.css`) |
| `--color-line-strong` | `#d8cdbd` | Input and composer borders (`apps/web/src/index.css`) |
| `--color-line-dashed` | `#cfc4b4` | Dashed "New workspace" / add buttons (`apps/web/src/index.css`) |
| `--color-accent` | `#9c2f1f` | Primary actions, citation markers, focus ring (`apps/web/src/index.css`) |
| `--color-accent-ink` | `#ffffff` | Text on accent (`apps/web/src/index.css`) |
| `--color-accent-soft` | `#f6e6df` | Marker chips, Deep badge, highlighted evidence (`apps/web/src/index.css`) |
| `--color-accent-line` | `#e3c9bf` | Marker chip border (`apps/web/src/index.css`) |
| `--color-ok` | `#2f6b45` | "Up to date", done progress, trace checks (`apps/web/src/index.css`) |
| `--color-ok-soft` | `#e3f0e6` | Success backgrounds (`apps/web/src/index.css`) |
| `--color-warn` | `#7a4f00` | Warning text (budget, skipped, quota) (`apps/web/src/index.css`) |
| `--color-warn-soft` | `#fbf0d9` | Warning backgrounds (`apps/web/src/index.css`) |
| `--color-busy` | `#b7791f` | Indexing progress and status dot (`apps/web/src/index.css`) |
| `--color-danger` | `#a1261b` | Errors, destructive actions (`apps/web/src/index.css`) |
| `--color-danger-soft` | `#fbe9e6` | Error backgrounds (`apps/web/src/index.css`) |
| `--color-channel-1` | `#7c4a2d` | Channel avatar background, 1st source (`apps/web/src/index.css`) |
| `--color-channel-2` | `#2f5d6b` | Channel avatar background, 2nd source (`apps/web/src/index.css`) |
| `--color-channel-3` | `#5b4a7c` | Channel avatar background, 3rd source (`apps/web/src/index.css`) |
| `--color-channel-4` | `#4f5d2f` | Channel avatar background, 4th source, then repeat (`apps/web/src/index.css`) |

## Typography

| Token | Value | Usage |
| --- | --- | --- |
| `--font-serif` | `ui-serif, "Iowan Old Style", "Palatino Linotype", Palatino, Georgia, serif` | Brand, headings, answer text (17.5px / 1.7), quotes in italic (`apps/web/src/index.css`) |
| `--font-sans` | `ui-sans-serif, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif` | UI text, body 15px / 1.5, labels 13px (`apps/web/src/index.css`) |
| `--font-mono` | `ui-monospace, "SF Mono", Menlo, Consolas, monospace` | Timestamps, search terms, examples (`apps/web/src/index.css`) |

Section labels: 12px sans, uppercase, 0.08em tracking, muted.

## Spacing and radius

Tailwind default spacing scale. Radius: 8px controls, 10px cards and inputs, 16px composer and user bubble (with a 4px tail corner), full for chips and pills.

## Shadows

| Token | Value | Usage |
| --- | --- | --- |
| `--shadow-composer` | `0 1px 2px rgb(31 27 22 / 0.06), 0 8px 24px rgb(31 27 22 / 0.06)` | Composer card (`apps/web/src/index.css`) |

## Motion

Only short color/border transitions (~150 ms) on hover and evidence highlight. `prefers-reduced-motion: reduce` disables transitions and animations globally (`apps/web/src/index.css`).

## Components

- **Rail** (≥ 1024 px): brand, workspace list with `aria-current`, dashed "New workspace", usage meter with progressbar, user + Settings + Sign out.
- **Conversation**: serif workspace title, sources chip with status dot and label, thread max 680 px, composer card with Quick/Deep segmented control (`aria-pressed`).
- **Citation marker**: small accent-soft chip with the number; hover/focus fills accent and highlights its evidence card.
- **Evidence card**: number badge, title, source line, italic serif quote, "Watch from mm:ss" link.
- **Status**: always text plus color ("Up to date", "Indexing"), never color alone.
- **Mobile** (< 1024 px): top bar with menu button opening a sheet (workspaces, sources, add source); evidence as a horizontal card row under each answer.
