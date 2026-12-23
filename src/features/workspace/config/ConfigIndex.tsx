import { Button } from '@/components/ui/button';
import { WordButton } from '@/components/ui/WordButton';
import type { KnownAgent } from '@/features/sessions/useAgents';
import { capitalized, countOf, joinWords, namesAndMore, numberWord } from '@/lib/text/lists';
import { AgentKeys } from '../panel/AgentKeys';
import { PanelBar, PanelLead, PanelPart, PanelScroll } from '../panel/PanelParts';
import { useChanges, usePanelLoad, type PanelPage } from '../panel/panelContext';
import { loadReason } from '../panel/loadReason';
import type { PanelLoad } from '../panel/panelLoad';
import { useTextDraft } from '../editor';
import type { useSkills } from '../hooks/useSkills';
import { CONFIG_GROUPS, configDraftKind, configPageId, type ConfigFile } from '../tabs/configFiles';
import { reasonInAList } from './skillWords';

interface FileRowProps {
  file: ConfigFile;
  agentId: string;
  agentName: string;
  here: boolean;
  missing: boolean;
  creating: boolean;
  onOpen: PanelPage['open'];
  onCreate: (file: ConfigFile) => void;
}

function FileRow({ file, agentId, agentName, here, missing, creating, onOpen, onCreate }: FileRowProps) {
  const changing = useChanges();
  const unsaved = useTextDraft(configDraftKind(file.key), agentId) !== null;
  const id = configPageId({ kind: 'file', key: file.key, agentId });
  return (
    <li className="config-row" data-row={id} data-here={here ? '' : undefined} data-missing={missing ? '' : undefined}>
      <button type="button" className="config-open focus-inside" aria-current={here ? 'page' : undefined} onClick={(event) => onOpen(id, event)}>
        <span className="config-name">{file.name}</span>{' '}
        <span className="type-small leading-[1.3rem]">{file.about(agentName)}</span>
      </button>
      {unsaved && <span className="type-small config-unsaved text-live-text">Unsaved changes</span>}
      {missing && (
        <Button size="row" {...changing} busy={creating} aria-label={`Create ${file.name}`} onClick={() => onCreate(file)}>Create</Button>
      )}
    </li>
  );
}

function SkillsPart({ skills, here, pageId, onOpen }: { skills: ReturnType<typeof useSkills>; here: boolean; pageId: string; onOpen: PanelPage['open'] }) {
  const waits = usePanelLoad({
    words: { loading: 'Reading the skills', failed: '', absent: '', them: 'them' }, offered: !skills.unavailable, known: skills.known, error: skills.error,
  });
  const ready = skills.skills.filter((skill) => skill.eligible);
  const notReady = skills.skills.filter((skill) => !skill.eligible);
  const rows = [
    { name: `${capitalized(numberWord(ready.length))} ready`, about: namesAndMore(ready.map((skill) => skill.name), 4), show: ready.length > 0 },
    { name: `${capitalized(numberWord(notReady.length))} not ready`, about: namesAndMore(notReady.map(reasonInAList), 2), show: notReady.length > 0 },
  ].filter((row) => row.show);
  let said: React.ReactNode = null;
  if (skills.unavailable) said = 'The gateway you are connected to does not offer them.';
  else if (skills.known) said = rows.length === 0 ? 'None yet.' : null;
  else if (skills.error) {
    said = <>They did not load. {loadReason(skills.error)} <WordButton onClick={() => void skills.refresh()}>Retry</WordButton></>;
  } else if (waits.state === 'loading') said = 'Reading the list. This can take a few seconds.';
  else if (waits.state === 'cut') said = 'The list was not read yet.';
  return (
    <PanelPart name="Skills" className="config-part">
      {said ? <p className="type-small config-said" role="status">{said}</p> : (
        <ul>
          {skills.known && rows.map((row, i) => (
            <li key={row.name} className="config-row" data-row={i === 0 ? pageId : undefined} data-here={here && i === 0 ? '' : undefined}>
              <button type="button" className="config-open focus-inside" onClick={(event) => onOpen(pageId, event)}>
                <span className="config-name">{row.name}</span>{' '}
                <span className="type-small leading-[1.3rem]">{row.about}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </PanelPart>
  );
}

interface ConfigIndexProps {
  agent: { id: string; name: string };
  agents: readonly KnownAgent[];
  onPick: (agentId: string) => void;
  load: PanelLoad;
  /** Which files exist, or null where nobody could say. */
  files: Readonly<Record<string, boolean>> | null;
  skills: ReturnType<typeof useSkills>;
  page: PanelPage;
  creating: string | null;
  onCreate: (file: ConfigFile) => void;
  /** The page on screen, when it stands beside the index. */
  shown: string | null;
}

/** The files that make an agent who it is, in five parts, and how many of its skills work. */
export function ConfigIndex({ agent, agents, onPick, load, files, skills, page, creating, onCreate, shown }: ConfigIndexProps) {
  const have = files ? Object.values(files).filter(Boolean).length : null;
  const ready = skills.known ? skills.skills.filter((skill) => skill.eligible).length : 0;
  const parts = [...(have ? [countOf(have, 'file')] : []), ...(ready > 0 ? [countOf(ready, 'skill')] : [])];
  let title = `${agent.name}'s files`;
  if (have === 0) title = `${agent.name} has no files yet`;
  else if (have !== null) title = `${agent.name} runs on ${joinWords(parts)}`;
  const skillsId = configPageId({ kind: 'skills', agentId: agent.id });
  return (
    <>
      {load.bar && (
        <PanelBar>
          <AgentKeys label="Whose files to show" agents={agents} picked={agent.id} onPick={(id) => { if (id !== null) onPick(id); }} />
          {agent.name && <span className="type-small config-whose">{agent.name}'s workspace</span>}
        </PanelBar>
      )}
      <PanelScroll>
        <PanelLead load={load} title={title} note="Open one to read it. Changes are kept until you save or discard them." />
        {load.readable && (
          <div className="config-index">
            {CONFIG_GROUPS.map((group) => (
              <PanelPart key={group.title} name={group.title} className="config-part">
                <ul>
                  {group.files.map((file) => (
                    <FileRow
                      key={file.key}
                      file={file}
                      agentId={agent.id}
                      agentName={agent.name}
                      here={shown === configPageId({ kind: 'file', key: file.key, agentId: agent.id }) || shown === configPageId({ kind: 'edit', key: file.key, agentId: agent.id })}
                      missing={files !== null && files[file.key] === false}
                      creating={creating === file.key}
                      onOpen={page.open}
                      onCreate={onCreate}
                    />
                  ))}
                </ul>
              </PanelPart>
            ))}
            <SkillsPart skills={skills} here={shown === skillsId} pageId={skillsId} onOpen={page.open} />
          </div>
        )}
      </PanelScroll>
    </>
  );
}
