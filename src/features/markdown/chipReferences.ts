import { createContext } from 'react';

export interface ChipAgent {
  id: string;
  name: string;
  /** What stands for its face where it has no picture and no emoji. */
  letters?: string;
}

export interface ChipSkill {
  name: string;
  emoji?: string;
  description?: string;
}

export interface KnownReferences {
  /** By lowercase id. */
  agents: ReadonlyMap<string, ChipAgent>;
  /** By lowercase name. Empty until a text asked for them. */
  skills: ReadonlyMap<string, ChipSkill>;
  /** A text on screen names something that may be a skill. */
  wantSkills: () => void;
}

/** The agents and skills an @ or a $ in a text can name. Only the chips read it, so news of an agent redraws no Markdown. */
export const References = createContext<KnownReferences | null>(null);
