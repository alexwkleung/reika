// The palette both front ends draw with: the TUI through chalk (ui/theme.ts), the page as
// `--reika-<slot>` CSS variables set at boot (web/client/palettevars.ts). Tweak here to retheme.
// Pattern across the app: accent = brand/focus, secondary = muted, warning = wait,
// error = problem, success = additions.

export const palette = {
  accent: '#d68cd6', // soft orchid magenta — pastel but luminous enough to read as focus/selection
  // Soft lilac: the one purple slot the palette had free — redder and brighter than the vibe
  // periwinkle, far off the link blue, lighter and more saturated than the chat heather, and a
  // clear step back from the orchid accent so code in prose no longer reads as a pink highlight.
  // Unbolded on purpose: code recurs several times a line, and bold stacked on the hue (and
  // brightened by some terminals) made it outweigh the prose it sits in.
  inlineCode: '#d5afee',
  // Tool activity: the call's `⏺`, its name, a result's `↳`, the paths in a change list. The
  // brightest grey, a clear step above secondary (L* 66) — the greys under it moved up when muted
  // was lightened, so it steps up with them to keep the ladder's top apart from the middle.
  tool: '#d4d4d4',
  // The `⏺` on a reply: a grey with a hint of orchid. Brightness alone (secondary against a call's
  // tool grey) left the two marks indistinguishable on some themes; a tint this faint claims no
  // meaning, so the cyan background call stays the one coloured exception. It sits ~10 L* under
  // tool (the step it kept when tool was #c8c8c8) so the marker still reads on a dark page while
  // staying clear of the call's dot, and well above secondary.
  reply: '#c4b4c4',
  // Named terminal colours in the TUI (theme.ts), so the user's terminal theme picks them; the
  // page takes these, chosen to sit with the pastels.
  info: '#7fd3dc',
  secondary: '#a0a0a0',
  // The quietest grey: metadata, hints, timers, placeholders. Kept clear of secondary (L* 66) so it
  // still recedes, but bright enough to hold 4.5:1 on the page's code background (#1d1d1d) and the
  // user bubble (#303030) rather than only on pure black.
  muted: '#8e8e8e',
  reasoning: '#6495ed', // cornflower blue: thinking-block bar, dimmer than the accent
  // The busy line during a prefill (#912). A warmer, softer cornflower: the family of the reasoning
  // blue it hands over to, tinted by Working to about 10° off it, so the two do not read as one.
  prefill: '#7a90ee',
  warning: '#e5d49a', // soft pastel yellow — luminous but easy on the eyes, matches the other accents
  queued: '#e8b87a', // soft pastel orange — `next ›` label on the queued list, complements the yellow warning
  // The `▎` bar on a nested (subagent) user bubble. `▎` is a legend, not decoration: the same
  // glyph marks the Thinking block (reasoning) and the user speaking (accent), so the color IS
  // the attribution. This is deliberately NOT `queued` — that orange marks the user's own words
  // waiting to be sent, and a queued message sits in the chrome while a subagent runs, so the two
  // would collide on the exact axis #172 exists to disambiguate. Apricot instead: it echoes the
  // syntax theme's number/literal tone (highlight.ts), which makes no claim about who is speaking.
  subagent: '#e0b48f',
  // The `unattended` badge in the status line (`auto approve`, the default, is drawn muted). A
  // standing mode, not a warning event, so it does not take `warning`: the context gauge in the
  // same line turns yellow at 80% fill. Soft coral — one step below the `bypass approvals` red on
  // the same severity ladder, and off the `queued` orange that also lives in the chrome.
  autoApprove: '#e8a090',
  error: '#ef7b7b',
  // A failed call's label. Its own slot because the TUI draws `error` in the terminal's own red,
  // which outweighs the pastel `warning` an exit status takes on the same rows.
  callFailed: '#ef7b7b',
  success: '#9fd49f',
  userBg: '#303030',
  // Status-line mode tags. Every mode gets its own soft hue so the tag reads at a glance
  // (none of them near the yellow warning); the heavily-used modes take the brighter pastels
  // and the secondary ones sit a step back in saturation.
  modeAgent: '#d7a8d7', // soft magenta, echoes the accent — the default workhorse
  modePlan: '#8fd0c8', // soft teal-cyan; also the plan-checklist header (PlanProgress) — teal = plan everywhere
  modeVibe: '#b4aee0', // soft periwinkle between plan teal and agent magenta — vibe runs both phases
  // Minimal: a desaturated slate, deliberately the quietest of the work-mode tags — the mode is
  // the harness doing LESS, and the chip should not read as louder than agent's.
  modeMinimal: '#9aa8b8',
  // Grind (#556): dusty rose — warm like the effort the mode asks for, pinker than the coral
  // auto-approve badge on the same line and well off the warning yellow.
  modeGrind: '#d89aa8',
  // Heather: a desaturated violet, greyer and darker than the vibe periwinkle and agent magenta
  // on either side of it in hue. Purple-tinted so it no longer reads as a disabled/grey chip
  // (#380), but the low saturation keeps it a secondary mode that recedes next to the two
  // pastel workhorses.
  modeChat: '#a892c4',
  // Basic (#1474): a dusty sky blue — the plainest mode, and a hue no other tag takes (off the
  // vibe periwinkle above it, the plan teal, and the minimal slate it would otherwise sit beside).
  modeBasic: '#8fb8d8',
  modeShell: '#9fd49f', // soft green, tied to the $ prompt
  // URLs in the model's prose: bare ones and the `(href)` of a markdown link. They were
  // chalk.dim, which on a light-on-dark terminal is a fainter white — indistinguishable from
  // the surrounding sentence (#397). A creamy lavender-blue: bluer and paler than the vibe
  // periwinkle so a link never reads as a mode tag, and well off the reasoning cornflower
  // that marks the Thinking bar. Underlined only on terminals that take OSC 8 hyperlinks
  // (markdown.ts): an underline promises a click, and elsewhere there is none to deliver.
  link: '#aac0f0',
  // `merged` on the status line's PR chip. GitHub's merged purple, so it reads without a legend.
  // Not `warning`, which the context gauge on the same line turns at 80% fill, and more saturated
  // than the agent tag's soft magenta at the other end of that line.
  prMerged: '#b48cf0',
};

// The brand's orchid ramp, pale bloom to deep plum: the header's bar and the falling petals. Not a
// slot above, so the page gets no variable for it.
export const ORCHID_RAMP = [
  [0xed, 0xc4, 0xe8],
  [0xa1, 0x3d, 0x93],
] as const;
