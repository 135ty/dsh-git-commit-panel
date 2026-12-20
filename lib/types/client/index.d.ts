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
import { type GitCommitPanelKey } from './locales.ts';
export type { GitCommitPanelKey } from './locales.ts';
export type { PanelProps } from './Panel.tsx';
export { Panel } from './Panel.tsx';
export { GitCommitApi, ROUTE_PREFIX } from './api.ts';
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
export declare const inject: string[];
/**
 * Client plugin body: register the commit section into the session panel's
 * section list. The panel owns the section chrome (title, collapse, drag
 * order); this entry owns the summary row and its inline commit form.
 * @param ctx - client root context.
 */
export declare function apply(ctx: ClientContext): void;
