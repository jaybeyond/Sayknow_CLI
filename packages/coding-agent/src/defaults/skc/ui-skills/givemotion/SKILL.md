---
name: givemotion
description: Makes videos from HTML + CSS + JS with givemotion and renders MP4/WebM/GIF/ProRes. Use for any request to create, edit, check or render a video, animation, motion graphic, explainer, promo, logo sting, title card, lower third, animated chart or data story, captions, whiteboard/hand-drawn video, UI or product demo, or vertical social clip, or when a givemotion composition is open.
metadata:
  version: "0.1.8"
---

# givemotion: HTML in, video out

## SKC invocation

SKC loads this skill automatically for matching frontend UI/UX work.
Do not wait for a follow-up question. Apply the craft rules immediately
and keep going on the user's actual task.

This skill's companion reference files are appended inline at the end of
this document. Read them there; they are not separate files on disk.

## SKC: how this bundled copy runs

- `givemotion` is bundled for programmatic HTML/CSS/JS-to-MP4 video and motion graphics work (`npx givemotion check`, `review`, `render`). When building product UI demos, `stageshow` still governs the UI craft bar; for standalone explainers, promos, animated charts, and vertical clips, `givemotion` leads directly.
- Core references (`direction.md`, `review.md`, `api.md`, `timeline.md`) are inlined as appendices at the end of this skill.
- When you need one of the specialized recipe files listed below (`references/genres/*.md`, `references/techniques/*.md`, `references/charts.md`, `references/motion-design.md`, `references/styles.md`, etc.), read only the 1-2 needed files on demand from the pinned MIT commit:
  `https://raw.githubusercontent.com/givemotion/givemotion/5d7080a6b2c2481bccdf261f182a59bff424e1b9/skills/givemotion/<path>`.


A composition is one HTML file. Every frame is that page at a moment in time. CSS animations, transitions, Web Animations, timers, `requestAnimationFrame`, canvas and WebGL all run on a virtual clock, so what you write renders frame-exact and identically every time. No script tag or import is needed: the runtime (`window.gm`) and a preset stylesheet are injected for you.

This file is the core (read it all). Then read **only** the 1-3 technique recipes your video needs (table at the end): each shows how a pro builds that effect, with numbers and an example.

## The loop (for an edit, only the steps it needs)

0. **Direct.** Decide how a top studio would make this look. Start from what you have (brand kit, earlier videos, references, a detailed brief); research only what is still open, with a web search if you have one. Then write at the top of the HTML: the look, type system, motion language and shot list (time, on screen, move, hand-over). How: `references/direction.md`.
1. **Style frames.** Build the 2-3 key holds first, still, and `still` each: judge them as posters (one focal point, hierarchy, margins). Then animate.
2. **Write** the motion; `npx givemotion check video.html` as you go: fix every ✖; ⚠ are real faults unless meant; ℹ are style hints.
3. **Review.** `npx givemotion review video.html` (reads `brief.md` beside the page, or `--brief`) shows what a viewer sees: overview, the frames people read, motion strips, `beats.png` (each brief beat at its times). Check each beat word by word, score per `review/REVIEW.md`, fix the five worst. On the near-final cut, give one sub-agent the critic prompt in REVIEW.md, fix what it finds. Build scenes yourself, not via sub-agents (`references/review.md`). Brief times go in `data-expect`.
4. **Render:** `npx givemotion render video.html -o out/video.mp4`.

`--json` for machine output, `--help` for options. `still video.html -t 3.2 -o f.png` renders one moment; `inspect --at 4.5 --el "#logo"` says where an element is.

## How good motion is made here

The engine gives you any HTML/CSS/SVG/canvas and a frame-exact timeline; the look comes from how you choreograph it. Blind viewers preferred videos where every element was choreographed by hand over videos built from one-word presets.

1. **Choreograph by hand.** Use `gm.timeline` for anything that matters: explicit start times, per-move easing (a fast `expo.out` slam, a soft `sine.inOut` drift, a `back.out(1.6)` landing), offsets of 40-120 ms between related parts. Presets (`data-enter`, `data-camera`) are fine for small supporting things.
2. **Three layers on every hero moment:** the main move; secondary detail that sells it (blur while fast, a glow, a shadow that grows, follow-through, a ring or particles on impact); and ambient motion so the frame is never frozen (drifting background, slow camera push).
3. **Contrast in timing.** Fast in, slow settle; holds of 0.4-1 s after something lands; exits shorter than entrances. Never move everything at the same speed with the same curve.
4. **Follow the brief exactly** for colors, fonts, copy, sizes and timing; your craft goes into how things move, not into extra content.
5. **Frame 0 is the hook**, nothing is cut by the frame edge, text is big (titles 96-200 px, body ≥ 36 px at 1080p; in 9:16, size headlines to the width), one hero per moment, scenes flow into each other (push, whip, morph, match cut) rather than fading.
6. **Things come from things.** A new element is born from one already on screen, not spawned from nowhere: three circles squeeze out of the main one; a rectangle on screen slides over and becomes the underline; a card grows out of the clicked button; the logo's mark becomes the end card's mark. Reuse before you add. **Plant the next set early**: already in the world (small, dim) while this beat plays, so the camera reveals it.
7. **A camera move means "look here".** Push in only toward something the viewer should read next. Never zoom into empty space or into the old scene as a way to transition: to leave a scene, move sideways (push, whip, wipe) or carry an element across (morph, the rule above).
8. **Animate** `transform`/`translate`/`scale`/`rotate`/`opacity`/`filter`/`clip-path`, not `width`/`top`/`left`.
9. **Every element gets a planned life:** in, a readable hold (~1 s + 0.25 s a word), then an exit or hand-over. The shot list gives each hold.

## Hierarchy: one thing matters at a time

