import type { ReasoningLevel } from '../../../../model-compatibility';
import { fetchAgentCreationOptions } from './api';

/**
 * The authoring model and thinking effort the reviser runs with. The last
 * choice is remembered, so the Fix button can start without asking.
 */

const AUTHORING_PREFS_KEY = 'agentuse:revision-authoring';

export interface AuthoringPrefs {
  model?: string;
  reasoning?: ReasoningLevel;
}

export interface AuthoringModelOption {
  value: string;
  label: string;
}

export function readStoredAuthoring(): AuthoringPrefs {
  try {
    const raw = localStorage.getItem(AUTHORING_PREFS_KEY);
    return raw ? JSON.parse(raw) as AuthoringPrefs : {};
  } catch {
    return {};
  }
}

export function storeAuthoring(patch: AuthoringPrefs): void {
  try {
    localStorage.setItem(AUTHORING_PREFS_KEY, JSON.stringify({ ...readStoredAuthoring(), ...patch }));
  } catch { /* remembering the last choice is a convenience only */ }
}

/** Every configured authoring model, and the one to preselect: the remembered one when it is still offered. */
export async function loadAuthoringModels(): Promise<{ models: AuthoringModelOption[]; model: string; reasoning: ReasoningLevel }> {
  const payload = await fetchAgentCreationOptions();
  const models = payload.providers.flatMap((provider) => provider.models.map((value) => ({
    value,
    label: `${provider.name} · ${value.startsWith(`${provider.id}:`) ? value.slice(provider.id.length + 1) : value}`,
  })));
  const remembered = readStoredAuthoring();
  const model = remembered.model && models.some((option) => option.value === remembered.model)
    ? remembered.model
    : models[0]?.value ?? '';
  return { models, model, reasoning: remembered.reasoning ?? 'medium' };
}
