import { FoldHorizontal } from "@/components/app-icons";
import { Button } from "@/components/ui/button";
import { ReadingWidth } from "@/lib/reading-width";

/**
 * One pressed-or-not button in a document's header actions: pressed, the document sits in the
 * narrow prose column; not, it runs the page's full width.
 *
 * @param props.value - The current reading width.
 * @param props.onValueChange - Called with the other width when pressed.
 * @returns The button.
 */
export function ReadingWidthToggle({
  value,
  onValueChange,
}: {
  value: ReadingWidth;
  onValueChange: (width: ReadingWidth) => void;
}) {
  const isProse = value === ReadingWidth.Prose;
  return (
    <Button
      variant="outline"
      size="icon-sm"
      aria-label="Prose width"
      aria-pressed={isProse}
      hint={isProse ? "Show the document full width" : "Show the document at prose width"}
      className="aria-pressed:border-active aria-pressed:text-active"
      onClick={() => onValueChange(isProse ? ReadingWidth.Full : ReadingWidth.Prose)}
      iconSlot={<FoldHorizontal />}
    />
  );
}