Viewers preferred videos where the eye always knew where to look.
- **Every line has a key word.** Give the word that carries the meaning contrast (accent color, heavier weight, bigger size, or a highlight drawn on); the rest stays quieter. One per line, at most two per screen. If everything is accent, nothing is.
- **Every moment has one hero:** the biggest, brightest thing with the most motion. Support is smaller (hero ≥ 1.6× the next size; three levels at most), dimmer (muted or 50-70% opacity), arrives after the hero and moves less. Effects (rings, sparks) frame the hero, never cross it.
- **Lead the eye in order:** the hero lands first; the key word gets its color or underline 0.2-0.4 s after the line settles; support follows. When the camera or a callout focuses on something, dim the rest.
- **Palette roles strictly:** accent for emphasis only, muted for secondary text.

## Easing: match the curve to the motion

- **Entering** decelerates (ease-out: `expo.out`, `power3.out`, or `back.out(1.4)` when it lands with weight).
- **Leaving** accelerates (ease-in: `power2.in`), shorter than the entrance (60-70%).
- **Moving from A to B** while visible, camera moves, a scale change of something already on screen: ease-in-out (`power2.inOut`, `sine.inOut`): it starts gently and lands gently.
- **Ambient drift:** long `sine.inOut`; `linear` only for loops (spins, tickers). Nothing that starts or stops on screen moves linearly.
- Leave `ease` out and the engine already does this (entrances spring in, moves ease in and out, exits ease in); when you set one, follow the rules above.

## Minimal composition

```html
<!doctype html>
<html data-width="1920" data-height="1080" data-fps="30" data-duration="2.5">
<head>
<style>
  :root { --bg: #0b0d12; --ink: #fff; --accent: #7c9cff; }
  body { background: var(--bg); color: var(--ink); font-family: Inter, sans-serif; }
  .scene { display: grid; place-items: center; }          /* .scene is already absolute + full frame */
  h1 { font-size: 160px; letter-spacing: -0.03em; margin: 0; }
  .glow { position: absolute; width: 900px; height: 900px; border-radius: 50%; background: var(--accent); filter: blur(160px); opacity: .25; }
</style>
</head>
<body>
  <section class="scene">
    <div class="glow"></div>
    <h1 id="t" data-split="chars">Hello</h1>
  </section>
  <script>
    gm.timeline('.scene')
      .from('.glow', { scale: 0.6, opacity: 0, duration: 1.2, ease: 'sine.out' }, 0)             // ambient: light blooms in…
      .to('.glow', { x: 220, y: -90, duration: 2.5, ease: 'sine.inOut' }, 0)                        // …and keeps drifting
      .from('#t .gm-char', { y: 140, opacity: 0, filter: 'blur(12px)', duration: 0.7, ease: 'expo.out', stagger: 0.05 }, 0.2) // main: fast in, blur while fast
      .fromTo('#t', { letterSpacing: '0.12em' }, { letterSpacing: '-0.03em', duration: 2.4, ease: 'expo.out' }, 0.2)        // detail: tracking tightens
      .to('#t', { scale: 1.06, duration: 1.9, ease: 'sine.inOut' }, 0.6);                        // the hold keeps breathing
  </script>
</body>
</html>
```

Built-in fonts: `Inter`, `JetBrains Mono`, `Playfair Display`, `Space Grotesk`, `Bebas Neue`, `Nunito`, `Caveat`; others via `@font-face`.

## Timing model (read this)

- Settings live on `<html>`: `data-width`, `data-height` (even numbers), `data-fps` (default 30), optional `data-duration`, optional `data-background`.
- Times are seconds: `1.5`, `1.5s`, `500ms`, `45f` (frames), `1:02.5`.
- **Clips.** An element with `data-start`, `data-duration` or `data-end` only exists (is `display`ed) from start to start+duration. Times are relative to its parent clip. Elements without timing are always there.
- **Video length** = `data-duration` on `<html>`, otherwise the end of the last clip.
- **Sequences.** `data-sequence` on a container plays its children one after another. Every child needs `data-duration`, or give the container `data-cuts="0 2.13 4.27"` (when each child starts; also `"beats: 0 4 8"` / `"bars: 0 1 2"`). `data-gap="0.2"` (negative = overlap). `data-transition="<name> <seconds> [easing]"` overlaps neighbours and animates the change; a child can set its own `data-transition` (how it comes in). **Each transition takes its length off the total**: 3 scenes of 4s with `fade 0.5` last 11s. Cuts on the beat, `data-cut-align`, and where a scene's time 0 then sits: `references/timeline.md`.
- **Transitions:** `push-`/`cover-`/`whip-`/`wipe-` + `left/right/up/down` (push: new pushes old out; cover: slides over; whip: fast) `diagonal` `clock` `iris` `zoom` `zoom-through` (old scene flies past) `flip` (3D) `dip` (through black) `blur` `fade-up` `fade`, and **`morph`**: elements with the same `data-morph="name"` in both scenes fly and resize from the old place to the new one while the rest crossfades. Carries a logo or card across; in one scene: `gm.fly`.
- **CSS animations run on clip time.** `animation: fade-up .6s .4s both` starts .4s after its clip appears. Use `both` (or `backwards`) fill so the element is hidden before its delay.
- **Something appears later inside a long scene** (one camera world, one whiteboard): the delay in `data-enter` counts from the start of the element's clip, so `data-enter="write 0.8 11.9"` writes a label 11.9 s into the scene and keeps it hidden until then. No extra clip needed.
- `gm.onFrame(fn)` gets the **video's** time, even in a scene; `gm.onFrame('#s', (local, info, el) => …)` counts from `#s`'s start, like `gm.timeline('#s')`.
- Timers, `requestAnimationFrame`, `Date.now()`, `performance.now()` are virtual and `Math.random()` is seeded. Normal web animation code works.

## Timeline: precise choreography (GSAP-style, built in)

For anything with more than a few moving parts, use `gm.timeline`: the GSAP API you know, computed from the time (frame-exact, parallel). Times are seconds **relative to the clip that contains the scope**.

