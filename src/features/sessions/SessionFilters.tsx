import { useCallback, useMemo, useState } from 'react';
import { Activity, AlertCircle, Inbox, MessageCircleQuestion, Rows3 } from 'lucide-react';
import { flattenAllTreeNodes, type TreeNode } from './sessionTree';
import { sessionPaneState } from '@/lib/paneState';
import type { GranularAgentState } from '@/types';
import { getSessionType } from './sessionKeys';
import './night-sessions.css';

const filters = [
  ['All', Rows3], ['Running', Activity], ['Unread', Inbox], ['Waiting', MessageCircleQuestion], ['Failed', AlertCircle],
] as const;
type Filter = typeof filters[number][0];

interface Signals {
  busyState: Record<string, boolean>;
  agentStatus?: Record<string, GranularAgentState>;
  unreadSessions?: Record<string, boolean>;
  awaitingSessions?: Record<string, boolean>;
  growingSessions: Record<string, boolean>;
}

export function filterSessions(tree: TreeNode[], filter: Filter, signals: Signals) {
  const counts = { All: 0, Running: 0, Unread: 0, Waiting: 0, Failed: 0 };
  const included = new Set<string>();
  const nodes = flattenAllTreeNodes(tree);
  const descendants = new Map<string, { unread: number; running: number; failed: number; waiting: number }>();
  const summaries = new Map<string, string>();
  // Keep the ancestors of each match, even when that branch was folded before filtering.
  for (let i = nodes.length - 1; i >= 0; i--) {
    const node = nodes[i];
    const key = node.key;
    const kind = getSessionType(key);
    const agentStatus = kind === 'cron' || kind === 'cron-run' ? undefined : signals.agentStatus;
    const state = sessionPaneState(node.session, { ...signals, agentStatus });
    const flags = {
      All: true,
      Running: state === 'live' || (state === 'off' && kind === 'subagent' && signals.growingSessions[key] && !agentStatus?.[key]),
      Unread: signals.unreadSessions?.[key],
      Waiting: signals.awaitingSessions?.[key],
      Failed: state === 'error',
    };
    for (const [name] of filters) if (flags[name]) counts[name]++;
    const children = descendants.get(key);
    if (children) {
      const parts = Object.entries(children).filter(([, count]) => count).map(([name, count]) => count + ' ' + name);
      if (parts.length) summaries.set(key, parts.join(' · '));
    }
    if (node.parentId) {
      const parent = descendants.get(node.parentId) ?? { unread: 0, running: 0, failed: 0, waiting: 0 };
      parent.unread += (children?.unread ?? 0) + Number(!!flags.Unread);
      parent.running += (children?.running ?? 0) + Number(!!flags.Running);
      parent.failed += (children?.failed ?? 0) + Number(!!flags.Failed);
      parent.waiting += (children?.waiting ?? 0) + Number(!!flags.Waiting);
      descendants.set(node.parentId, parent);
    }
    if (flags[filter] || node.children.some(child => included.has(child.key))) included.add(key);
  }
  return { counts, included, nodes, summaries };
}

export function useSessionFilters(enabled: boolean, tree: TreeNode[], signals: Signals) {
  const [selected, select] = useState<Filter>('All');
  const [folded, setFolded] = useState<Set<string>>(new Set());
  const { busyState, agentStatus, unreadSessions, awaitingSessions, growingSessions } = signals;
  const result = useMemo(() => enabled ? filterSessions(tree, selected, {
    busyState, agentStatus, unreadSessions, awaitingSessions, growingSessions,
  }) : null, [enabled, tree, selected, busyState, agentStatus, unreadSessions, awaitingSessions, growingSessions]);
  const toggle = useCallback((key: string) => setFolded(prev => {
    const next = new Set(prev);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  }), []);
  if (!result) return null;
  const { counts, included, nodes } = result;
  const rows = selected === 'All' ? null : nodes.filter(node => included.has(node.key));
  const hidden = new Set<string>();
  const visible = rows?.filter(node => {
    const omit = node.parentId && hidden.has(node.parentId);
    if (omit || folded.has(node.key)) hidden.add(node.key);
    return !omit;
  });
  const controls = (
    <div className="night-filters" role="group" aria-label="Filter sessions">
      {filters.map(([name, Icon]) => (
        <button type="button" key={name} data-filter={name} aria-pressed={selected === name}
          aria-label={name + ' sessions, ' + counts[name]} title={name + ' · ' + counts[name]}
          onClick={() => { select(selected === name ? 'All' : name); setFolded(new Set()); }}>
          <Icon size={13} aria-hidden="true" />
          <span>{name}</span><b data-count={counts[name]}>{counts[name]}</b>
        </button>
      ))}
    </div>
  );
  return { controls, visible, included, folded, toggle, selected, summaries: result.summaries };
}
