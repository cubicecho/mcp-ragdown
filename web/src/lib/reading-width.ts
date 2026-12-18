import { useCallback, useState } from "react";
import type { PageLayoutProps } from "@/components/page-layout";

/** A document shown across the page's full width. */
export const READING_WIDTH_FULL = "full" as const;
/** A document shown in the narrow prose column. */
export const READING_WIDTH_PROSE = "prose" as const;
/** How wide a document is shown, in the viewer and the editor alike. */
export type ReadingWidth = typeof READING_WIDTH_FULL | typeof READING_WIDTH_PROSE;

/** Where this browser keeps the reader's choice. */
const KEY = "ragdown.width";

/**
 * The reading width last chosen in this browser.
 *
 * @returns The stored width, or full width when none (or something unknown) is stored, or storage is denied.
 */
export function getReadingWidth(): ReadingWidth {
  try {
    return localStorage.getItem(KEY) === READING_WIDTH_PROSE
      ? READING_WIDTH_PROSE
      : READING_WIDTH_FULL;
  } catch {
    return READING_WIDTH_FULL;
  }
}

/**
 * Remember a reading width in this browser.
 *
 * @param width - The width to open documents at from now on.
 */
export function setReadingWidth(width: ReadingWidth) {
  try {
    localStorage.setItem(KEY, width);
  } catch {
    // Storage denied: the choice lasts until the page is left.
  }
}

/**
 * The reading width, remembered in this browser.
 *
 * @returns The width, and a setter that also stores it.
 *
 * @remarks
 * The viewer holds it and hands it to the editor, which it stays mounted beneath.
 */
export function useReadingWidth(): [ReadingWidth, (width: ReadingWidth) => void] {
  const [width, setWidth] = useState(getReadingWidth);
  const change = useCallback((next: ReadingWidth) => {
    setWidth(next);
    setReadingWidth(next);
  }, []);
  return [width, change];
}

/**
 * The `PageLayout` column a reading width puts a document in.
 *
 * @param width - The reading width.
 * @returns `page`, the app's widest column with its gutter, or `prose`.
 */
export function pageWidthOf(width: ReadingWidth): NonNullable<PageLayoutProps["width"]> {
  return width === READING_WIDTH_PROSE ? "prose" : "page";
}

/**
 * Lifts the 65ch cap cubeui's `Markdown` puts on each paragraph, list and quote, from outside, so
 * text runs the column's width. It relies on those elements carrying `max-w-prose` as a class: if
 * a registry update moves the cap, full width quietly narrows again.
 */
const UNCAPPED_TEXT =
  "[&_blockquote]:max-w-none [&_ol]:max-w-none [&_p]:max-w-none [&_ul]:max-w-none";

/**
 * The class a document's rendering takes at a reading width.
 *
 * @param width - The reading width.
 * @returns {@link UNCAPPED_TEXT} at full width; nothing at prose width, which keeps the caps.
 */
export function textClassOf(width: ReadingWidth): string | undefined {
  return width === READING_WIDTH_FULL ? UNCAPPED_TEXT : undefined;
}