```js
gm.timeline('#scene2')                                     // scope: selectors are looked up inside it
  .from('.title .gm-word', { y: 120, opacity: 0, rotate: 8, stagger: 0.06 })   // no ease: springs in
  .to('.card', { x: 400, y: -60, scale: 1.2 }, '+=0.3')                 // arcs, sized to the distance
  .fromTo('.bar', { scaleY: 0 }, { scaleY: 1, stagger: { each: 0.08, from: 'center' } }, '<')
  .to('#line', { draw: 1, duration: 1.5 }, 2)                       // draw an SVG stroke
  .to('.price', { textContent: 249, duration: 1.5 }, 2.5);          // count a number
gm.fly('#event', { from: '#slot2', at: 7.5, duration: 0.8 });      // fly from another element's box into its own place
```
`from()`/`fromTo()` show their start values from the clip's start (hidden until they enter). Overlapping tweens on one property: the latest start wins. Positions, all props and options, labels, keyframes, `gm.fly` and SVG caveats: `references/timeline.md`.

Also built in (tables in `references/api.md`): `data-enter`/`data-exit` presets, `data-split`, `data-stagger`, `data-count` (`-roll`), `data-roll`, `data-type` (typewriter), `data-scramble`, `data-camera` (push, float, shake…), `data-parallax`, `data-morph`, `data-fit`, `data-pulse`, easing names (GSAP names work), preset CSS keyframes and `var(--px)`, and ready-made blocks (`npx givemotion blocks`: captions, code-window, cursor, browser-window, charts…).

## Technique recipes (read the ones your video needs)

| Your video has… | Read |
|---|---|
| A logo, brand sting, intro or end card | `references/techniques/logo-reveal.md` |
| Big type that slams, stacks, rotates; a headline as the star | `references/techniques/kinetic-type.md` |
| Text reveals: words/chars, typewriter, write-on, scramble, highlight | `references/techniques/text-reveals.md` |
| Camera moves: push, follow, whip, bank, zoom to a detail, shake | `references/techniques/camera-moves.md` |
| Several scenes handing over (push, whip, morph, shape wipes) | `references/techniques/scene-transitions.md` |
| Glow, light sweeps, gradients, grain, blur, depth | `references/techniques/light-and-depth.md` |
| Numbers, counters, bar/line charts, callouts | `references/techniques/numbers-and-charts.md` |
| Lines that draw, routes, maps, pins, something travelling a path | `references/techniques/paths-and-maps.md` |
| Flat shapes: grow, squash, split, orbit, morph | `references/techniques/shapes-and-motion-graphics.md` |
| An app/UI with a cursor, clicks, typing, lists | `references/techniques/ui-demo.md` |
| Code in an editor, typing, line highlights | `references/techniques/code-on-screen.md` |
| Impact and energy: slams, shake, bursts, music beats | `references/techniques/impacts-and-energy.md` |
| Word-by-word captions, vertical 9:16 clips | `references/techniques/captions-vertical.md` |
| Whiteboard, sketch, hand-drawn | `references/techniques/hand-drawn.md` |
| A living background behind everything | `references/techniques/backgrounds-and-ambient.md` |

## API reference (look up when needed)

| When… | Read |
|---|---|
| An attribute, preset, easing name, preset CSS or block | `references/api.md` |
| `gm.timeline` in full: positions, keyframes, labels, `gm.fly`, SVG | `references/timeline.md` |
| `gm.camera` worlds, shots, `gm.path.travel`, riding, parallax | `references/camera.md` |
| `gm.chart.*`, chart blocks | `references/charts.md` |
| Diagrams, arrows, `data-sketch`, `gm.connect`, `gm.shape`, path morphs | `references/diagrams.md` |
| Music, beats, voice-over + `givemotion words`, video clips, captions | `references/media-audio.md` |
| Data/templates, `<gm-include>` (scope, scenes, brand kit), blocks, highlight, cursor | `references/data-templates.md` |
| `gm.onFrame`, canvas, three.js, `gm.burst`, springs, noise, random, Lottie | `references/javascript.md` |
| Render options, transparency, cache | `references/output.md` |
| Reviewing frames, learning from a reference video | `references/review.md` |
| A check code | `references/check-codes.md` |
| Motion principles, genres, looks | `references/motion-design.md`, `references/genres/`, `references/styles.md` |

---

## Appendix: api.md

# API: built-in attributes, presets, easings, preset CSS, blocks

Lookup tables. SKILL.md has the core; `references/timeline.md` has `gm.timeline` in full.

## Built-in motion (no JavaScript)

