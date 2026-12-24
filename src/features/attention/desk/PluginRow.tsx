import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { WordButton } from '@/components/ui/WordButton';
import { PluginOk } from '@/features/approvals/ApprovalControls';
import { pluginStands, usePluginReview, usePluginReviewKey } from '@/features/approvals/usePluginReview';
import { KeyHint } from '../KeyHint';
import type { NativeApproval } from '../nativeApproval';
import { useHints, useItemCommands } from '../triage';
import { useDeskEnv } from './deskEnv';
import { idOf } from './ids';
import { RowFrame, RowKey } from './RowFrame';
import { ShowChat } from './ShowChat';

interface PluginRowProps {
  row: NativeApproval;
  reload: () => void;
}

/** What a plugin or OpenClaw itself asks for. Changing anything it says makes a review of it worthless. */
export function PluginRow({ row, reload }: PluginRowProps) {
  return <Row key={usePluginReviewKey(row)} row={row} reload={reload} />;
}

function Row({ row, reload }: PluginRowProps) {
  const { person, showChat } = useDeskEnv();
  const control = usePluginReview(row, reload);
  const [open, setOpen] = useState(false);
  // One press shows all it says and asks for the evidence
  const review = () => {
    setOpen(true);
    if (control.canReview && !control.review) control.look();
  };
  const navKey = `plugin:${row.id}`;
  const hints = useHints(navKey);
  useItemCommands(navKey, (command) => {
    if (command === 'toggle') setOpen(!open);
    else if (command === 'primary' && !open) review();
    else if (command === 'chat' && row.sessionKey) showChat(row.sessionKey);
    else return false;
    return true;
  });
  if (!control.visible) return null;
  const agent = person(row.agentId);
  const from = row.source === 'plugin' ? row.pluginId ?? 'A plugin' : 'OpenClaw';
  return (
    <RowFrame
      data-testid="attention-plugin"
      data-kind="plugin"
      data-nav-key={navKey}
      data-nav-current={hints || undefined}
      data-stands={`${pluginStands(row, control)} ${open ? 'open' : 'row'}`}
      mark={<RowKey person={agent} name={from} state="operator" />}
      open={open}
      onToggle={() => setOpen(!open)}
      title={row.title}
      line={[`${from} asks`, row.description].filter(Boolean).join(': ')}
      detailId={idOf('plugin', row.id)}
      controls={(
        <>
          {open && <WordButton onClick={() => setOpen(false)}>Close</WordButton>}
          <span className="desk-row-main">{!open && <Button size="row" onClick={review}>{control.canReview ? 'Review' : 'Open'}<KeyHint show={hints} k="a" /></Button>}</span>
        </>
      )}
      detail={(
        <>
          <PluginOk plugin={row} control={control} main={false} />
          {row.sessionKey && <div className="desk-buttons"><ShowChat sessionKey={row.sessionKey} size="row" /></div>}
        </>
      )}
    />
  );
}
