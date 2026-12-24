/**
 * Entry links for the installed app (and any browser tab):
 *
 *   /?view=desk|chat|tasks   (attention, the Desk's former name, still works)
 *   /?view=models            (Models in Settings)
 *   /?session=<sessionKey>
 *   /?task=<taskId>
 *   /?proposal=<proposalId>
 *
 * and the same targets as extensionless paths the server already serves the shell for:
 *
 *   /desk, /chat, /tasks, /models   (and /attention)
 *   /session/<sessionKey>
 *   /task/<taskId>
 *
 * The app reads one of these once, after the auth gate lets it mount, then removes it
 * from the address bar so a reload does not replay the navigation. Auth is unchanged:
 * an unauthenticated visitor sees the login page first and the link is applied after
 * login.
 */

import type { ViewMode } from '@/features/command-palette/commands';

export interface AppDeepLink {
  view: ViewMode | null;
  /** A tab of Settings to open over the view. */
  settings: 'models' | null;
  sessionKey: string | null;
  taskId: string | null;
  proposalId: string | null;
}

export const APP_DEEP_LINK_PARAMS = ['view', 'session', 'task', 'proposal'] as const;

const VIEW_BY_PARAM: Record<string, ViewMode> = {
  // The Desk's view mode keeps its first name, 'attention', inside the app.
  desk: 'attention',
  attention: 'attention',
  chat: 'chat',
  tasks: 'kanban',
  task: 'kanban',
  kanban: 'kanban',
  board: 'kanban',
};

function clean(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function viewFor(value: string | null | undefined): ViewMode | null {
  if (!value) return null;
  const key = value.trim().toLowerCase();
  // Own keys only: `constructor`, `__proto__` and friends are not views.
  return Object.hasOwn(VIEW_BY_PARAM, key) ? VIEW_BY_PARAM[key] : null;
}

const settingsFor = (value: string | null | undefined) => (value?.trim().toLowerCase() === 'models' ? 'models' : null);

/** Parse a deep link from a URL search string and (optionally) its pathname. */
export function parseAppDeepLink(search: string, pathname = '/'): AppDeepLink | null {
  const params = new URLSearchParams(search);
  const link: AppDeepLink = {
    view: viewFor(params.get('view')),
    settings: settingsFor(params.get('view')),
    sessionKey: clean(params.get('session')),
    taskId: clean(params.get('task')),
    proposalId: clean(params.get('proposal')),
  };

  // Path routes are checked only when the query names nothing, so a query always wins.
  if (!link.view && !link.settings && !link.sessionKey && !link.taskId && !link.proposalId) {
    const path = pathname.replace(/\/+$/, '') || '/';
    const segment = /^\/([^/]+)(?:\/(.+))?$/.exec(path);
    if (segment) {
      const [, head, rest] = segment;
      if (head === 'desk' || head === 'attention' || head === 'chat' || head === 'tasks' || head === 'kanban') {
        link.view = viewFor(head);
      } else if (head === 'models') {
        link.settings = settingsFor(head);
      } else if (head === 'session' && rest) {
        try {
          link.sessionKey = clean(decodeURIComponent(rest));
        } catch {
          link.sessionKey = clean(rest);
        }
      } else if (head === 'task' && rest) {
        try {
          link.taskId = clean(decodeURIComponent(rest));
        } catch {
          link.taskId = clean(rest);
        }
      }
    }
  }

  if (!link.view && !link.settings && !link.sessionKey && !link.taskId && !link.proposalId) return null;
  return link;
}

/**
 * Read and remove the link from the current URL. Query keys are deleted and a known
 * path route is rewritten to `/`; the hash and unrelated parameters (the call deep
 * link's `call`/`action`, for example) are kept.
 */
export function takeAppDeepLink(win: Window = window): AppDeepLink | null {
  const link = parseAppDeepLink(win.location.search, win.location.pathname);
  if (!link) return null;

  const params = new URLSearchParams(win.location.search);
  for (const key of APP_DEEP_LINK_PARAMS) params.delete(key);
  const query = params.toString();
  const pathMatched = parseAppDeepLink('', win.location.pathname) !== null;
  const pathname = pathMatched ? '/' : win.location.pathname;
  const next = `${pathname}${query ? `?${query}` : ''}${win.location.hash}`;
  try {
    win.history.replaceState(win.history.state, '', next);
  } catch {
    // Embedded browsers can refuse replaceState; the link still applies once.
  }
  return link;
}
