export interface FeedbackIdentity {
  name: string;
  email: string;
}

export interface FeedbackIdentityGuestContext {
  identityMode: 'simple' | 'guest';
  identity?: { id?: number | string | null } | null;
  ensureIdentity: () => Promise<{ id?: number | string | null } | void | undefined>;
}

export type FeedbackIdentityProceedResult =
  | {
      proceed: true;
      mode: 'guest';
      /** True when ensureIdentity() created or switched the guest identity. */
      identityChanged: boolean;
      /** Empty in guest mode: the server reads name/email from the guest token. */
      payload: Record<string, never>;
    }
  | {
      proceed: true;
      mode: 'simple';
      identityChanged: false;
      /** { guest_name, guest_email } when savedIdentity is present, otherwise {}. */
      payload: { guest_name?: string; guest_email?: string };
    };

export type FeedbackIdentityGateResult = { proceed: false } | FeedbackIdentityProceedResult;

export interface FeedbackIdentityGateOptions {
  guestIdentity: FeedbackIdentityGuestContext | null | undefined;
  requireNameEmail?: boolean;
  savedIdentity?: FeedbackIdentity | null;
  /**
   * Called in simple mode when `requireNameEmail` is set and `savedIdentity`
   * is missing. Omitted = proceed without prompting (matching PhotoCard's
   * `identityMode === 'self' || onRequireIdentity` behaviour).
   */
  onPrompt?: () => void;
  /** Called in guest mode only when ensureIdentity() must open the registration prompt. */
  onGuestPromptStart?: () => void;
  /** Called in finally after onGuestPromptStart (whether resolved or cancelled). */
  onGuestPromptEnd?: () => void;
  /** Called when the gate does not proceed (guest cancel or simple prompt). */
  onBlocked?: (reason: 'cancelled' | 'prompt') => void;
}

async function resolveGuestFeedbackIdentity(
  guestIdentity: FeedbackIdentityGuestContext,
  options: Pick<FeedbackIdentityGateOptions, 'onGuestPromptStart' | 'onGuestPromptEnd' | 'onBlocked'>
): Promise<FeedbackIdentityGateResult> {
  const identityBefore = guestIdentity.identity?.id ?? null;
  const prompts = !guestIdentity.identity;
  if (prompts) options.onGuestPromptStart?.();
  let ensured;
  try {
    ensured = await guestIdentity.ensureIdentity();
  } catch {
    options.onBlocked?.('cancelled');
    return { proceed: false };
  } finally {
    if (prompts) options.onGuestPromptEnd?.();
  }
  const afterId = (ensured as { id?: number | string | null } | undefined)?.id ?? null;
  return {
    proceed: true,
    mode: 'guest',
    identityChanged: afterId !== identityBefore,
    payload: {},
  };
}

function resolveSimpleFeedbackIdentity(
  options: Pick<FeedbackIdentityGateOptions, 'requireNameEmail' | 'savedIdentity' | 'onPrompt' | 'onBlocked'>
): FeedbackIdentityGateResult {
  if (options.requireNameEmail && !options.savedIdentity && options.onPrompt) {
    options.onPrompt();
    options.onBlocked?.('prompt');
    return { proceed: false };
  }
  return {
    proceed: true,
    mode: 'simple',
    identityChanged: false,
    payload: options.savedIdentity
      ? { guest_name: options.savedIdentity.name, guest_email: options.savedIdentity.email }
      : {},
  };
}

/**
 * Shared identity gate before gallery feedback writes.
 *
 * Keeps each caller's own `savedIdentity` state (and prompt modal / pending
 * action), while centralising the guest-mode vs simple-mode branching.
 *
 * **Ordering guarantee:** simple mode runs `action` **synchronously** on the
 * caller's stack (no extra microtask tick), so synchronous state captures like
 * `getGuestIdentity(slug)` and in-flight guards (`ratingPendingRef`) run at the
 * exact moment of the click. Guest mode awaits `guestIdentity.ensureIdentity()`.
 */
export function runWithFeedbackIdentity<T>(
  options: FeedbackIdentityGateOptions,
  action: (gate: FeedbackIdentityProceedResult) => T | Promise<T>
): T | Promise<T | undefined> | undefined {
  if (options.guestIdentity?.identityMode === 'guest') {
    return (async () => {
      const gate = await resolveGuestFeedbackIdentity(options.guestIdentity!, options);
      if (!gate.proceed) return undefined;
      return await action(gate);
    })();
  }
  const gate = resolveSimpleFeedbackIdentity(options);
  if (!gate.proceed) return undefined;
  return action(gate);
}
