import { AdvancedOnly } from '@/view/AdvancedOnly';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { store, useStore } from '@/store/store';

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
        <ToggleGroupItem value="performance" variant="outline" size="sm" className="tap-target-comfortable tap-target-comfortable--sm">
          Run time
        </ToggleGroupItem>
        <ToggleGroupItem value="cost" variant="outline" size="sm" className="tap-target-comfortable tap-target-comfortable--sm">
          Core time
        </ToggleGroupItem>
      </ToggleGroup>
    </AdvancedOnly>
  );
}
