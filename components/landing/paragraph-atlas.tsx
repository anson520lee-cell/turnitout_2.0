"use client";

import { useEffect, useId, useRef, useState, type PointerEvent } from "react";
import { ArrowUpRight } from "lucide-react";
import { buttonClasses } from "@/components/ui/button";
import { NavigationLink as Link } from "@/components/ui/navigation-link";
import type { Level } from "@/lib/auto-report/stitch";
import { createAtlasMesh, drawParagraphAtlas, type AtlasPose } from "./paragraph-atlas-drawing";
import styles from "./paragraph-atlas.module.css";

type Paragraph = { number: number; level: Level; sentenceLevels: Level[]; quote: string };
const clamp = (n: number) => Math.max(0, Math.min(1, n));

export function ParagraphAtlas({ paragraphs }: { paragraphs: Paragraph[] }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const control = useRef<((x: number, y: number, focus: number) => void) | null>(null);
  const touchStart = useRef<{ x: number; y: number; axis: "x" | "y" | null } | null>(null);
  const activeIndex = useRef(0);
  const [selected, setSelected] = useState(0);
  const details = paragraphs[selected];
  const group = useId();

  useEffect(() => {
    const sheet = canvas.current;
    const ctx = sheet?.getContext("2d");
    if (!sheet || !ctx) return;
    const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    const mesh = createAtlasMesh(paragraphs.map(p => p.sentenceLevels));
    let size = { width: 0, height: 0, dpr: 1 };
    let current: AtlasPose = { x: 0, y: 0, focus: 0 };
    let target = { ...current };
    let frame = 0;
    let inView = true;
    let lastTime = 0;

    function paint(time: number) {
      frame = 0;
      if (!ctx || !inView || !size.width) return;
      const ease = motion.matches ? 1 : 1 - Math.exp(-Math.min(time - lastTime, 40) / 75);
      lastTime = time;
      const next = {
        x: current.x + (target.x - current.x) * ease,
        y: current.y + (target.y - current.y) * ease,
        focus: current.focus + (target.focus - current.focus) * ease,
      };
      const moving = Math.max(Math.abs(target.x - next.x), Math.abs(target.y - next.y), Math.abs(target.focus - next.focus)) > .001;
      current = moving ? next : { ...target };
      ctx.setTransform(size.dpr, 0, 0, size.dpr, 0, 0);
      drawParagraphAtlas(ctx, size.width, size.height, mesh, current);
      if (moving) frame = requestAnimationFrame(paint);
    }
    function schedule() {
      if (!frame && inView) { lastTime = performance.now() - 16; frame = requestAnimationFrame(paint); }
    }
    function resize() {
      if (!sheet) return;
      const { width, height } = sheet.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      size = { width, height, dpr };
      sheet.width = Math.max(1, Math.round(width * dpr));
      sheet.height = Math.max(1, Math.round(height * dpr));
      schedule();
    }
    control.current = (x, y, focus) => {
      target = { x: motion.matches ? 0 : x, y: motion.matches ? 0 : y, focus };
      schedule();
    };
    const mediaChange = () => { if (motion.matches) target = { ...target, x: 0, y: 0 }; schedule(); };
    const sizeObserver = new ResizeObserver(resize);
    const visibility = new IntersectionObserver(([entry]) => {
      inView = entry.isIntersecting;
      if (inView) schedule();
      else { cancelAnimationFrame(frame); frame = 0; }
    });
    sizeObserver.observe(sheet);
    visibility.observe(sheet);
    motion.addEventListener("change", mediaChange);
    resize();
    return () => {
      control.current = null;
      cancelAnimationFrame(frame);
      sizeObserver.disconnect();
      visibility.disconnect();
      motion.removeEventListener("change", mediaChange);
    };
  }, [paragraphs]);

  function activate(index: number, x = 0, y = 0) {
    activeIndex.current = index;
    setSelected(index);
    control.current?.(x, y, index);
  }
  function point(event: PointerEvent<HTMLDivElement>) {
    const box = event.currentTarget.getBoundingClientRect();
    const u = clamp((event.clientX - box.left) / box.width);
    const v = clamp((event.clientY - box.top) / box.height);
    const index = Math.min(paragraphs.length - 1, Math.floor(clamp((u - .075) / .85) * paragraphs.length));
    activate(index, 2 * u - 1, 2 * v - 1);
  }
  function release() {
    touchStart.current = null;
    control.current?.(0, 0, activeIndex.current);
  }

  return <figure className={styles.atlas} aria-label="Explore the sample paragraph map">
    <figcaption className={styles.cap}>
      <span><i />Paragraph map</span><small>Sample report</small>
    </figcaption>
    <div className={styles.field} data-atlas-field=""
      onPointerDown={e => {
        if (!e.isPrimary || e.button !== 0) return;
        if (e.pointerType === "touch") touchStart.current = { x: e.clientX, y: e.clientY, axis: null };
        else point(e);
      }}
      onPointerMove={e => {
        if (!e.isPrimary) return;
        const touch = touchStart.current;
        if (e.pointerType === "touch") {
          if (!touch) return;
          if (!touch.axis) {
            const dx = Math.abs(e.clientX - touch.x), dy = Math.abs(e.clientY - touch.y);
            if (Math.max(dx, dy) < 8) return;
            touch.axis = dy >= dx ? "y" : "x";
          }
          if (touch.axis === "y") return;
        }
        point(e);
      }}
      onPointerUp={e => { if (e.isPrimary && (e.pointerType !== "touch" || (touchStart.current && touchStart.current.axis !== "y"))) point(e); release(); }}
      onPointerCancel={release} onPointerLeave={release}>
      <canvas ref={canvas} aria-hidden="true" />
    </div>
    <fieldset className={styles.track}>
      <legend className="sr-only">Select a sample paragraph</legend>
      {paragraphs.map((p, i) => <label key={p.number} data-active={selected === i || undefined}>
        <input type="radio" name={group} checked={selected === i} onChange={() => activate(i)} aria-label={`Paragraph ${p.number}`} />
        <span>P{String(p.number).padStart(2, "0")}</span>
      </label>)}
    </fieldset>
    <div className={styles.excerpt}>
      <div className={styles.excerptStack} aria-live="polite" aria-atomic="true">
        {paragraphs.map((p, i) => <div key={p.number} className={styles.excerptContent} aria-hidden={selected !== i}>
          <p className={styles.readout}>Paragraph {p.number}<span>·</span>{p.level} risk</p>
          <p className={styles.quote}>“{p.quote}”</p>
        </div>)}
      </div>
      <Link href={`/sample-report#para-${details.number}`} className={buttonClasses("secondary", "md", "size-11 shrink-0 p-0")} aria-label={`Open paragraph ${details.number} in the sample report`}><ArrowUpRight size={18} aria-hidden /></Link>
    </div>
  </figure>;
}
