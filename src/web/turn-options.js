function replaceOptions(select, options) {
  select.replaceChildren(...options.map(([id, label]) => new Option(label, id)));
}

export function mountTurnOptions(container, template, change) {
  container.append(template.content.cloneNode(true));
  const fields = Object.fromEntries([...container.querySelectorAll('select')].map(select => [select.dataset.field, select]));
  let previousRender, current = {};
  for (const [key, select] of Object.entries(fields)) {
    select.onchange = () => {
      if (key === 'permission' && select.value === 'full-access' &&
          !window.confirm('Full access lets Codex run commands outside the sandbox without asking. This changes the conversation’s permissions. Continue?')) {
        select.value = current.permission ?? '';
        return;
      }
      const next = { ...current };
      if (select.value) next[key] = select.value;
      else delete next[key];
      if (key === 'model') delete next.effort;
      change(Object.keys(next).length ? next : undefined);
    };
  }

  return function render(models, options, disabled) {
    current = options ?? {};
    const [modelField, effortField, permissionField] = [fields.model, fields.effort, fields.permission];
    const model = models?.find(row => row.id === current.model);
    if (!previousRender || previousRender.models !== models) {
      const label = models === null ? 'Models unavailable' : 'Current model';
      replaceOptions(modelField, [['', label], ...(models ?? []).map(row => [row.id, row.name])]);
    }
    if (!previousRender || previousRender.model !== model) {
      const label = model?.defaultEffort ? `Default (${model.defaultEffort})` : 'Current effort';
      replaceOptions(effortField, [['', label], ...(model?.efforts ?? []).map(row => [row.id, row.id])]);
    }
    previousRender = { models, model };
    modelField.value = model?.id ?? '';
    effortField.value = model?.efforts.some(row => row.id === current.effort) ? current.effort : '';
    permissionField.value = current.permission ?? '';
    modelField.disabled = disabled || !models?.length;
    effortField.disabled = disabled || !model?.efforts.length;
    permissionField.disabled = disabled;
  };
}
