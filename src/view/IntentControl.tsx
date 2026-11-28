import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { store, useStore } from '@/store/store';

const OPTIONS = [
  { value: 'verdict', label: 'Verdict order', intent: null },
  { value: 'performance', label: 'Run time', intent: 'performance' },
  { value: 'cost', label: 'Core time', intent: 'cost' },
] as const;

/** Orders the findings below by what their fixes recover: the run time, or the core time that costs.
 * A fix that moves the other metric the wrong way is marked on its row. */
export function IntentControl() {
  const intent = useStore((s) => s.intent);
  return (
    <div className="flex flex-wrap items-center gap-2">
      <span id="intent-control-label" className="text-xs text-muted-foreground">Order findings by</span>
      <ToggleGroup
        aria-labelledby="intent-control-label"
        spacing={0}
        value={[intent ?? 'verdict']}
        onValueChange={(next) => {
          const chosen = OPTIONS.find((option) => option.value === next[0]);
          // Clicking the active segment deselects it; one segment always stays selected.
          if (chosen) store.getState().setIntent(chosen.intent);
        }}
      >
        {OPTIONS.map(({ value, label }) => (
          <ToggleGroupItem key={value} value={value} variant="outline" size="sm" className="tap-target-comfortable tap-target-comfortable--sm">
            {label}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
    </div>
  );
}
