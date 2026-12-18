import { FoldHorizontal } from "@/components/app-icons";
import { Button } from "@/components/ui/button";
import { READING_WIDTH_FULL, READING_WIDTH_PROSE, type ReadingWidth } from "@/lib/reading-width";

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
  const isProse = value === READING_WIDTH_PROSE;
  return (
    <Button
      variant="outline"
      size="icon-sm"
      aria-label="Prose width"
      aria-pressed={isProse}
      hint={isProse ? "Show the document full width" : "Show the document at prose width"}
      className="aria-pressed:border-active aria-pressed:text-active"
      onClick={() => onValueChange(isProse ? READING_WIDTH_FULL : READING_WIDTH_PROSE)}
      iconSlot={<FoldHorizontal />}
    />
  );
}
