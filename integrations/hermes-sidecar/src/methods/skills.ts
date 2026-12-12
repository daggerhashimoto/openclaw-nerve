/**
 * Skills (HS-14): `skills.status`, Hermes' skills in the shape of OpenClaw's skill status.
 *
 * Read-only, in one of two modes, chosen once at startup:
 *
 * - **Home** (the sidecar runs on Hermes' machine and `HERMES_SIDECAR_HERMES_HOME` names a
 *   readable Hermes home): the skills Hermes offers come from its API (GET /v1/skills,
 *   src/hermes/skills.ts); the rest (the skills it does not offer, where each came from, what the
 *   config turns off) from Hermes' home directory (skillsHome.ts says what is read and how). How
 *   the two are put together, and what is reported as unknown, is skillsCatalog.ts
 *   `buildSkillsReport`.
 * - **API only** (the home is unset, or set but not usable, which is logged): GET /v1/skills alone,
 *   each skill eligible and on, its source `hermes` (not known), and nothing about the skills
 *   Hermes does not offer (skillsCatalog.ts `buildOfferedReport`). The route is in Hermes v1.0.0's
 *   capabilities (test/fixtures/capabilities.json `endpoints.skills`); a failed read answers
 *   UNAVAILABLE.
 *
 * Nothing else of OpenClaw's skills API is offered. Nerve's Skills tab only shows the list
 * (src/features/workspace/tabs/SkillsTab.tsx: no enable, install or key actions), and Hermes turns
 * skills on and off by rewriting config.yaml (hermes_cli/skills_config.py:42-53, through its
 * config backend, hermes_cli/config_backend.py:1-18), which a second writer could break; so
 * `skills.update` and `skills.install` stay unadvertised.
 */
import { checkHermesHome, hermesHomeSettings } from '../hermes/home.js';
import { ErrorCodes, invalidRequest, MethodError } from '../protocol/frames.js';
import { optionalBoolean, optionalString } from '../protocol/params.js';
import { defineSettings } from '../settings.js';
import { defineGroup, type Handler, type SidecarContext } from './context.js';
import { buildOfferedReport, buildSkillsReport, type SkillStatus } from './skillsCatalog.js';
import { DEFAULT_HOME_LIMITS, notAHermesHome, readSkillsHome } from './skillsHome.js';

/**
 * Hermes' home is the shared setting `HERMES_SIDECAR_HERMES_HOME` (hermes/home.ts, also read by the
 * workspace files). This group's own setting turns `skills.status` off.
 */
export const settings = defineSettings('skills', (read) => ({
  /** Whether `skills.status` is offered at all (docs/skills.md says why it can be turned off). */
  skillsStatus: read.boolean('HERMES_SIDECAR_SKILLS_STATUS', { default: true }),
}));

/** The most skills one answer reports. */
const MAX_REPORTED = 1_000;
/** The agent id Nerve sends when it names none. */
const DEFAULT_AGENT_ALIAS = 'main';
/** `SkillsStatusParams` (additionalProperties: false in the published schema). */
const KNOWN_PARAMS = new Set(['agentId', 'sessionKey', 'refresh']);

interface SkillsState {
  /** The Hermes home read in home mode, null in API-only mode; undefined until `enabled` decided. */
  home?: string | null;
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

/**
 * The agent a request names, checked against this sidecar's one agent (OpenClaw: `unknown agent
 * id`). `main` is taken as this agent too: Nerve names the default agent `main` when it is given
 * none (server/lib/agent-workspace.ts `normalizeAgentId`, used by its skills route), as the
 * workspace files do.
 */
function checkParams(params: Readonly<Record<string, unknown>>, ctx: SidecarContext): void {
  for (const name of Object.keys(params)) {
    if (!KNOWN_PARAMS.has(name)) throw invalidRequest(`unexpected property ${name.slice(0, 64)}`);
  }
  const agentId = optionalString(params, 'agentId', { maxLength: 128 })?.trim().toLowerCase();
  if (agentId !== undefined && agentId !== ctx.agentId.toLowerCase() && agentId !== DEFAULT_AGENT_ALIAS) {
    throw invalidRequest(`unknown agent id "${optionalString(params, 'agentId')}"`);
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
  const [offered, disk] = await Promise.all([ctx.hermes.skills.list(), readSkillsHome(checked.root, DEFAULT_HOME_LIMITS)]);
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

async function readOffered(ctx: SidecarContext): Promise<SkillStatus[]> {
  const offered = await ctx.hermes.skills.list();
  const state = stateOf(ctx);
  if (!state.warned && offered.truncated) {
    state.warned = true;
    ctx.log.warn('skills.status reports less than Hermes has', { listCut: true });
  }
  return buildOfferedReport(offered.skills, MAX_REPORTED);
}

const status: Handler = async (params, ctx) => {
  checkParams(params, ctx);
  const state = stateOf(ctx);
  const home = state.home === undefined ? ctx.settings.get(hermesHomeSettings).home ?? null : state.home;
  if (!state.reading) {
    state.reading = (home ? readReport(ctx, home) : readOffered(ctx)).finally(() => {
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
    if (!ctx.settings.get(settings).skillsStatus) {
      ctx.log.info('skills.status is off: HERMES_SIDECAR_SKILLS_STATUS is false');
      return false;
    }
    const state = stateOf(ctx);
    const hermesHome = ctx.settings.get(hermesHomeSettings).home;
    if (!hermesHome) {
      state.home = null;
      ctx.log.info("skills.status lists only the skills Hermes offers: HERMES_SIDECAR_HERMES_HOME is not set (the full list needs the sidecar on Hermes' machine)");
      return true;
    }
    const checked = await checkHermesHome(hermesHome);
    const why = checked.ok ? await notAHermesHome(checked.root) : checked.reason;
    if (why) {
      state.home = null;
      ctx.log.warn(`skills.status lists only the skills Hermes offers: ${why}`);
      return true;
    }
    state.home = hermesHome;
    return true;
  },
});
