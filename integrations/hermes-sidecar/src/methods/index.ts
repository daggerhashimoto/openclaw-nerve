/**
 * Every method group, in one list. This is the only place groups are wired: a later card fills
 * its own group's module and does not edit this file.
 */
import type { Group } from './context.js';
import { group as hermesHome } from '../hermes/home.js';
import { group as agentRuns } from './agentRuns.js';
import { group as agents } from './agents.js';
import { group as approvals } from './approvals.js';
import { group as chat } from './chat.js';
import { group as cron } from './cron.js';
import { group as events } from './events.js';
import { group as models } from './models.js';
import { group as questions } from './questions.js';
import { group as sessions } from './sessions.js';
import { group as skills } from './skills.js';
import { group as status } from './status.js';
import { group as usage } from './usage.js';
import { group as workspace } from './workspace.js';

export const METHOD_GROUPS: readonly Group[] = [
  hermesHome,
  chat,
  sessions,
  agents,
  models,
  status,
  agentRuns,
  cron,
  approvals,
  questions,
  skills,
  usage,
  events,
  workspace,
];
