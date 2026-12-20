import type { ReactElement } from 'react';
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots';
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client';
import type { SnapshotSelectorHook } from '@deepseek-ai/dsh-client-ui-slots';
import type { GitCommitApi } from './api.ts';
/** Props of one registered session-panel section: locale + session seats + wire client. */
export interface PanelProps extends PropsLocale<'gitCommitPanel'> {
    /** Wire client for the host's `/git-commit/*` routes. */
    git: GitCommitApi;
    /** Session whose panel hosts this section (session-scope standard prop). */
    sessionId: string;
    /** Selector hook over the client session list (global standard seat). */
    useSessions: SnapshotSelectorHook<SessionListState>;
}
/**
 * One occurrence of the commit section.
 * @param props - composed slot props (locale seat + session standard seats + wire client).
 * @returns the summary row/form while the session's workspace has changes, otherwise nothing.
 */
export declare function Panel(props: PanelProps): ReactElement | null;
