import type { ReactNode } from 'react';
import { Play } from 'lucide-react';
import { AgentKey, AgentKeyButton } from '@/components/ui/AgentKey';
import { AgentIdentityProvider, type AgentIdentityIcons } from '@/features/identity/agentIdentity';

/** An original teal sample avatar, in the inline image form the gateway supports. */
const SAMPLE_AVATAR_DATA_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAADAAAAAwCAYAAABXAvmHAAAAxklEQVR4nO3ZQRZAQAwDUMdwYFe2HjdgJKmgWXSpzX/mDcaybtv4ci3uAAG4AwTgDhCAO8DrAPsYp/VKwFXoSgwFQIMrITBAFZ5FQAB1eAZxG8AEqUDcAigHq3pNAyrWr6InDUDDq/pOASr3cbY/DFCFZ2f8H1C9fNg5EEAdnpkVQAABdAR8aht96i7kSexcRkz/Hq/TZ4MYhKJnn0/KmcFXAZhrZYDZIEghWXoebKkRTIbeh7sIRj0vPzjcFYC7AnBXAO46ALvmJQ8hZiY/AAAAAElFTkSuQmCC';

const SAMPLE_ICONS: AgentIdentityIcons = {
  ada: { emoji: '🦊' },
  bruno: { avatarUrl: '/api/agent-avatar?path=%2Favatar%2Fbruno' },
  oskar: { avatarUrl: SAMPLE_AVATAR_DATA_URL },
  nora: { avatarUrl: '/api/agent-avatar?path=%2Favatar%2Fmissing-agent' },
};

const FLEET = [
  { id: 'ada', name: 'Ada' },
  { id: 'bruno', name: 'Bruno' },
  { id: 'nora', name: 'Nora' },
  { id: 'oskar', name: 'Oskar' },
];

function Group({ name, children }: { name: string; children: ReactNode }) {
  return (
    <section className="parts-group" aria-label={name}>
      <h2 className="type-card">{name}</h2>
      <div className="parts-states">{children}</div>
    </section>
  );
}

/**
 * Sample agent keys with identity icons, so the faces can be seen beside the theme and state
 * fixtures. Every agent here is a sample: the icons are drawn for this gallery and no roster is read.
 */
export function PartsAgentIcons() {
  return (
    <AgentIdentityProvider value={SAMPLE_ICONS}>
      <Group name="Agent icons (sample data, not a live roster)">
        <p className="type-small parts-state-wide">Ada: sample emoji. Oskar: sample image. Nora: sample image that fails, falling back to its letters. Bruno: gateway route, needs a live gateway.</p>
        {FLEET.map(({ id, name }) => (
          <AgentKey key={id} name={name} letters={name.slice(0, 1)} agentId={id} />
        ))}
        {FLEET.map(({ id, name }) => (
          <AgentKey key={id} size={36} name={name} letters={name.slice(0, 1)} agentId={id} />
        ))}
        {(['off', 'live', 'operator', 'error'] as const).map((state) => (
          <AgentKey key={state} name="Oskar" letters="O" agentId="oskar" state={state} />
        ))}
      </Group>
      <Group name="Acting keys">
        <AgentKeyButton name="Ada" letters="A" agentId="ada" picked aria-label="Ada, picked" />
        <AgentKeyButton name="Bruno" letters="B" agentId="bruno" act={<Play size={12} />} aria-label="Open Bruno's chat" />
        <AgentKeyButton name="Nora" letters="N" agentId="nora" act={<Play size={12} />} aria-label="Open Nora's chat" />
        <AgentKeyButton name="Oskar" letters="O" agentId="oskar" act={<Play size={12} />} aria-label="Open Oskar's chat" />
      </Group>
    </AgentIdentityProvider>
  );
}