| Attribute | What it does |
|---|---|
| `data-enter="<preset> [dur] [delay] [easing]"` | Animate in at the start of the element's clip. Default: a spring timed to the move's size. |
| `data-exit="<preset> [dur] [delay] [easing]"` | Animate out so it finishes at the clip end (delay counts back from the end). `collapse` takes a row out of a list: it slides aside, then its height closes and what is below moves up. |
| `data-stagger="0.08"` | Apply enter/exit to each child (or each split piece) with increasing delay. |
| `data-split="words\|chars\|lines"` | Wrap pieces in `.gm-word` / `.gm-char` spans with `--i` (index) and `--n` (count) for your own CSS. |
| `data-count="0 1250"` | Count up. Also `data-count-duration` (1.6), `-delay`, `-prefix`, `-suffix`, `-decimals`, `-ease`, `-group="false"`. |
| `data-count-roll` | With `data-count`: an odometer. Each digit rolls on its own wheel, clipped to one line so no neighbour shows; higher digits turn only when the one to their right passes 9, and a wheel too fast to follow ticks instead of rolling. Use it instead of hand-building digit wheels. |
| `data-roll="0: 0000 M; 3: 0200 M; 6.5: 1000 M"` | A readout whose value changes at given times (seconds from the element's start), any text. What the old and new values share at the start and end stays still; the rest rolls, each character in its own one-line slot, right to left. Also `data-roll-duration` (0.45), `-stagger` (0.04), `-ease` (`power3.out`). Use it for depth meters, scores, "1 IN 10" → "1 IN 100", prices, dates: never hand-build digit wheels. |
| `data-type="30"` | Typewriter at 30 chars/sec, keeps inner markup. The text not typed yet stays in the layout, invisible (`.gm-rest`), so every letter appears where it stays: centred text does not drift as it grows and no word jumps to the next line. Also `data-type-delay`, `data-type-caret` (a blinking caret; `data-type-caret="0.8"` removes it 0.8 s after the typing ends). |
| `data-scramble="1.2"` | Text decodes from random glyphs, left to right, over 1.2s. Also `data-scramble-delay`, `data-scramble-chars`. |
| (no attribute) | To swap a word, a time or a label at a moment: `gm.timeline('#scene').set('#label', { textContent: 'Done' }, 2)` (seekable; `references/timeline.md`, "Text"). In JS, `gm.onFrame('#scene', (local, info, el) => …)` gets the scene's time; `gm.onFrame(fn)` alone gets the video's (`references/javascript.md`). |
| `data-camera="push 1.1"` | Slow camera move over the clip (added on top of other transforms). Moves: `push [scale]` `pull [scale]` `move-left/right/up/down [px]` `rotate [deg]` `orbit [deg]` (3D) `float [px]` (gentle drift, default 14) `handheld [px]` (default 7) `shake [px] [from-to]` (an impact: rises and dies away inside its window, e.g. `shake 14 2.1-2.5`). Combine with commas: `"push 1.08, float"`. Optional window `"push 1.2 1-3"` (seconds into the clip) and easing. Put it on the scene or on a wrapper of the content. |
| `data-parallax="0.3"` | Next to a `gm.camera` world: moves 30% as much as the world (depth). |
| `data-morph="logo"` | Shared element for `data-transition="morph"`. |
| `data-expect="in-by 2.5; hold 1.5; gone-by 9; in-frame"` | Timing promises (video seconds) that `check` verifies on every run (`expect-failed`): write the brief's times on the elements they are about. |
| `data-fit` | Shrink the text until it fits its box (give the box a width/height). `data-fit="grow"` makes one line exactly fill the box width (big kinetic lines; `data-fit-max="300"` caps the size). |
| `data-pulse="beat 0.06 0.25"` | Scale up on every beat of the `<html data-bpm>` grid (`references/media-audio.md`). |
| `data-loop="2"` `data-freeze="1.5"` `data-speed="0.5"` | On a clip: its content repeats every 2s / stops at 1.5s / plays at half speed (CSS animations, timeline, counters, video, onFrame). |

**Presets** (named by direction of travel): `fade` `fade-up` `fade-down` `fade-left` `fade-right` `rise` (up + unblur) `scale` `pop` (overshoot) `zoom` (from big) `blur` `slide-up/down/left/right` (by own size) `wipe-right/left/up/down` `iris` `draw` (SVG strokes) `none`, and for text and objects: `mask-up` `mask-down` `mask-left` `mask-right` (slides out from behind an invisible edge: the classic kinetic-type reveal, best with `data-split`) `flip-up` `drop` (falls in and bounces) `swing` `stretch` `tilt` `spin-in` `elastic` `grow` `grow-x` `grow-y` (bars, lines) `typewriter` (use with `data-split="chars"`) `write` (handwriting: the text appears left to right at pen speed; with `data-split="lines"` and `data-stagger` each line is written after the other). Each has good default timing.

**Easings:** `linear` `ease` `in/out/in-out-` + `sine` `quad` `cubic` `quart` `quint` `expo` `circ` `back` `elastic` `bounce`, springs `spring` `bouncy` `snappy` `gentle`, `steps(4)`, `cubic-bezier(…)`. GSAP names also work: `power2.out`, `back.out(1.7)`, `elastic.out(1,0.3)`, `sine.inOut`, `none`.

Enter/exit use the `translate`, `scale`, `opacity`, `filter`, `clip-path` properties, so they combine with your own `transform`, but they replace your own CSS `translate:`/`scale:` properties while they run: center with `transform: translate(-50%, -50%)`, `margin: auto` or a wrapper, not `translate: -50% 0`. Do not also animate `opacity` on the same element in your CSS; wrap it instead.

Classes the engine uses: `.scene` (full-frame layer), `.gm-word` / `.gm-char` (made by `data-split`), `.gm-caret`; everything else is yours.

## Preset CSS you can use

- Keyframes: `fade-in` `fade-out` `fade-up` `fade-down` `fade-left` `fade-right` `scale-in` `pop-in` `zoom-in` `blur-in` `slide-in-up/down/left/right` `wipe-right/left/up/down` `draw` `spin` `float` `pulse` `shimmer` `blink`. Example: `animation: pop-in .5s var(--ease-out-back) .3s both;`
- Easing variables: `--ease-out-expo` `--ease-out-back` `--ease-in-out-cubic` `--ease-spring` `--ease-bouncy` `--ease-snappy` `--ease-gentle` and the usual `--ease-in/out/in-out-{quad,cubic,quart,expo,back}`.
- `var(--px)` = 1px when the **short side** of the frame is 1080px (1920×1080, 1080×1920 and 1080×1080 all have `--px` = 1px; 4K has 2px). `calc(var(--px) * 48)` scales with the video. In JS: `gm.px`. `var(--stage-w)` / `var(--stage-h)` = frame size. Block sizes ("px at 1080p") use the same unit.

## Blocks

`npx givemotion blocks` lists ready-made blocks; `npx givemotion add lower-third captions` copies them into `./blocks/`, then `<gm-include src="blocks/captions.html" file="captions.json">`. Each file's header shows its params and usage. Blocks: title-card, lower-third, captions, code-window, bar-chart, line-chart, stat, checklist, steps, browser-window, phone, cursor, callout, compare, quote, word-pop, logo-reveal, end-card, gradient-bg, grid-bg, lottie. Custom visuals score better than stock blocks; use blocks for captions, code, cursor clicks, backgrounds (`references/data-templates.md`).

---

## Appendix: direction.md

# Direction: deciding how the video should look before you build it

Purpose: a method that works for any genre (a type piece, a product launch, a data story, a poem). The engine can draw
anything; what separates a portfolio piece from a template is a clear direction, decided first and then held to.
This page is the method, not a style: the looks come from the brief and from your research.

Contents
- 1. Research the genre, when it adds something
- 2. Write the direction at the top of the page
- 3. Style frames: the key holds as stills, before any motion
- 4. Build to the direction, review against it

## 1. Research the genre, when it adds something

First take stock of what already decides the look: a brand kit or design system, earlier videos or parts in the
project, references the user gave, a brief that already fixes palette, type and motion. When those answer the
questions below, skip research and use them; consistency with earlier work matters more than novelty.

Research when something is still open: a genre or style you cannot picture concretely, a first video for a new brand,
a brief that names a look ("Swiss editorial", "risograph", "Apple-style launch") you have not built. Then, if you can
search the web, look for a few real examples of the genre and subject (studio reels, award sites, case studies) and
read how they are described; if you cannot, recall well-known pieces. Spend minutes, not the session. Pull out, in
words, only what is still open:

- **Layout:** where the focal point sits, how much empty space, a grid or a free composition, safe margins.
- **Type:** one family or a pairing, the size steps (e.g. 200 / 96 / 40 px), weight and tracking, how many words per frame.
- **Color roles:** background, ink, one accent and what the accent is for (the brief usually fixes the hex values;
  research says how much of each).
- **Motion vocabulary:** how things enter and leave (masks, slides, scale, draw-on), the easing families
  (snappy `expo.out` for UI and type, soft `sine.inOut` for ambient, `back.out` for playful landings), how scenes hand
  over (match cut, push, morph, wipe) and the rhythm (cuts on a steady beat, or long flowing takes).
- **One signature idea:** the thing a viewer remembers (the logo built from the data, the word that becomes the route).

Keep only what serves this brief. Copy no one's artwork, logo or exact sequence: learn the principles.

## 2. Write the direction at the top of the page

One short comment block above the shot list, so every later decision has something to check against:

```html
<!-- DIRECTION
  Look: calm editorial, lots of navy space, one bright accent per frame; references: museum title sequences.
  Type: Space Grotesk 700 at 180 / 72 px, Inter 400 at 36 px; max 5 words on screen.
  Motion: mask reveals and slides, expo.out 0.5-0.7 s in, power2.in 0.3 s out; ambient drift sine.inOut 6 s.
  Hand-overs: every scene carries one element into the next (the line becomes the route, the dot becomes the logo).
  Signature: the waterline is drawn once and stays the thread through the whole piece.
  SHOT LIST
  0.0-2.0  ...
-->
```

Turn the direction into tokens in CSS (`--h1: 180px; --accent: #…; --in: cubic-bezier(.16,1,.3,1)`), so the whole
piece uses the same few sizes, colors and curves.

## 3. Style frames

Before animating, build the two or three most important holds as still frames and render them:
`npx givemotion still video.html -t 6.5 -o frames/beat3.png`. Judge each as a printed poster:

- Is there one obvious focal point? Can you read every word at phone size?
- Do sizes follow the type scale, and edges line up with something (a margin, a center, another element)?
- Is the accent used for one thing only? Is anything cramped, touching an edge, or floating without a reason?

Fix the stills first. Motion cannot rescue a weak frame, and a strong frame makes the motion easy.

## 4. Build to the direction, review against it

Animate from frame to frame with the motion vocabulary you wrote down. Then `npx givemotion review video.html`
(see SKILL.md, step 3): score the result against the brief and against your own direction, fix the five worst
problems, and review again. If a choice in the video contradicts the direction, one of them is wrong: decide which.

---

## Appendix: review.md

# Review: looking at your video, and learning from a reference

Purpose: recipes for `snapshot`, `still`, `inspect` and `check` that show you the right frames with few images, how to read a sheet, and `analyze` for reference videos and your own render.

Contents
- review: the whole video as a viewer sees it
- Sub-agents: the critic, not scene builders
- Snapshot recipes
- Inspect: where things are, frame by frame
- Check: fast re-checks
- Reading a sheet: what to look for
- Learning from a reference video (and reviewing your render)

## review: the whole video as a viewer sees it

`npx givemotion review video.html` (about 30 s) writes `review/` next to the page:
- `overview.png`: frames evenly spread over the whole video. Read it like a storyboard: every beat, in order, on time?
- `holds.png`: the middle of every calm stretch, large. These are the frames people read: judge each as a poster.
- `motion-N.png`: one second at 10 fps around each scene hand-over and the busiest moments. Easing, smears, the old
  thing still there when the new one lands, unreadable moving text.
- `beats.png` (with `brief.md` next to the page, or `--brief f.md`): every beat the brief times, a frame in its middle
  and one just before it ends, plus each "at 4.2 s" moment it names. Check each beat word by word: on time, complete,
  the stated numbers and states, nothing extra, nothing left from the last beat.
- `REVIEW.md`: the check report, what to look for in each image, and a scoring table. Score harshly, list the five
  worst problems with their times, fix them, run it again (two passes). A sub-agent given only the brief and this
  folder is a better critic than you are of your own page: it sees the frames, not the intent.

## Sub-agents: the critic, not scene builders

Build the whole video yourself, in one file, with the model you are on, even when it has several scenes. In our tests
(12-16 s videos of 3-4 scenes, `docs/experiments/2026-11-subagents.md` in the repo), handing scenes to parallel
sub-agents on a cheaper model cost 25-85% more, was not faster, and blind judges preferred the single-agent video 18
times out of 20 (main agent at effort high or medium, builders on a smaller model). The main agent's turns did not shrink (planning, briefing, assembling and fixing seams took as many as
building), and the seams showed: a shared object jumping between scenes, empty frames at a cut, sizes and colours that
don't match. Whether scenes read as one film is judgment over the whole video; `check` cannot see it.

