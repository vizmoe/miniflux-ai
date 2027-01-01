import './style.css';
import { createApiClient, HttpError, loginError } from './api.js';
import { bindModelForm } from './model-actions.js';
import { ScopeEditor } from './scopes.js';
import type {
  Dashboard,
  EntryList,
  Model,
  Scopes,
  Status,
  Subscriptions,
  Task,
} from './types.js';
import { formText, heading, icon, label, loadErrorView } from './ui.js';
import { showEntryDialog, type EntryFilter } from './views/entries.js';
import { mountLoginView } from './views/login.js';
import { providerCard, readModelForm, renderModelView } from './views/model.js';
import { renderOverview } from './views/overview.js';

const app = document.querySelector<HTMLDivElement>('#app')!;
const dialog = document.querySelector<HTMLDialogElement>('#details')!;
const notice = document.querySelector<HTMLOutputElement>('#notice')!;
const skip = document.querySelector<HTMLAnchorElement>('.skip')!;

const routes = [
  ['overview', 'Overview'],
  ['model', 'Models'],
  ['scopes', 'Rules'],
] as const;
type RouteId = (typeof routes)[number][0];
const routeIds = new Set<string>(routes.map(([id]) => id));
const isRoute = (value: unknown): value is RouteId =>
  typeof value === 'string' && routeIds.has(value);

function readInitialRoute(): RouteId {
  const fromHash = location.hash.slice(1).split('?')[0];
  if (isRoute(fromHash)) return fromHash;
  const fromState = (history.state as { route?: unknown } | null)?.route;
  if (isRoute(fromState)) return fromState;
  return 'overview';
}

let currentRoute: RouteId = readInitialRoute();
history.replaceState({ route: currentRoute }, '', location.pathname);

let authenticated = false,
  authRequired = true,
  version = 0;
let model: Model | undefined;
let scopeEditor: ScopeEditor | undefined;
let entryCursor: number | null = null;
let entryFilter: EntryFilter = {
  q: '',
  state: '',
  feature: 'translation',
};

const route = (): RouteId => currentRoute;

function navigate(next: RouteId) {
  notice.textContent = '';
  if (next !== currentRoute) {
    currentRoute = next;
    history.pushState({ route: next }, '', location.pathname);
  }
  void render();
}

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
    authRequired = true;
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
        `<a href="/" data-nav="${id}" data-route="${id}">${icon(id)}<span>${text}</span></a>`,
    )
    .join('');
  const signOut = authRequired
    ? `<button type="button" class="logout" data-action="logout">${icon('logout')}Sign out</button>`
    : '';
  app.innerHTML = `<header class="site-header"><div class="site-header-inner"><a class="wordmark" href="/" data-route="overview"><span class="logo" aria-hidden="true">m</span><span>miniflux<span class="light">/ai</span></span></a><nav aria-label="Main">${navigation}</nav>${signOut}</div></header><main id="content" tabindex="-1"></main>`;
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

function entryQuery(): URLSearchParams {
  const query = new URLSearchParams({
    limit: '20',
    feature: entryFilter.feature,
  });
  if (entryFilter.q) query.set('q', entryFilter.q);
  if (entryFilter.state) query.set('state', entryFilter.state);
  if (entryCursor) query.set('before_id', String(entryCursor));
  return query;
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
      html = `${heading('Rules')}<div id="scope-editor"></div>`;
    } else {
      const [stats, settings, status, entries, tasks] = await Promise.all([
        api<Dashboard>('/admin/stats'),
        api<Model>('/admin/model'),
        api<Status>('/admin/status'),
        api<EntryList>(`/admin/entries?${entryQuery()}`),
        api<{ tasks: Task[] }>(
          '/admin/tasks?state=dead&actionable=true&limit=20',
        ),
      ]);
      html = renderOverview({
        stats,
        model: settings,
        status,
        entries,
        failedTasks: tasks.tasks,
        filter: entryFilter,
        cursor: entryCursor,
      });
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
  for (const id of ['entry-filter', 'model-form'])
    document.getElementById(id)?.addEventListener('submit', (event) => {
      event.preventDefault();
      const form = event.currentTarget as HTMLFormElement,
        values = new FormData(form);
      if (id === 'entry-filter') {
        entryFilter = {
          q: formText(values, 'q'),
          state: formText(values, 'state'),
          feature: formText(values, 'feature'),
        };
        entryCursor = null;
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
    case 'clear-entry-filter':
      entryFilter = { ...entryFilter, q: '', state: '' };
      entryCursor = null;
      await render();
      break;
    case 'requeue-all': {
      const count = Number(target.dataset.count ?? 0);
      const message =
        count === 1
          ? 'Retry this failed task? This may call a model or write to Miniflux.'
          : `Retry all ${count} failed tasks? This may call a model or write to Miniflux.`;
      if (!confirm(message)) return;
      const result = await api<{ requeued: number }>(
        '/admin/tasks/requeue-failed',
        'POST',
      );
      flash(
        result.requeued === 1
          ? '1 task queued.'
          : `${result.requeued} tasks queued.`,
      );
      await render();
      break;
    }
    case 'logout':
      if (
        scopeEditor?.hasUnsaved() &&
        !confirm('Discard unsaved rules and sign out?')
      )
        return;
      await api('/auth/session', 'DELETE');
      notice.textContent = '';
      currentRoute = 'overview';
      history.replaceState({ route: currentRoute }, '', location.pathname);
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
  if (target.dataset.action === 'entries-first' || target.dataset.entriesNext) {
    entryCursor = target.dataset.entriesNext
      ? Number(target.dataset.entriesNext)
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
  const navLink = (event.target as Element).closest<HTMLAnchorElement>(
    '[data-route]',
  );
  if (navLink) {
    if (
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey ||
      event.button !== 0
    )
      return;
    event.preventDefault();
    const targetRoute = navLink.dataset.route;
    if (isRoute(targetRoute)) navigate(targetRoute);
    return;
  }
  const target = (event.target as Element).closest<HTMLElement>(
    '[data-action], [data-requeue], [data-reprocess], [data-entry], [data-entries-next]',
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
window.addEventListener('popstate', (event) => {
  const next = (event.state as { route?: unknown } | null)?.route;
  currentRoute = isRoute(next) ? next : 'overview';
  notice.textContent = '';
  void render();
});
window.addEventListener('hashchange', () => {
  const next = location.hash.slice(1).split('?')[0];
  if (isRoute(next)) currentRoute = next;
  history.replaceState({ route: currentRoute }, '', location.pathname);
  notice.textContent = '';
  void render();
});
window.addEventListener('beforeunload', (event) => {
  if (scopeEditor?.hasUnsaved()) event.preventDefault();
});

try {
  const initial = await api<Model>('/admin/model');
  authRequired = initial.auth_required;
  authenticated = true;
  shell();
  await render();
} catch (error) {
  authRequired = true;
  login();
  if (!(error instanceof HttpError && error.status === 401)) failed(error);
}
