import { createContext, useContext } from 'react';

/**
 * The part of an agent's identity the gateway holds that stands on its key: a text avatar
 * (an emoji, OpenClaw's `identity.textAvatar`) and an avatar image.
 *
 * The gateway reports both on `agents.list` in the row's `identity` object. An avatar value is
 * either a same-origin gateway route such as `/avatar/<agentId>`, or a `data:image/...` URL.
 * Remote http(s) avatars are refused here, as OpenClaw's own Control UI refuses them: rendering
 * one would fetch a third party's server from every browser that shows the roster.
 */
export interface AgentIdentityIcon {
  /** The emoji the gateway reports for the agent, already checked to be plain text. */
  emoji?: string;
  /** Where the avatar image loads from: a Nerve proxy route for a gateway avatar path, or a checked data URL. */
  avatarUrl?: string;
}

export type AgentIdentityIcons = Readonly<Record<string, AgentIdentityIcon>>;

/**
 * A path the gateway serves an agent avatar from, optionally under its control-UI base path,
 * with plain slash-separated segments. Nothing else matches, so no route can climb the gateway's tree
 * or borrow another route's shape.
 */
const AVATAR_PATH_RE = /^\/(?:[a-z0-9_-]+\/)*avatar\/[a-z0-9][a-z0-9_-]{0,63}$/i;

/** A data URL that is only an image the browser can render inline; no SVG, which can carry script. */
const AVATAR_DATA_RE = /^data:image\/(png|jpeg|webp|gif|avif);base64,[A-Za-z0-9+/=]+$/;

/** OpenClaw's 2 MiB avatar budget, including a cheap bound before scanning base64 data. */
const AVATAR_MAX_BYTES = 2 * 1024 * 1024;
const AVATAR_DATA_MAX_CHARS = Math.ceil(AVATAR_MAX_BYTES / 3) * 4 + 'data:image/jpeg;base64,'.length;

/** How long a gateway avatar path may be, including its base path. */
const AVATAR_PATH_MAX_CHARS = 512;

/** How long an agent's emoji may be: OpenClaw's own text-avatar rule refuses more than eight UTF-16 units. */
export const TEXT_AVATAR_MAX_CHARS = 8;

/**
 * What OpenClaw's `resolveAssistantTextAvatar` refuses in a text avatar, rule for rule: spacing,
 * separators and the invisible marks its Control UI lists. An emoji joined with a zero-width
 * joiner (U+200D) is refused there too, so it falls back to letters here as it does in OpenClaw.
 */
const TEXT_AVATAR_UNSAFE_RE = /[\s\\/.:]/u;
const TEXT_AVATAR_MARK_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/u;

/**
 * The gateway avatar path an avatar value stands for, when it is a plain same-origin route:
 * `/avatar/<agentId>` under the base path the gateway serves its UI under. Nothing else.
 */
export function readAvatarPath(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > AVATAR_PATH_MAX_CHARS) return null;
  if (!trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.includes('\\')) return null;
  const question = trimmed.indexOf('?');
  const path = question < 0 ? trimmed : trimmed.slice(0, question);
  const search = question < 0 ? '' : trimmed.slice(question + 1);
  if (search && !/^v=[A-Za-z0-9._~-]+$/.test(search)) return null;
  if (!AVATAR_PATH_RE.test(path)) return null;
  return `${path}${search ? `?${search}` : ''}`;
}

/**
 * The emoji of a text avatar, when it is plain text by the same rule OpenClaw's Control UI
 * applies: short, no whitespace or separators, no invisible marks, and no rendered URL.
 */
export function readTextAvatar(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed || trimmed === 'A') return null;
  if (trimmed.length > TEXT_AVATAR_MAX_CHARS) return null;
  if (TEXT_AVATAR_UNSAFE_RE.test(trimmed) || TEXT_AVATAR_MARK_RE.test(trimmed)) return null;
  return trimmed;
}

/**
 * The `data:image/...` URL an avatar value stands for, when it is small enough and a type the
 * browser renders inline. SVG is refused: an image served from our origin can run script.
 */
export function readAvatarDataUrl(value: string): string | null {
  if (value.length > AVATAR_DATA_MAX_CHARS || !AVATAR_DATA_RE.test(value)) return null;
  const payloadLength = value.length - value.indexOf(',') - 1;
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  return Math.floor(payloadLength * 3 / 4) - padding <= AVATAR_MAX_BYTES ? value : null;
}

function readAvatarSource(value: unknown, canProxy: boolean): string | null {
  if (typeof value !== 'string') return null;
  const source = value.trim();
  if (source.startsWith('data:')) return readAvatarDataUrl(source);
  if (!canProxy) return null;
  const path = readAvatarPath(source);
  return path ? agentAvatarProxyUrl(path) : null;
}

/**
 * The icons an agents.list answer holds, by agent id. The answer is untrusted, so every field is
 * checked here: a value that fails its check is simply left out, and the key falls back to letters.
 */
export function readAgentIdentityIcons(answer: unknown, canProxy = true): Record<string, AgentIdentityIcon> {
  const agents = (answer as { agents?: unknown } | null)?.agents;
  if (!Array.isArray(agents)) return {};
  const icons: Record<string, AgentIdentityIcon> = Object.create(null);
  for (const agent of agents) {
    const record = agent as { id?: unknown; identity?: Record<string, unknown> } | null;
    const id = typeof record?.id === 'string' ? record.id.trim() : '';
    if (!id) continue;
    const identity = record?.identity;
    if (!identity) continue;
    const text = (typeof identity.emoji === 'string' ? readTextAvatar(identity.emoji) : null)
      ?? (typeof identity.textAvatar === 'string' ? readTextAvatar(identity.textAvatar) : null);
    const avatarUrl = readAvatarSource(identity.avatarUrl, canProxy) ?? readAvatarSource(identity.avatar, canProxy);
    if (!text && !avatarUrl) continue;
    const icon: AgentIdentityIcon = {};
    if (text) icon.emoji = text;
    if (avatarUrl) icon.avatarUrl = avatarUrl;
    icons[id] = icon;
  }
  return icons;
}

/** Whether two icon maps hold the same agents and the same icons, so state need not move. */
export function sameIdentityIcons(
  a: Record<string, AgentIdentityIcon>,
  b: Record<string, AgentIdentityIcon>,
): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length
    && keys.every((key) => a[key].emoji === b[key]?.emoji && a[key].avatarUrl === b[key]?.avatarUrl);
}

/**
 * The Nerve route that serves a gateway avatar path: Nerve fetches it with the gateway token it
 * alone holds, and passes only a bounded image through.
 */
export function agentAvatarProxyUrl(gatewayPath: string): string {
  return `/api/agent-avatar?path=${encodeURIComponent(gatewayPath)}`;
}

const AgentIdentityContext = createContext<AgentIdentityIcons | null>(null);

/** The icons of this connection's agents, for a provider above: SessionProvider, or a fixture. */
export const AgentIdentityProvider = AgentIdentityContext.Provider;

/**
 * The icon of one agent, or undefined where there is none: no provider (a bare key in /parts or a
 * test), no id, or no icon the gateway holds. The key then shows its emoji or its letters as before.
 */
export function useAgentIdentityIcon(agentId: string | undefined): AgentIdentityIcon | undefined {
  const icons = useContext(AgentIdentityContext);
  if (!icons || !agentId) return undefined;
  return icons[agentId];
}
