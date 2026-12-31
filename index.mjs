import { settings, credentials, listModels, PLUGIN_ICON } from './lib/backend.mjs';
import { ensureBackend, localBackend } from './lib/native.mjs';
import { ensureProxy, requireLoginBackend } from './lib/setup.mjs';
import { usage } from './lib/usage.mjs';
import { isContainerEnv } from './lib/proc.mjs';
import { t } from './lib/i18n.mjs';
import { managedBackend, forwardManaged } from './lib/web-forward.mjs';
import { enhancedFetch } from './lib/web-tool-enhance.mjs';
import { retiredTask, retiredTaskError, createAuthMethods } from './lib/web-auth.mjs';

const ID = 'gemini-web';

export const GeminiWebPlugin = async (_input, options = {}) => {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    settings(options);
  }
  const { studio: _studio, studioEnabled: _studioEnabled, webToolEnhancement = true, webToolDiagnostics = false,
    webToolSimulation = true, gwm = false, ...webOptions } = options;
  if (![webToolEnhancement, webToolDiagnostics, webToolSimulation, gwm].every(v => typeof v === 'boolean')) {
    throw new Error('webToolEnhancement, webToolSimulation, webToolDiagnostics and gwm must be boolean');
  }
  const opts = settings(webOptions);
  // The original package may still own the shared backend. This fork never
  // registers an uninstall watcher that could delete its data or binaries.
  const inContainer = isContainerEnv();

  // Bring a backend set up earlier back after Magpie or the computer restarts. Not awaited:
  // requests that arrive first start it themselves through forwardManaged.
  if (!gwm && localBackend()) {
    ensureBackend({ proxy: opts.proxy })
      .then(async local => {
        if (!opts.proxy) return;
        await requireLoginBackend(local);
        await ensureProxy(local, opts.proxy);
      })
      .catch(err => console.error(`[gemini-web] could not start the local backend: ${err.message}`));
  }

  return {
    config: async cfg => {
      cfg.provider ??= {};
      cfg.provider[ID] ??= { name: 'Gemini Web Tools', npm: '@ai-sdk/openai-compatible', api: opts.baseURL, models: {} };
    },
    auth: {
      provider: ID,
      icon: PLUGIN_ICON,
      // Two at once per sign-in, as a person with two Gemini tabs: an agent's first turn and
      // the session title it asks for alongside no longer wait one behind the other, which
      // Gemini Web can take minutes to answer (#33). The backend still caps each way out to
      // Google (per-IP limits), and Magpie's own setting on the provider goes over this.
      maxConcurrency: 2,
      methods: createAuthMethods({ input: _input, opts, inContainer }).filter(m => !gwm || m.type === 'api'),
      async loader(getAuth) {
        const auth = await getAuth();
        if (retiredTask(auth)) throw retiredTaskError();
        if (auth?.type !== 'api') return {};
        const c = credentials(auth, opts);
        return {
          apiKey: c.key,
          baseURL: c.baseURL,
          // Gemini Web allows 10 attachments, and a signed-in prompt over max_prompt_bytes is
          // uploaded as message.txt, which takes one of those slots. AI Studio calls forward()
          // without this flag.
          fetch: (input, init) => enhancedFetch(input, init,
            (url, request) => forwardManaged(url, request, getAuth, { ...opts, maxImages: 'auto', gwm }),
            { ...opts, webToolEnhancement, webToolDiagnostics, webToolSimulation, gwm })
        };
      },
      // Magpie's usage card: the 5-hour and weekly limits of each Google account in the local
      // backend's pool, as gemini.google.com/usage shows them. A backend this plugin doesn't
      // manage keeps its accounts out of reach. No read marks the sign-in: the Magpie key
      // belongs to the backend, not to Google.
      async usage(getAuth) {
        const auth = await getAuth();
        if (auth?.type !== 'api') return { error: t('Gemini Web is not signed in yet', 'Gemini Web 还没有登录'), windows: [], signIn: 'kept' };
        if (retiredTask(auth)) return { error: retiredTaskError().message, windows: [], signIn: 'expired' };
        let c;
        try {
          c = credentials(auth, opts);
        } catch (err) {
          return { error: err.message, windows: [], signIn: 'kept' };
        }
        if (!managedBackend(c.baseURL, c.key)) {
          return { error: t(
            'Usage can only be read from the local backend this plugin manages (an existing backend connection cannot be read).',
            '只能读取插件自己管理的本地后端的额度（连接已有后端时读不到）'
          ), windows: [], signIn: 'kept' };
        }
        const { account, email, authuser } = auth.metadata || {};
        return { ...(await usage(Number.isInteger(account) ? { account, email, authuser } : {})), signIn: 'kept' };
      }
    },
    provider: {
      id: ID,
      async models(provider, { auth } = {}) {
        if (auth?.type !== 'api') return provider.models;
        if (retiredTask(auth)) throw retiredTaskError();
        const c = credentials(auth, opts);
        try {
          return await listModels(c, opts);
        } catch (err) {
          if (gwm || !err.unreachable || !managedBackend(c.baseURL, c.key)) throw err;
          await ensureBackend({ proxy: opts.proxy });
          return listModels(c, opts);
        }
      }
    }
  };
};

// Magpie discovers each exported factory separately. Load Studio lazily so
// a Web-only setup can keep using the upstream service without starting it.
export async function AIStudioPlugin(input, options = {}) {
  if (options.studioEnabled !== undefined && typeof options.studioEnabled !== 'boolean') {
    throw new Error('studioEnabled must be a boolean');
  }
  if (options.studioEnabled === false) return {};
  const { AIStudioPlugin: studio } = await import('./lib/studio.mjs');
  return studio(input, { studio: options.studio });
}

export default GeminiWebPlugin;
