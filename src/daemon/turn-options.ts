import { PocketError } from './types.js';

export interface TurnOptions {
  mode?: 'plan' | 'default';
  model?: string;
  effort?: string;
  permission?: 'read-only' | 'workspace-write' | 'full-access';
}

export interface ModelOption {
  id: string;
  name: string;
  isDefault: boolean;
  defaultEffort?: string;
  efforts: { id: string; description?: string }[];
}

export function parseTurnOptions(value: unknown): TurnOptions | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new PocketError('input', 'Invalid turn options');
  }
  const { model, effort, permission, mode } = value as Record<string, unknown>;
  if (Object.keys(value).some(key => !['model', 'effort', 'permission', 'mode'].includes(key))) {
    throw new PocketError('input', 'Unsupported turn option');
  }
  if (model !== undefined && (typeof model !== 'string' || !/^[\w./:+-]{1,128}$/.test(model))) {
    throw new PocketError('input', 'Invalid model ID');
  }
  if (effort !== undefined && (!model || typeof effort !== 'string' || !/^[a-z][a-z_-]{0,31}$/.test(effort))) {
    throw new PocketError('input', 'Choose a model and a supported reasoning effort');
  }
  if (permission !== undefined && permission !== 'read-only' && permission !== 'workspace-write' && permission !== 'full-access') {
    throw new PocketError('input', 'Unknown permission mode');
  }
  if (mode !== undefined && mode !== 'plan' && mode !== 'default') throw new PocketError('input', 'Unsupported collaboration mode');
  if (model === undefined && effort === undefined && permission === undefined && mode === undefined) return undefined;
  return { model, effort, permission, mode };
}

export function modelOption(value: unknown): ModelOption | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const row = value as Record<string, unknown>;
  const id = row.model;
  if (row.hidden === true || typeof id !== 'string' || !/^[\w./:+-]{1,128}$/.test(id)) return undefined;
  const efforts = (Array.isArray(row.supportedReasoningEfforts) ? row.supportedReasoningEfforts : []).flatMap(effort => {
    if (!effort || typeof effort.reasoningEffort !== 'string' || !/^[a-z][a-z_-]{0,31}$/.test(effort.reasoningEffort)) return [];
    return [{ id: effort.reasoningEffort as string, ...(typeof effort.description === 'string' && { description: effort.description }) }];
  });
  return {
    id,
    name: typeof row.displayName === 'string' && row.displayName ? row.displayName : id,
    isDefault: row.isDefault === true,
    defaultEffort: efforts.find(effort => effort.id === row.defaultReasoningEffort)?.id,
    efforts,
  };
}

export function turnOverrides(options: TurnOptions, models: ModelOption[], threadModel?: string) {
  const { model, permission } = options;
  const matching = models.find(row => row.id === model);
  if (model && !matching) throw new PocketError('input', 'This model is not in the current Codex catalog. Refresh the model list.');
  if (options.effort && !matching?.efforts.some(effort => effort.id === options.effort)) {
    throw new PocketError('input', 'This model does not support the selected reasoning effort');
  }
  const effort = options.effort ?? matching?.defaultEffort;
  const modeModel = model ?? threadModel ?? models.find(row => row.isDefault)?.id;
  if (options.mode && !modeModel) throw new PocketError('input', 'Choose a model to change collaboration mode');
  const sandboxType = permission === 'full-access' ? 'dangerFullAccess' :
    permission === 'workspace-write' ? 'workspaceWrite' : 'readOnly';
  return {
    ...(model && { model }),
    ...(effort && { effort }),
    ...(options.mode && {
      collaborationMode: { mode: options.mode, settings: { model: modeModel, reasoning_effort: effort ?? null, developer_instructions: null } },
    }),
    ...(permission && {
      sandboxPolicy: { type: sandboxType },
      approvalPolicy: permission === 'workspace-write' ? 'on-request' : 'never',
    }),
  };
}
