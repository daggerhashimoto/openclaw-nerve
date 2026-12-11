/**
 * Skills (HS-14): `skills.status`, Hermes' skills in the shape of OpenClaw's skill status.
 *
 * Read-only. The list of skills Hermes offers comes from its API (GET /v1/skills,
 * src/hermes/skills.ts). The rest (the skills it does not offer, where each came from, what the
 * config turns off) comes from Hermes' home directory, so the method is there only when the
 * sidecar runs on Hermes' machine and `HERMES_SIDECAR_HERMES_HOME` names that directory
 * (skillsHome.ts says what is read and how). How the two are put together, and what is reported
 * as unknown, is skillsCatalog.ts `buildSkillsReport`.
 *
 * Nothing else of OpenClaw's skills API is offered. Nerve's Skills tab only shows the list
 * (src/features/workspace/tabs/SkillsTab.tsx: no enable, install or key actions), and Hermes turns
 * skills on and off by rewriting config.yaml (hermes_cli/skills_config.py:42-53, through its
 * config backend, hermes_cli/config_backend.py:1-18), which a second writer could break; so
 * `skills.update` and `skills.install` stay unadvertised.
 */
import path from 'node:path';
import { ErrorCodes, invalidRequest, MethodError } from '../protocol/frames.js';
import { optionalBoolean, optionalString } from '../protocol/params.js';
import { defineSettings } from '../settings.js';
import { defineGroup, type Handler, type SidecarContext } from './context.js';
import { buildSkillsReport, type SkillStatus } from './skillsCatalog.js';
import { checkHermesHome, DEFAULT_HOME_LIMITS, readSkillsHome } from './skillsHome.js';

/**
 * The Hermes home directory, shared with the workspace files (HS-13): one setting, declared by
 * both under the owner `hermes-home`, so either card works alone and both together.
 */
export const settings = defineSettings('hermes-home', (read) => {
  const home = read.string('HERMES_SIDECAR_HERMES_HOME', { maxLength: 4_096 });
  if (home !== undefined && !path.isAbsolute(home)) read.problem('HERMES_SIDECAR_HERMES_HOME must be an absolute path');
  /** Whether `skills.status` is offered when the home is set (see docs/hs-14.md for why it can be turned off). */
  const skillsStatus = read.boolean('HERMES_SIDECAR_SKILLS_STATUS', { default: true });
  return { hermesHome: home !== undefined && path.isAbsolute(home) ? path.resolve(home) : null, skillsStatus };
});

/** The most skills one answer reports. */
const MAX_REPORTED = 1_000;
/** `SkillsStatusParams` (additionalProperties: false in the published schema). */
const KNOWN_PARAMS = new Set(['agentId', 'sessionKey', 'refresh']);

interface SkillsState {
  /** One read at a time: requests that come while one is going share its answer. */
  reading: Promise<SkillStatus[]> | null;
  /** A cut or a refused link is logged once, not on every request. */
  warned: boolean;
}

const states = new WeakMap<SidecarContext, SkillsState>();

function stateOf(ctx: SidecarContext): SkillsState {
  let state = states.get(ctx);
  if (!state) {
    state = { reading: null, warned: false };
    states.set(ctx, state);
  }
  return state;
}

/** The agent a request names, checked against this sidecar's one agent (OpenClaw: `unknown agent id`). */
function checkParams(params: Readonly<Record<string, unknown>>, ctx: SidecarContext): void {
  for (const name of Object.keys(params)) {
    if (!KNOWN_PARAMS.has(name)) throw invalidRequest(`unexpected property ${name.slice(0, 64)}`);
  }
  const agentId = optionalString(params, 'agentId', { maxLength: 128 });
  if (agentId !== undefined && agentId.trim().toLowerCase() !== ctx.agentId.toLowerCase()) {
    throw invalidRequest(`unknown agent id "${agentId}"`);
  }
  if (params.sessionKey !== undefined && params.sessionKey !== null) {
    const key = ctx.keys.check(params.sessionKey);
    if (!ctx.keys.owns(key)) throw invalidRequest('sessionKey belongs to another agent');
  }
  // Every request reads afresh, so `refresh` asks for nothing more
  optionalBoolean(params, 'refresh');
}

async function readReport(ctx: SidecarContext, home: string): Promise<SkillStatus[]> {
  const checked = await checkHermesHome(home);
  if (!checked.ok) {
    throw new MethodError(ErrorCodes.UNAVAILABLE, "the sidecar cannot read Hermes' home directory", { retryable: true });
  }
  const [offered, disk] = await Promise.all([ctx.hermes.skills.list(), readSkillsHome(checked.real, DEFAULT_HOME_LIMITS)]);
  const state = stateOf(ctx);
  if (!state.warned && (offered.truncated || disk.truncated || disk.linksRefused > 0 || disk.config === null)) {
    state.warned = true;
    ctx.log.warn('skills.status reports less than Hermes has', {
      listCut: offered.truncated,
      walkCut: disk.truncated,
      linksNotFollowed: disk.linksRefused,
      configUnreadable: disk.config === null,
    });
  }
  return buildSkillsReport({
    offered: offered.skills,
    disk: disk.skills,
    bundled: disk.bundled,
    hub: disk.hub,
    config: disk.config,
    platform: process.platform,
    maxSkills: MAX_REPORTED,
  });
}

const status: Handler = async (params, ctx) => {
  checkParams(params, ctx);
  const { hermesHome } = ctx.settings.get(settings);
  if (!hermesHome) throw new MethodError(ErrorCodes.UNAVAILABLE, 'skills.status needs HERMES_SIDECAR_HERMES_HOME');
  const state = stateOf(ctx);
  if (!state.reading) {
    state.reading = readReport(ctx, hermesHome).finally(() => {
      state.reading = null;
    });
  }
  const skills = await state.reading;
  return { agentId: ctx.agentId, skills };
};

export const group = defineGroup({
  name: 'skills',
  settings,
  handlers: { 'skills.status': status },
  events: [],
  enabled: async (ctx) => {
    const { hermesHome, skillsStatus } = ctx.settings.get(settings);
    if (!hermesHome) {
      ctx.log.info("skills.status is off: HERMES_SIDECAR_HERMES_HOME is not set (it needs the sidecar on Hermes' machine)");
      return false;
    }
    if (!skillsStatus) {
      ctx.log.info('skills.status is off: HERMES_SIDECAR_SKILLS_STATUS is false');
      return false;
    }
    const checked = await checkHermesHome(hermesHome);
    if (!checked.ok) {
      ctx.log.warn(`skills.status is off: ${checked.reason}`);
      return false;
    }
    return true;
  },
});
