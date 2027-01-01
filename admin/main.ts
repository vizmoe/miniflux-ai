import './style.css';
import { createApiClient, HttpError, loginError } from './api.js';
import { ScopeEditor } from './scopes.js';
import type {
  Dashboard,
  Model,
  Scopes,
  Status,
  Subscriptions,
} from './types.js';
import { formText, heading, icon, label, loadErrorView } from './ui.js';
import {
  renderEntriesView,
  showEntryDialog,
  type EntryFilter,
} from './views/entries.js';
import { mountLoginView } from './views/login.js';
import { bindModelForm } from './model-actions.js';
import { providerCard, readModelForm, renderModelView } from './views/model.js';
import { renderOverview } from './views/overview.js';
import { renderSystemView } from './views/system.js';
import { renderTasksView, type TaskFilter } from './views/tasks.js';

const app = document.querySelector<HTMLDivElement>('#app')!;
const dialog = document.querySelector<HTMLDialogElement>('#details')!;
const notice = document.querySelector<HTMLOutputElement>('#notice')!;
const skip = document.querySelector<HTMLAnchorElement>('.skip')!;

const routes = [
  ['overview', 'Overview'],
  ['entries', 'Entries'],
  ['tasks', 'Tasks'],
  ['model', 'Models'],
  ['scopes', 'Processing rules'],
  ['system', 'System'],
] as const;

let authenticated = false,
  version = 0;
let model: Model | undefined;
let scopeEditor: ScopeEditor | undefined;
let entryCursor: number | null = null,
  taskCursor: number | null = null;
let entryFilter: EntryFilter = {
    q: '',
    state: '',
    feature: 'translation',
    feed_id: '',
  },
  taskFilter: TaskFilter = { state: '', type: '' };

const route = () => location.hash.slice(1).split('?')[0] || 'overview';

const api = createApiClient(() => login());

function flash(message: string, failure = false) {
  notice.textContent = message;
  notice.className = failure ? 'notice error' : 'notice';
}

function failed(error: unknown) {
  if (!authenticated) {
    flash(
      error instanceof HttpError && error.status === 401
        ? 'Session expired. Sign in again.'
        : loginError(error),
      true,
    );
    return;
  }
  flash(
    error instanceof Error ? error.message : 'Request failed. Try again.',
    true,
  );
}

function login() {
  authenticated = false;
  scopeEditor = undefined;
  version++;
  dialog.close();
  notice.textContent = '';
  mountLoginView(app, skip, api, async () => {
    authenticated = true;
    shell();
    await render();
  });
}

function shell() {
  document.documentElement.lang = 'en';
  skip.textContent = 'Skip to content';
  skip.href = '#content';
  const navigation = routes
    .map(
      ([id, text]) =>
        `<a href="#${id}" data-nav="${id}">${icon(id)}<span>${text}</span></a>`,
    )
    .join('');
  app.innerHTML = `<aside class="sidebar"><a class="wordmark" href="#overview"><span class="logo" aria-hidden="true">m<span>↗</span></span><span>miniflux<span class="light"> / ai</span></span></a><div class="nav-caption">CONSOLE</div><nav aria-label="Main">${navigation}</nav><div class="sidebar-bottom"><button class="logout" data-action="logout">${icon('logout')}Sign out</button></div></aside><div class="workspace-main"><header class="topbar"><div><span class="subtle">Console</span><span class="divider">/</span><span id="breadcrumb">Overview</span></div><span class="top-tag"><span class="dot"></span>Admin</span></header><main id="content" tabindex="-1"></main></div>`;
}

async function prepareScopeEditor(ticket: number) {
  const [settings, subscriptions] = await Promise.all([
    api<Scopes>('/admin/scopes'),
    api<Subscriptions>('/admin/subscriptions').catch(() => null),
  ]);
  if (ticket !== version || !authenticated) return undefined;
  if (scopeEditor) scopeEditor.refresh(settings, subscriptions);
  else
    scopeEditor = new ScopeEditor(
      settings,
      subscriptions,
      (data) => api<Scopes>('/admin/scopes', 'PUT', data),
      () => flash('Rules saved and applied.'),
      failed,
    );
  return scopeEditor;
}

async function render() {
  if (!authenticated) return;
  const ticket = ++version,
    current = route();
  document.querySelectorAll('[data-nav]').forEach((node) => {
    const active = (node as HTMLElement).dataset.nav === current;
    node.classList.toggle('active', active);
    if (active) node.setAttribute('aria-current', 'page');
    else node.removeAttribute('aria-current');
  });
  const name = routes.find(([id]) => id === current)?.[1] ?? 'Overview';
  document.querySelector('#breadcrumb')!.textContent = name;
  document.title = `${name} · miniflux-ai`;
  const content = document.querySelector<HTMLElement>('#content')!;
  content.innerHTML = '<output class="loading">Loading…</output>';
  try {
    let html: string;
    let pageScopeEditor: ScopeEditor | undefined;
    if (current === 'model') {
      model = await api<Model>('/admin/model');
      html = renderModelView(model);
    } else if (current === 'scopes') {
      pageScopeEditor = await prepareScopeEditor(ticket);
      html = `${heading('Processing rules')}<div id="scope-editor"></div>`;
    } else if (current === 'entries')
      html = await renderEntriesView(api, entryFilter, entryCursor);
    else if (current === 'tasks')
      html = await renderTasksView(api, taskFilter, taskCursor);
    else if (current === 'system') {
      const [status, config] = await Promise.all([
        api<Status>('/admin/status'),
        api('/admin/config'),
      ]);
      html = renderSystemView(status, config);
    } else {
      const [stats, settings] = await Promise.all([
        api<Dashboard>('/admin/stats'),
        api<Model>('/admin/model'),
      ]);
      html = renderOverview(stats, settings);
    }
    if (ticket === version && authenticated) {
      content.innerHTML = html;
      pageScopeEditor?.mount(
        content.querySelector<HTMLElement>('#scope-editor')!,
      );
      bindForms();
    }
  } catch (error) {
    if (ticket === version && authenticated) {
      content.innerHTML = loadErrorView(error);
    }
  }
}

