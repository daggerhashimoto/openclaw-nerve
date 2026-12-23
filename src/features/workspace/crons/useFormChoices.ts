import { useEffect, useMemo, useState } from 'react';
import type { SentenceOption } from '@/components/ui/SentenceSetting';
import { fetchGatewayRoute } from '@/lib/gatewayMethods';
import { modelDisplay, modelOptionLabels, modelRefDisplay, modelRefSource, shortModelName, type ModelLabelSource } from '@/lib/modelLabels';
import { nativeAgentChoosesEffort } from '@/lib/nativeModelSelection';
import { thinkingLevelsForSession } from '@/lib/thinkingLevels';
import type { Session } from '@/types';

type CatalogModel = Omit<ModelLabelSource, 'label'> & { label?: string; thinkingLevels?: Session['thinkingLevels']; thinkingOptions?: Session['thinkingOptions'] };

export interface FormChoices {
  /** Every model as "<Harness> - <Model>", the same text as in the chat, after the agent's usual one. */
  models: SentenceOption[];
  /** The short name of a model, for the sentence. */
  modelName: (ref: string) => string;
  /** The efforts of a model, or of what the agent usually runs on. */
  efforts: (model: string, agentSession: Session | undefined) => { value: string; label: string }[];
  /** The channels this host has, and the one the cron has. Null until they were read. */
  channels: string[] | null;
}

/** What the form offers for a model, an effort and a channel. `saved` are the cron's own, which stay listed. */
export function useFormChoices(usual: string, saved: { model: string; channel: string }): FormChoices {
  const [catalog, setCatalog] = useState<CatalogModel[] | null>(null);
  const [hosts, setHosts] = useState<string[] | null>(null);

  useEffect(() => {
    let gone = false;
    void fetchGatewayRoute('/api/gateway/models')
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { models?: CatalogModel[] } | null) => { if (!gone && Array.isArray(data?.models)) setCatalog(data.models); })
      .catch(() => {});
    void fetch('/api/channels')
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { channels?: string[] } | null) => { if (!gone) setHosts(Array.isArray(data?.channels) ? data.channels : []); })
      .catch(() => { if (!gone) setHosts([]); });
    return () => { gone = true; };
  }, []);

  const { model: savedModel, channel: savedChannel } = saved;
  return useMemo(() => {
    const known = (catalog ?? []).map((model) => ({ ...model, label: model.label || model.id.split('/').pop() || model.id }));
    // The cron's own model, when the catalog does not list it, is labelled with the rest, so it cannot
    // read like a different row
    const rows: ModelLabelSource[] = savedModel && !known.some(({ id }) => id === savedModel) ? [...known, modelRefSource(savedModel)] : known;
    const labels = modelOptionLabels(rows, [usual]);
    return {
      models: [{ value: '', label: usual }, ...rows.map((model) => ({ value: model.id, label: labels.get(model.id) ?? model.label }))],
      modelName: (ref) => {
        const model = known.find(({ id }) => id === ref);
        return model ? modelDisplay(model).name : shortModelName(ref) || modelRefDisplay(ref).name;
      },
      efforts: (ref, agentSession) => {
        const model = known.find(({ id }) => id === ref);
        // An agent that chooses its own effort has none to offer
        if (model && nativeAgentChoosesEffort(model)) return [];
        return thinkingLevelsForSession(ref ? model : agentSession).map(({ id, label }) => ({ value: id, label: label.toLowerCase() }));
      },
      channels: hosts && (savedChannel && !hosts.includes(savedChannel) ? [...hosts, savedChannel] : hosts),
    };
  }, [catalog, hosts, savedModel, savedChannel, usual]);
}
