import { FoldHorizontal } from "@/components/app-icons";
import { Button } from "@/components/ui/button";
import { READING_WIDTH_FULL, READING_WIDTH_PROSE, type ReadingWidth } from "@/lib/reading-width";

/** What the toggle offers at each reading width: its tooltip, and the width a press changes to. */
const TOGGLE_BY_READING_WIDTH = {
  [READING_WIDTH_FULL]: { hint: "Show the document at prose width", next: READING_WIDTH_PROSE },
  [READING_WIDTH_PROSE]: { hint: "Show the document full width", next: READING_WIDTH_FULL },
} satisfies Record<ReadingWidth, { hint: string; next: ReadingWidth }>;

/** A header button that, pressed, shows the document in the prose column instead of full width. */
export function ReadingWidthToggle({
  value,
  onValueChange,
}: {
  /** The current reading width. */
  value: ReadingWidth;
  /** Called with the other width when pressed. */
  onValueChange: (width: ReadingWidth) => void;
}) {
  const { hint, next } = TOGGLE_BY_READING_WIDTH[value];
  return (
    <Button
      variant="outline"
      size="icon-sm"
      aria-label="Prose width"
      aria-pressed={value === READING_WIDTH_PROSE}
      hint={hint}
      className="aria-pressed:border-active aria-pressed:bg-active/40 aria-pressed:hover:bg-active/60 aria-pressed:focus-visible:bg-active/60"
      onClick={() => onValueChange(next)}
      iconSlot={<FoldHorizontal />}
    />
  );
}
