import { AdvancedOnly } from '@/view/AdvancedOnly';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { store, useStore } from '@/store/store';

/** The pressed segment takes the Advanced view control's ON look (accent border and text on the
 * accent-soft wash, 4.5:1 in both themes): the shared toggle's muted wash is near-invisible here. */
const SEGMENT_CLASS =
  'tap-target-comfortable tap-target-comfortable--sm aria-pressed:border-accent aria-pressed:bg-accent-soft aria-pressed:text-accent aria-pressed:hover:bg-accent-soft';

/** Orders the findings below by what their fixes recover. Advanced-only, like the stage sort: Basic
 * keeps the verdict's order. Clicking the active segment returns to it. */
export function IntentControl() {
  const intent = useStore((s) => s.intent);
  return (
    <AdvancedOnly>
      <ToggleGroup
        aria-label="Rank findings by"
        spacing={0}
        value={intent ? [intent] : []}
        onValueChange={(next) => store.getState().setIntent(next[0] === 'performance' || next[0] === 'cost' ? next[0] : null)}
      >
        <ToggleGroupItem value="performance" variant="outline" size="sm" className={SEGMENT_CLASS}>
          Run time
        </ToggleGroupItem>
        <ToggleGroupItem value="cost" variant="outline" size="sm" className={SEGMENT_CLASS}>
          Core time
        </ToggleGroupItem>
      </ToggleGroup>
    </AdvancedOnly>
  );
}