The sub-agent that pays is the critic above: fresh eyes on the frames, not on your intent.

If the user asks for parallel scene builders anyway: write `brand.css` (colour variables, type classes) and the shot
list first; build everything that appears in more than one scene, and every transition, in `video.html` yourself; give
each sub-agent one `scenes/<name>.html` (`<gm-include … scope>`, `references/data-templates.md`) that has something
on screen for its whole length and uses only the shared variables and classes; then check every cut with
`snapshot --transitions` and fix the seams yourself.

## Snapshot recipes

- `npx givemotion snapshot video.html` writes `snapshots/sheet.png` next to the HTML file: the key moment of every scene (one per camera shot in long camera scenes, plus frame 0). **Open it and look.** `-o review2` writes to another folder so you can compare before and after.
- **After a one-scene fix, look only at that scene:** `snapshot --times 12,13.5` (seconds, or frames like `45f`; e.g. `snapshot --times 2,5.5,9`) shows exactly the moments you choose. Use `inspect` to find the scene's start. This costs one small image instead of a whole sheet.
- `snapshot --transitions`: the start, middle and end of every scene change (ghosted text, empty middle frames). It knows only the engine's own transitions (`data-transition`); a scene change you built yourself (overlapping clips, a band or wipe in `gm.onFrame`) is not in the automatic sheet either, so look at it with `snapshot --times 2.05,2.13,2.2` around its cut.
- `snapshot --from 3.2 --to 3.8 --every 1f`: a frame-by-frame strip of one move (easing, overshoot, a flicker). `--every 0.5` for one frame every half second, like the judges' sheets.
- `snapshot --from 3 --to 4 --every 0.1 --trail` also writes `trail.png`: the frames layered into one picture, earlier ones as fading ghosts under the last. One image shows a move's path, arc and spacing (bunched ghosts = slow, spread = fast), so you can judge its easing without opening a strip.
- `snapshot --grid`: thirds, the center and the safe zone (`data-safe-zone` / `--safe-zone`) drawn over the pictures, for balance and margins.
- `--max 12` (automatic moments, default 12), `--cols 2` (fewer columns = bigger pictures, to read small text), `--sheet-only` (only `sheet.png`), `--transparent` (checkerboard behind; auto-detected), `--data f.json` / `--props '{…}'`.
- `npx givemotion still video.html -t 3.2 -o f.png` renders one exact moment at full size (to read small text or check a detail).