function bindForms() {
  const modelForm = document.querySelector<HTMLFormElement>('#model-form');
  if (modelForm && model)
    bindModelForm(modelForm, api, model.allow_insecure_http);
  for (const id of ['entry-filter', 'task-filter', 'model-form'])
    document.getElementById(id)?.addEventListener('submit', (event) => {
      event.preventDefault();
      const form = event.currentTarget as HTMLFormElement,
        values = new FormData(form);
      if (id === 'entry-filter') {
        entryFilter = {
          ...entryFilter,
          q: formText(values, 'q'),
          state: formText(values, 'state'),
          feature: formText(values, 'feature'),
        };
        entryCursor = null;
        void render();
      } else if (id === 'task-filter') {
        taskFilter = {
          state: formText(values, 'state'),
          type: formText(values, 'type'),
        };
        taskCursor = null;
        void render();
      } else {
        const button = form.querySelector<HTMLButtonElement>(
          'button[type=submit]',
        )!;
        button.disabled = true;
        void api<Model>(
          '/admin/model',
          'PUT',
          readModelForm(form, values, model!.revision),
        )
          .then(() => {
            form.reset();
            flash('Settings saved.');
            return render();
          })
          .catch(failed)
          .finally(() => {
            button.disabled = false;
          });
      }
    });
}

async function namedAction(target: HTMLElement) {
  switch (target.dataset.action) {
    case 'add-provider': {
      const list = document.querySelector('#provider-list')!;
      if (list.children.length >= 32)
        throw new Error('Up to 32 providers allowed.');
      list.insertAdjacentHTML(
        'beforeend',
        providerCard(undefined, model?.allow_insecure_http ?? true),
      );
      list.lastElementChild?.querySelector('input')?.focus();
      break;
    }
    case 'remove-provider':
      target.closest('[data-provider]')?.remove();
      break;
    case 'logout':
      if (
        scopeEditor?.hasUnsaved() &&
        !confirm('Discard unsaved rules and sign out?')
      )
        return;
      await api('/auth/session', 'DELETE');
      notice.textContent = '';
      login();
      break;
    case 'refresh':
      await render();
      break;
    case 'close-dialog':
      dialog.close();
      break;
  }
}

async function action(target: HTMLElement) {
  await namedAction(target);
  if (target.dataset.feed) {
    entryFilter.feed_id = target.dataset.feed;
    entryCursor = null;
    location.hash = 'entries';
  }
  if (target.dataset.action === 'clear-feed') {
    entryFilter.feed_id = '';
    entryCursor = null;
    await render();
  }
  if (target.dataset.action === 'entries-first' || target.dataset.entriesNext) {
    entryCursor = target.dataset.entriesNext
      ? Number(target.dataset.entriesNext)
      : null;
    await render();
  }
  if (target.dataset.action === 'tasks-first' || target.dataset.tasksNext) {
    taskCursor = target.dataset.tasksNext
      ? Number(target.dataset.tasksNext)
      : null;
    await render();
  }
  if (target.dataset.entry) {
    const ticket = version;
    await showEntryDialog(
      api,
      Number(target.dataset.entry),
      dialog,
      () => authenticated && ticket === version,
    );
  }
  if (
    target.dataset.requeue &&
    confirm('Retry this task? This may call a model or write to Miniflux.')
  ) {
    await api(`/admin/tasks/${target.dataset.requeue}/requeue`, 'POST');
    flash('Task queued.');
    await render();
  }
  if (
    target.dataset.reprocess &&
    confirm(
      `Regenerate ${target.dataset.feature === 'translation' ? 'translation' : 'summary'}? This calls a model and replaces the current content.`,
    )
  ) {
    const result = await api<{ outcomes: Record<string, string> }>(
      `/admin/entries/${target.dataset.reprocess}/reprocess?features=${target.dataset.feature}`,
      'POST',
    );
    flash(
      `Result: ${Object.values(result.outcomes)
        .map((s) => label(s))
        .join(', ')}`,
    );
    dialog.close();
    await render();
  }
}

document.addEventListener('click', (event) => {
  const target = (event.target as Element).closest<HTMLElement>(
    '[data-action], [data-feed], [data-requeue], [data-reprocess], [data-entry], [data-entries-next], [data-tasks-next]',
  );
  if (
    !target ||
    (target as HTMLButtonElement).disabled ||
    (target.closest('form') && (target as HTMLButtonElement).type === 'submit')
  )
    return;
  target.setAttribute('disabled', '');
  void action(target)
    .catch(failed)
    .finally(() => target.removeAttribute('disabled'));
});
skip.addEventListener('click', (event) => {
  event.preventDefault();
  app.querySelector<HTMLElement>('main')?.focus();
});
window.addEventListener('hashchange', () => {
  notice.textContent = '';
  void render();
});
window.addEventListener('beforeunload', (event) => {
  if (scopeEditor?.hasUnsaved()) event.preventDefault();
});

try {
  await api<Model>('/admin/model');
  authenticated = true;
  shell();
  await render();
} catch (error) {
  login();
  if (!(error instanceof HttpError && error.status === 401)) failed(error);
}
