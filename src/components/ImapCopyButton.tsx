import { formatImapExportLine, hasImapCredentials } from '../lib/format';
import type { AliasItem } from '../lib/types';
import { InlineCopyButton } from './InlineCopyButton';

export function ImapCopyButton({ item }: { item: AliasItem }) {
  if (!hasImapCredentials(item)) return null;
  return (
    <InlineCopyButton
      variant="outline"
      className="mail-imap-action gap-1 px-2 text-[11.5px]"
      resolveValue={async () => formatImapExportLine(item)}
      label="复制 IMAP 凭证"
      text="IMAP"
    />
  );
}
