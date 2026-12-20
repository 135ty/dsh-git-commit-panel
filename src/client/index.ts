/**
 * dsh-git-commit-panel browser half.
 *
 * One registration into the built-in session panel's section list
 * (`conversation.session.panel.section`). The commit summary row and its inline form
 * live inside the panel — below 环境 and dsh-context's 上下文 — and follow the
 * workspace of the Session whose Chat view hosts that panel.
 *
 * All git and model work goes through this package's own host half over
 * `/git-commit/*`; the browser never shells out and never imports another
 * plugin's runtime values.
 *
 * @module dsh-git-commit-panel/client
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis';
// Type-only: installs ctx.slots (the renderer owns the slot registry).
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client';
// Type-only: installs ctx.locale and the renderer's locale face contract.
import type {} from '@deepseek-ai/dsh-client-locale/client';
// Type-only: installs the session standard seats and the `useSessions` hook.
import type {} from '@deepseek-ai/dsh-client-ui-session/client';
import { GitCommitApi } from './api.ts';
import { en, NS, zh, type GitCommitPanelKey } from './locales.ts';
import { Panel, type PanelProps } from './Panel.tsx';

export type { GitCommitPanelKey } from './locales.ts';
export type { PanelProps } from './Panel.tsx';
export { Panel } from './Panel.tsx';
export { GitCommitApi, ROUTE_PREFIX } from './api.ts';

/** The built-in session panel's custom-section slot. */
const SLOT = 'conversation.session.panel.section';

/** Section id in the panel's persisted section order. */
const SECTION_ID = 'git-commit-panel';

/**
 * Sort after the built-in activity sections (子智能体 200, 后台任务 300,
 * 自动电脑操作 400): the commit section is the bottom of the panel by default.
 * A reader's dragged order still wins over this default.
 */
const SECTION_ORDER = 1000;

/**
 * `conversation.session.panel.section` comes from DSH 0.3's session panel,
 * newer than the 0.2.1-rc.2 type packages this repo still compiles against.
 * Declare the slice of its contract this plugin consumes so `ctx.slots.inject`
 * and the list registration below stay type-checked; DSH's own declaration
 * merges with this one once the dev dependencies move to 0.3.
 */
declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    'conversation.session.panel.section': {
      kind: 'list';
      scope: 'session';
      owner: {
        /** Docked beside the transcript, or floating over it. */
        presentation: 'docked' | 'overlay';
        /** Close the overlay presentation; no effect while docked. */
        dismissOverlay: () => void;
      };
    };
  }

  interface LocaleNamespaceMap {
    /** The commit section's copy. */
    gitCommitPanel: GitCommitPanelKey;
  }
}

/** Services this half needs: the slot registry and the dictionary registry. */
export const inject = ['slots', 'locale'];

/**
 * Client plugin body: register the commit section into the session panel's
 * section list. The panel owns the section chrome (title, collapse, drag
 * order); this entry owns the summary row and its inline commit form.
 * @param ctx - client root context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'dsh-git-commit-panel: dictionaries');

  const git = new GitCommitApi();
  const label = ctx.locale.bind(NS);

  ctx.slots.inject(SLOT, () => {
    const entry = {
      name: SLOT,
      id: SECTION_ID,
      order: SECTION_ORDER,
      locale: NS,
      label: () => label('sectionTitle'),
    } as unknown as Parameters<typeof ctx.slots.register>[0];
    const component = ((props: PanelProps) => Panel({ ...props, git })) as unknown as Parameters<
      typeof ctx.slots.register
    >[1];
    return ctx.slots.register(entry, component);
  });
}