## Inspect: where things are, frame by frame

- `npx givemotion inspect video.html` prints JSON: size, fps, duration, frames, every clip's real start/end (selector, start, end), transitions, media, camera shots with what each shows (`shows`: world area x, y, w, h and zoom), issues.
- `inspect video.html --at 4.5 --el "#logo"` prints where an element is on screen at that moment (screen box, opacity, transform, visible), and which clips are on screen with their local time (the clock that `data-enter` delays and `at` options count in), plus any `gm.log` output at that time.
- `inspect --at 2 --to 3 --el "#logo"` (`--every 1f`) prints its position, size and opacity frame by frame: check easing and speed without watching.

## Check: fast re-checks

**Write the brief's times on the elements** and let `check` hold you to them: `data-expect="in-by 4.2; hold 1.5; gone-by 9"` on a label (visible by 4.2 s, readable 1.5 s, gone by the hand-over at 9 s), `in-frame` on anything that must never be cut. Every `check` then reports a broken promise as an error (`expect-failed`), so a later edit that pushes a label into the next beat cannot slip through.

- `check --at 7.5` re-checks one moment fast after a fix; `--from 6 --to 9` part of the video; `--fast` uses fewer samples (quicker, may miss short problems); `--samples 10`; `--safe-zone shorts`.
- Problems list every time range they happen in; times also say how far into the scene the problem is. How check decides and what each code means: `references/check-codes.md`.

## Reading a sheet: what to look for

Go through this list on every sheet (these are the things blind judges named most):
1. Frame 0: is something there, and does it hook?
2. Any cell where text is cut by the frame edge, or a neighbour's label half in frame?
3. Any cell that is nearly empty, or where everything sits in one corner or the top half?
4. Secondary text (subtitles, axis labels, code, labels in wide shots): would it read on a phone?
5. Two neighbouring cells that look the same (a hold): is something still moving?
6. Transition cells: ghosted double text, or a muddy half-and-half frame?
7. The end: does it land with a payoff and stay alive, or sit still for 2 s?
8. Variety: do several scenes use the same layout?
9. Is the look consistent (palette, fonts, motion) from start to end?
Remember the motion strip at the top of `check`: long flat runs (`▁▁▁▁`) are stalls.

## Learning from a reference video (and reviewing your render)

`npx givemotion analyze reference.mp4` turns any video into a report you can read: every shot with its length and camera move, the scene changes and their type (`cut` `fade` `dip` `wipe-*` `push-*` `zoom-in/out` `iris` `clock`, best guesses; a whip reads as `push-*`), a pacing strip, the palette (background, accents), where the detail sits, and how many cuts land on the beat. It ends with a style recipe in givemotion terms, and writes `analysis/<name>/sheet.png` (the whole video at even steps) and `shots.png` (start, middle, end of every shot): **open both**.

