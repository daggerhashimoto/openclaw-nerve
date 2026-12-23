import { useEffect, useState } from 'react';
import { WordButton } from '@/components/ui/WordButton';
import { capitalized, countOf, numberWord } from '@/lib/text/lists';
import { PanelBack, PanelBar, PanelLead, PanelPart, PanelScroll, PanelSearch } from '../panel/PanelParts';
import { usePanel, usePanelLoad } from '../panel/panelContext';
import type { Skill, useSkills } from '../hooks/useSkills';
import { matchesSkill, needsOf, reasonsNotReady, sourceOf } from './skillWords';

function SkillRow({ skill, open, onToggle }: { skill: Skill; open: boolean; onToggle: () => void }) {
  const needs = needsOf(skill);
  return (
    <li className="skill-row" data-ready={skill.eligible ? '' : undefined}>
      <button type="button" className="skill-open focus-inside" aria-expanded={open} onClick={onToggle}>
        <span className="skill-name">{skill.name}</span>{' '}
        <span className="type-small leading-[1.3rem]">{skill.description}</span>
        {reasonsNotReady(skill).map((reason) => <span key={reason} className="skill-reason">{' '}{reason}</span>)}
      </button>
      {open && (
        <div className="skill-more">
          <dl>
            <div><dt>Comes from</dt><dd>{sourceOf(skill)}</dd></div>
            {needs.map((need, i) => (
              <div key={need.where + need.names.join()}>
                <dt>{i === 0 ? 'Needs' : ''}</dt>
                <dd>
                  {need.anyOne && 'one of '}
                  {need.names.map((name, at) => (
                    <span key={name}>{at > 0 && (at === need.names.length - 1 ? (need.anyOne ? ' or ' : ' and ') : ', ')}<code>{name}</code></span>
                  ))}
                  {` ${need.where}.`}
                </dd>
              </div>
            ))}
          </dl>
          {skill.homepage && (
            <p>
              <WordButton asChild tone="info">
                <a href={skill.homepage} target="_blank" rel="noopener noreferrer">Read more about {skill.name}</a>
              </WordButton>
            </p>
          )}
        </div>
      )}
    </li>
  );
}

interface SkillsPageProps {
  agentName: string;
  /** The agent's name, where it is not the one whose chat is open. */
  whose?: string;
  skills: ReturnType<typeof useSkills>;
  onBack: () => void;
}

/** What an agent can do: the skills that work, and the ones that do not with the reasons. One row is open at a time. */
export function SkillsPage({ agentName, whose, skills: { skills, known, error, refresh, readAgain, unavailable }, onBack }: SkillsPageProps) {
  const { wide } = usePanel();
  const [search, setSearch] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const load = usePanelLoad({
    words: { loading: 'Reading the skills', failed: 'The skills did not load', absent: 'Skills are not available here', them: 'them' },
    offered: !unavailable, known, error, retry: () => void refresh(),
  });
  useEffect(() => { readAgain(); }, [readAgain]);

  const ready = skills.filter((skill) => skill.eligible);
  const notReady = skills.filter((skill) => !skill.eligible);
  const groups = [{ title: 'Ready', of: ready }, { title: 'Not ready', of: notReady }]
    .map(({ title, of }) => ({ title, rows: of.filter((skill) => matchesSkill(skill, search)) }))
    .filter(({ rows }) => rows.length > 0);
  const nothing = search.trim() !== '' && groups.length === 0;

  let title = ready.length === 0 ? `No skill is ready for ${agentName}` : `${capitalized(countOf(ready.length, 'skill'))} ${ready.length === 1 ? 'is' : 'are'} ready for ${agentName}`;
  let note = notReady.length > 0 ? `${capitalized(numberWord(notReady.length))} ${ready.length > 0 ? 'more ' : ''}would work with a little help.` : undefined;
  if (skills.length === 0) [title, note] = [`${agentName} has no skills yet`, undefined];
  else if (nothing) [title, note] = ['No skill matches', 'Try what it should do, like “read a PDF”.'];

  return (
    <div
      className="config-page"
      data-owns-escape={wide ? undefined : ''}
      onKeyDown={(event) => {
        if (wide || event.key !== 'Escape' || event.defaultPrevented) return;
        event.preventDefault();
        event.stopPropagation();
        onBack();
      }}
    >
      {(load.bar || !wide) && (
        <PanelBar>
          <PanelBack onClick={onBack}>Config</PanelBack>
          {whose && <span className="type-small config-whose">{whose}'s skills</span>}
          {load.bar && <PanelSearch label="Search skills" value={search} onChange={setSearch} />}
        </PanelBar>
      )}
      <PanelScroll>
        <PanelLead load={load} title={title} note={note} />
        {load.readable && groups.map(({ title: name, rows }) => (
          <PanelPart key={name} name={name} className="skills-part">
            <ul>
              {rows.map((skill) => (
                <SkillRow key={skill.name} skill={skill} open={open === skill.name} onToggle={() => setOpen(open === skill.name ? null : skill.name)} />
              ))}
            </ul>
          </PanelPart>
        ))}
        <div className="config-end" />
      </PanelScroll>
    </div>
  );
}
