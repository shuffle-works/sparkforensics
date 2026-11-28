import { useState } from 'react';
import { CheckIcon, CopyIcon } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { copyText } from '@/lib/clipboard';
import {
  CONFIG_PATCH_PLATFORMS, CONFIG_PATCH_PLATFORM_LABELS, renderConfigPatch,
  type ConfigPatch, type ConfigPatchPlatform,
} from '@sparkforensics/core/view-model';

/** The Spark properties the findings' remediations set, as text to paste into a spark-submit
 * command, an AWS Glue job or an EMR Serverless run. It applies nothing. */
export function ConfigPatchPanel({ patch }: { patch: ConfigPatch }) {
  const [platform, setPlatform] = useState<ConfigPatchPlatform>('spark-submit');
  const [copied, setCopied] = useState(false);
  if (patch.properties.length === 0) return null;
  const { text, skipped } = renderConfigPatch(patch, platform);
  return (
    <section aria-labelledby="config-patch-heading" data-testid="config-patch" className="space-y-2">
      <h2 id="config-patch-heading" className="font-heading text-base font-semibold">Config patch</h2>
      <p className="text-sm text-muted-foreground">
        The Spark properties the fixes below set, in finding order. Review them before you apply them.
      </p>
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
      {text === '' ? (
        <p className="text-sm text-muted-foreground">No property here can be applied on {CONFIG_PATCH_PLATFORM_LABELS[platform]}.</p>
      ) : (
        <pre className="overflow-x-auto rounded-md border border-border bg-muted/40 p-3 font-mono text-xs" data-testid="config-patch-text">{text}</pre>
      )}
      <ul className="space-y-1 text-xs text-muted-foreground">
        {skipped.map(({ key, reason }) => (
          <li key={key}><code className="font-mono">{key}</code> is left out: {reason}.</li>
        ))}
        {patch.withoutValue.length > 0 && (
          <li>
            No value is computed for{' '}
            {patch.withoutValue.map((key, i) => (
              <span key={key}>{i > 0 ? ', ' : ''}<code className="font-mono">{key}</code></span>
            ))}.
          </li>
        )}
        {patch.conflicts.map(({ key, kept, dropped }) => (
          <li key={key}><code className="font-mono">{key}</code> is {kept}; other findings ask for {dropped.join(', ')}.</li>
        ))}
      </ul>
    </section>
  );
}
