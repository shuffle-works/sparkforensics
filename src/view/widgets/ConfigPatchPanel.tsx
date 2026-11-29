import { useState } from 'react';
import { CheckIcon, CopyIcon } from 'lucide-react';

import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from '@/components/ui/accordion';
import { Button } from '@/components/ui/button';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { copyText } from '@/lib/clipboard';
import { useWidgetState } from '@/view/useWidgetState';
import {
  CONFIG_PATCH_PLATFORMS, CONFIG_PATCH_PLATFORM_LABELS, directionVerb, patchChoiceSubject, renderConfigPatch,
  type ConfigPatch, type ConfigPatchPlatform, type PatchOption, type SkippedProperty,
} from '@sparkforensics/core/view-model';

const NO_OPEN_ITEMS: string[] = [];

function OptionText({ option, skipped }: { option: PatchOption; skipped: readonly SkippedProperty[] }) {
  const parts = [
    ...option.properties.map(({ key, value, direction }) => {
      const notes = [value === null ? 'no value computed' : null, skipped.find((s) => s.key === key)?.reason].filter(Boolean);
      return (
        <>
          {value === null ? `${directionVerb(direction)} ` : null}
          <code className="font-mono">{value === null ? key : `${key}=${value}`}</code>
          {notes.length > 0 ? ` (${notes.join('; ')})` : null}
        </>
      );
    }),
    ...option.codeChanges.map((hint) => <>change the job: {hint}</>),
  ];
  return <>{parts.map((part, i) => <span key={i}>{i > 0 ? ', ' : ''}{part}</span>)}</>;
}

/** The Spark properties the findings' remediations set, as text to paste into a spark-submit
 * command, an AWS Glue job or an EMR Serverless run. Folded away like "Clean checks"; it applies nothing. */
export function ConfigPatchPanel({ patch }: { patch: ConfigPatch }) {
  const [openItems, setOpenItems] = useWidgetState<string[]>('config-patch:open', NO_OPEN_ITEMS);
  const [platform, setPlatform] = useState<ConfigPatchPlatform>('spark-submit');
  const [copied, setCopied] = useState(false);
  if (patch.properties.length === 0 && patch.alternatives.length === 0) return null;
  const { text, skipped, skippedInAlternatives } = renderConfigPatch(patch, platform);
  // A property the platform skips is listed with its reason, not as a missing value.
  const unvalued = patch.withoutValue.filter(({ key }) => !skipped.some((s) => s.key === key));
  return (
    <Accordion value={openItems} onValueChange={setOpenItems}>
      <AccordionItem value="config-patch" data-testid="config-patch">
        <AccordionTrigger>
          Config patch{' '}
          <span className="ml-1.5 font-mono text-xs font-normal text-muted-foreground tabular-nums">({patch.properties.length})</span>
        </AccordionTrigger>
        <AccordionContent className="space-y-2">
          <p className="text-xs text-muted-foreground">Review before you apply. Nothing here is applied for you.</p>
          <div className="flex flex-wrap items-center gap-2">
            <ToggleGroup
              aria-label="Platform"
              spacing={0}
              value={[platform]}
              onValueChange={(next) => {
                const value = next[0] as ConfigPatchPlatform | undefined;
                // The active segment cannot be deselected: one platform always stays selected.
                if (value) {
                  setPlatform(value);
                  setCopied(false);
                }
              }}
            >
              {CONFIG_PATCH_PLATFORMS.map((name) => (
                <ToggleGroupItem key={name} value={name} variant="outline" size="sm" className="tap-target-comfortable tap-target-comfortable--sm">
                  {CONFIG_PATCH_PLATFORM_LABELS[name]}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
            <Button
              variant="outline"
              size="sm"
              disabled={text === ''}
              data-testid="copy-config-patch"
              onClick={() => {
                copyText(text)
                  .then(() => {
                    setCopied(true);
                    setTimeout(() => setCopied(false), 1500);
                  })
                  .catch(() => {});
              }}
            >
              {copied ? <CheckIcon aria-hidden="true" /> : <CopyIcon aria-hidden="true" />}
              Copy patch
            </Button>
            <span role="status" className="sr-only">{copied ? 'Copied' : ''}</span>
          </div>
          {patch.properties.length === 0 ? null : text === '' ? (
            <p className="text-xs text-muted-foreground">No property here can be applied on {CONFIG_PATCH_PLATFORM_LABELS[platform]}.</p>
          ) : (
            <pre className="overflow-x-auto rounded-md border border-border bg-muted/40 p-3 font-mono text-xs" data-testid="config-patch-text">{text}</pre>
          )}
          <ul className="space-y-1 text-xs text-muted-foreground">
            {skipped.map(({ key, reason }) => (
              <li key={key}><code className="font-mono">{key}</code> is left out: {reason}.</li>
            ))}
            {unvalued.length > 0 && (
              <li>
                No value is computed:{' '}
                {unvalued.map(({ key, direction }, i) => (
                  <span key={`${direction} ${key}`}>{i > 0 ? ', ' : ''}{directionVerb(direction)} <code className="font-mono">{key}</code></span>
                ))}.
              </li>
            )}
            {patch.conflicts.map(({ key, kept, dropped }) => (
              <li key={key}><code className="font-mono">{key}</code> is {kept}; other findings ask for {dropped.join(', ')}.</li>
            ))}
            {patch.alternatives.map((choice, i) => (
              <li key={i}>
                <code className="font-mono">{patchChoiceSubject(choice)}</code> offers alternatives, left out of the patch. Apply one:
                <ol className="ml-4 list-decimal">
                  {choice.options.map((option, j) => <li key={j}><OptionText option={option} skipped={skippedInAlternatives} /></li>)}
                </ol>
              </li>
            ))}
          </ul>
        </AccordionContent>
      </AccordionItem>
    </Accordion>
  );
}