- Options: `-o <dir>`, `--every 0.5` (seconds between pictures on sheet.png), `--no-sheets` (only the report, faster), `--no-audio` (skip the music analysis), `--json`.
- To match a reference, analyze it first, build, render, then `npx givemotion analyze out/video.mp4 --compare reference.mp4`, which lists the differences ("yours: median shot 2.4 s, reference 0.9 s").
- Transition types are guesses from the pixels; trust the shot times and the sheets more.
- On your own render, `analyze` is a good last pass: the share of the picture that changes per half second (judges' favourites changed 26-40%, slide-like videos 12-22%) and the median shot length.

## Is the motion natural?

- `npx givemotion analyze out/video.mp4 --motion` adds a smoothness report: camera dead stops between moves, stop-and-go, sudden velocity changes (full-speed starts/stops, sharp turns), jerk, the share of fast frames that have motion blur (strobing), and a 0–10 naturalness score. Works on any MP4, also a reference video.
- `--strips [n]` also writes `strip-1.png` … (default 4): the busiest 1 s moments at 10 frames per second, each frame labelled with its time. Open them to see the spacing of a move: even gaps = constant speed, gaps shrinking into the landing = a good ease-out, a jump between two frames = strobing.
- `check` already warns about the usual causes: `camera-stop`, `fast-no-blur`, `straight-move`, `same-ease` (`references/check-codes.md`).

---

## Appendix: timeline.md

# Timeline, fly, sequences and morph in depth

Purpose: the full `gm.timeline` / `gm.to` / `gm.fly` API, and the details of sequences, cuts and the `morph` transition.

Contents
- Timeline API
- Positions, props, options
- Overlaps, start values, SVG
- Fly from A to B in one scene
- Sequences: cuts, cut-align and local time
- The morph transition

## Timeline API

`gm.timeline` is the GSAP API you know, but every value is computed from the time, so it renders frame-exact and in parallel. Times are seconds **relative to the clip that contains the scope** (or each target's own clip).

```js
gm.timeline('#scene2')                                     // scope: selectors are looked up inside it
  .from('.title .gm-word', { y: 120, opacity: 0, rotate: 8, stagger: 0.06, duration: 0.8, ease: 'expo.out' })
  .to('.card', { x: 400, scale: 1.2, duration: 1, ease: 'power3.inOut' }, '+=0.3')
  .fromTo('.bar', { scaleY: 0 }, { scaleY: 1, stagger: { each: 0.08, from: 'center' } }, '<')
  .to('#blob', { morph: gm.shape.star(5, 120), duration: 1.2 }, 2)   // shape morph
  .to('#line', { draw: 1, duration: 1.5 }, 2)                       // draw an SVG stroke (0..1, or "0.2 0.8")
  .to('.price', { textContent: 249, duration: 1.5 }, 2.5)           // count a number
  .to('.dot', { x: 'random(-200, 200)', y: 'random(-120, 120)' }, 3) // seeded random per target
  .addLabel('outro', 5).to('.all', { autoAlpha: 0 }, 'outro');
gm.to('#logo', { rotate: 360, duration: 2, delay: 0.5, repeat: -1, ease: 'none' });  // one-off tween
```
Also `gm.from`, `gm.fromTo`, `gm.set` for one-off tweens.

- `gm.timeline(scope, { repeat: -1, yoyo: true, delay: 1, global: true })` (global = times from the start of the video, e.g. `tl.to(..., gm.beat(8))`).
- Plain objects work too (for canvas/three.js): `const s = { r: 0 }; gm.to(s, { r: 100, duration: 2 }); gm.onFrame(() => draw(s.r));`

## Positions, props, options

- Positions: number (seconds), `'<'` (with previous), `'>'` (after previous, default), `'+=0.3'`, `'-=0.2'`, `'<0.2'`, labels.
- Props: `x` `y` `z` `xPercent` `yPercent` `rotate` `rotateX` `rotateY` `scale` `scaleX` `scaleY` `skewX` `skewY` `transformPerspective` (written to `transform`), any CSS property (`backgroundColor`, `clipPath`, `filter`, `borderRadius`, `--css-var` …; colors blend in OKLab; values may use `var(--accent)` and `color-mix()`, read from the element when the tween starts), `autoAlpha`, `attr: {cx: 50}`, `morph`, `draw`, `text` (type a new string), `textContent` (count a number, or swap in a string: see "Text" below).
- Options: `duration` (default: sized to the distance, about 0.4–0.65 s) `ease` (default: an entrance from opacity/scale 0 springs in, any other tween is a `natural-move` that gathers speed and settles; give one only for a deliberate effect) `arc` (x+y moves bend slightly upward by default; `arc: 0` straight, `arc: 0.2` more) `delay` `stagger` (number, `{each, from: 'center'|'end'|'edges'|'random'|index, amount}` where `amount` spreads the whole stagger over that many seconds, or a function `(i, el) => seconds`) `repeat` `yoyo` `repeatDelay` `keyframes` (an array of steps `[{ y: -80, duration: 0.3, ease: 'sine.out' }, { y: 0, duration: 0.3, ease: 'sine.in' }]`, or `{ x: [0, 300, 600] }` spread evenly over `duration`) `onUpdate(progress, el)`.
- `tl.set(el, {…}, time)` sets values instantly.

## Text: swap, count, type

The element's text is one track per element (`textContent`, `innerText` and `text` all write it; the latest tween at that time wins). Every frame is worked out from the time alone, so seeking back shows the earlier text and parallel workers agree.
- **Swap** (words, times, labels): `tl.set('#label', { textContent: 'Shipped' }, 2.4)` shows exactly that string from 2.4 s; before it, the earlier text (or the page's own). A `set()` with a string always writes it as is (`'12:45'`, `'50%'`, `'v2'`). Chain several to step through words: `.set('#t', { textContent: '9:41' }, 1).set('#t', { textContent: '9:42' }, 3)`.
- **Count**: a number (`textContent: 249`) counts from the number on screen and keeps its look (`000` stays 3 digits, `1,200` keeps its commas, `$0.00` keeps the sign and 2 decimals). A string that is one number with signs around it (`'$4.50'`, `'50%'`, `'1,250'`, `'+=10'`) counts too, in that string's look.
- **A string in `to()`/`fromTo()`** that is not a number is not interpolated: the old text holds and the new one swaps in when the tween ends (`fromTo('#s', { textContent: 'Draft' }, { textContent: 'Final', duration: 1 }, 2)` shows "Draft" until 3 s). Use `set()` to swap at an exact time.
- **Type**: `text: 'Hello world'` in `to()` types the string out over the tween (`set()`: all at once). For per-letter animation use `data-split` instead.

## Overlaps, start values, SVG

- The timeline uses `transform`, added on top of the element's own CSS transform (so `translate(-50%,-50%)` centering is kept and the tween is added on top). `data-enter`/`data-exit` use `translate`/`scale`, and `data-camera` adds on top, so all of them combine on one element.
- Before a tween starts, the element shows its own CSS values: a `.to()` or `.set()` at 9 s changes nothing before 9 s.
- `from()` and `fromTo()` show their start values from the beginning of the clip until the tween starts (useful to keep things hidden until they enter: `from({ opacity: 0 }, 12)` stays hidden until 12 s); pass `immediateRender: false` to stop that. Exception: an element your CSS hides (`opacity: 0`, `visibility: hidden`, SVG `opacity="0"`) stays hidden until a `fromTo` whose start values would show it begins, so a pulse ring `fromTo('#ring', { opacity: 0.9, scale: 0.8 }, { opacity: 0, scale: 2 }, 16.5)` with `#ring { opacity: 0 }` appears only at 16.5 s (pass `immediateRender: true` to show the start values early anyway; `data-motion="classic"` keeps the old rule). `hideBefore: true` on any tween keeps the element hidden (`visibility`) until that tween starts, without touching its other styles.
- A property only in the start values of a `fromTo` is set when the tween starts and kept (`fromTo(el, { autoAlpha: 1, x: -100 }, { x: 0 }, 17)` shows the element at full opacity from 17 s while it moves).
- Pulse or hit ring that is invisible before and after: CSS `opacity: 0` on the ring, then `tl.fromTo('#ring', { opacity: 0.9, scale: 0.6 }, { opacity: 0, scale: 2.4, duration: 0.8, ease: 'out-cubic' }, t)`.
- `check` warns (`timeline-after-clip`) when a tween starts after the clip it is timed in has ended: a timeline without a scope times each target in its own clip, so `15.05` on an element with `data-start="15"` would be 30.05 s of the video. Use `0.05`, or `gm.timeline(scope, { global: true })` for video times.
- When tweens overlap on the same property, the one that started last (in video time) wins, also across different timelines. Different properties on one element (an `x` tween and a `y` tween at the same time) combine.
- SVG shapes scale and rotate around their own center unless you set `transform-origin`. A timeline transform replaces the SVG `transform="…"` attribute, so put the position on a parent `<g transform="translate(…)">` and animate the child (a gauge needle: `<g transform="translate(400 300)"><path id="needle" style="transform-origin: 0 0" …/></g>`).
- `draw` uses the stroke dashes itself, so it replaces your own `stroke-dasharray`; for a dotted line that draws on, draw a solid copy as a mask or reveal the dotted line with a `clip-path`.
- Stagger split text in plain CSS instead: `.title .gm-word { animation: fade-up .5s var(--ease-out-expo) calc(var(--i) * 60ms) both; }`

## Fly from A to B in one scene

No pixel math: `gm.fly('#event', { from: '#slot2', at: 7.5, duration: 0.8, ease: 'power3.inOut' })` (or `tl.fly('#event', { from: '#slot2', duration: 0.8 }, 7.5)` with timeline positions). Place `#event` where it ends up (in the calendar grid, by layout); it appears on top of `#slot2`'s box at `at` (seconds in its clip) and flies and resizes into its own place.

- Both boxes are measured once at load where they rest, without their animations (a panel that slides in later counts at its final place), so keep both in the same layer (the same camera world) and do not move them with other tweens during the flight.
- Options: `size` (`true`: start at the source's size, scaled evenly to fit inside it when the proportions differ; `'stretch'`: exactly the source's box; `false`: only move), `hideBefore` (default `true`: hidden until it takes off; `false`: it waits on the source), any tween option.
- It is a plain `fromTo` of `x`, `y`, `scaleX`, `scaleY`, so `data-anchor` labels and camera `follow` see it. Give it a higher `z-index` than what it flies over; fade the source yourself if it should go (`tl.to('#slot2', { opacity: 0.4 }, 7.5)`).

## Sequences: cuts, cut-align and local time

- `data-sequence` on a container plays its children one after another. Every child needs `data-duration`, or give the container `data-cuts="0 2.13 4.27 6.41"` (when each child starts, e.g. the music's bar starts from `givemotion audio`; or on the `<html data-bpm>` grid: `data-cuts="beats: 0 4 8 14"` / `"bars: 0 1 2 4"`) and the durations are worked out for you; the last child runs to the end of the video (or give it `data-duration`).
- Options: `data-gap="0.2"` (negative = overlap), `data-transition="<name> <seconds> [easing]"` which overlaps neighbours and animates the change. A child can set its own `data-transition` (how it comes in). Each transition overlaps two scenes, so it takes its length off the total: 3 scenes of 4s with `fade 0.5` last 11s. `npx givemotion inspect video.html` prints the real start/end of every clip.
- With transitions, `data-cut-align="middle"` puts the middle of each transition on the cut time (so the change lands on the beat). **Then each child's own time 0 is half a transition before its cut** (a `0.6` transition: the scene starts 0.3 s before the cut), so local times (`data-enter` delays, timeline positions, camera shots, block `times`) count from there (the cursor block also takes `times="video: …"` or `"beats: …"`).
- To place something on the cut, add half the transition, or use video times: `gm.timing('#s3').start` (any clip's start, end, duration in video time), `gm.beat(n)` in a `{ global: true }` timeline. `inspect` prints each scene's start.

## The morph transition

`data-transition="morph"`: elements with the same `data-morph="name"` in both scenes fly and resize from the old place to the new one while the rest crossfades (keynote "magic move"). Use it to carry a logo, card, photo or shape from one scene into the next.

- A pair with the same content (same text, same picture) reads as one object: the old one stays solid and the new one fades in on it.
- A pair with different content (`</>` into a play-button SVG, `48,000` into `48,000 users`) hands over in flight: the old one is gone a bit before the middle and the new one arrives in the second half, so they never sit half and half on top of each other.
- Pairs with other proportions (two texts) fly center to center and scale evenly. An inline `<span>`/`<b>` in a sentence works (it becomes an inline-block).
- Put `data-morph` on an element the camera or a path travel is not moving at the same time (wrap it).
- `check` reports `morph-no-pairs` when no names match in both scenes. Inside one scene, use `gm.fly` instead.
