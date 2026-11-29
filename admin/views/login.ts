import { loginError, type ApiRequest } from '../api.js';
import { icon } from '../ui.js';

export function mountLoginView(
  app: HTMLElement,
  skip: HTMLAnchorElement,
  api: ApiRequest,
  onSignedIn: () => Promise<void>,
): void {
  document.documentElement.lang = 'en';
  document.title = 'Sign in · miniflux-ai';
  skip.textContent = 'Skip to content';
  skip.href = '#login-content';
  app.innerHTML = `<main id="login-content" class="login-wrap" tabindex="-1"><section class="login-panel"><div class="wordmark"><span class="logo" aria-hidden="true">m<span>↗</span></span><span>miniflux<span class="light"> / ai</span></span></div><h1>Sign in</h1><form id="login-form"><label>Admin token<input name="token" type="password" required autocomplete="current-password" placeholder="Enter your token" aria-describedby="login-error" maxlength="4096" /></label><p class="form-error" role="alert" id="login-error"></p><button class="primary" type="submit">Sign in ${icon('arrow')}</button></form></section></main>`;
  app
    .querySelector<HTMLFormElement>('form')!
    .addEventListener('submit', (event) => {
      event.preventDefault();
      const form = event.currentTarget as HTMLFormElement;
      const button = form.querySelector('button')!;
      button.disabled = true;
      const token = new FormData(form).get('token');
      void api('/auth/session', 'POST', { token })
        .then(() => {
          form.reset();
          return onSignedIn();
        })
        .catch((error: unknown) => {
          const target = document.querySelector('#login-error');
          if (target) target.textContent = loginError(error);
        })
        .finally(() => {
          button.disabled = false;
        });
    });
}
