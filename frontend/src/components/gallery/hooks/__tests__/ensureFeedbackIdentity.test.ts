import { describe, it, expect, vi } from 'vitest';
import { runWithFeedbackIdentity } from '../ensureFeedbackIdentity';

describe('runWithFeedbackIdentity', () => {
  it('in guest mode returns empty payload and detects identity creation/change', async () => {
    const onGuestPromptStart = vi.fn();
    const onGuestPromptEnd = vi.fn();
    const ensureIdentity = vi.fn().mockResolvedValue({ id: 7 });
    const action = vi.fn().mockReturnValue('ok');

    const result = await runWithFeedbackIdentity({
      guestIdentity: { identityMode: 'guest', identity: null, ensureIdentity },
      requireNameEmail: true,
      savedIdentity: { name: 'Ignored', email: 'ignored@example.com' },
      onGuestPromptStart,
      onGuestPromptEnd,
    }, action);

    expect(result).toBe('ok');
    expect(ensureIdentity).toHaveBeenCalledTimes(1);
    expect(onGuestPromptStart).toHaveBeenCalledTimes(1);
    expect(onGuestPromptEnd).toHaveBeenCalledTimes(1);
    expect(action).toHaveBeenCalledWith({
      proceed: true,
      mode: 'guest',
      identityChanged: true,
      payload: {},
    });
  });

  it('in guest mode skips prompt callbacks when identity already exists and reports unchanged id', async () => {
    const onGuestPromptStart = vi.fn();
    const onGuestPromptEnd = vi.fn();
    const ensureIdentity = vi.fn().mockResolvedValue({ id: 42 });
    const action = vi.fn();

    await runWithFeedbackIdentity({
      guestIdentity: { identityMode: 'guest', identity: { id: 42 }, ensureIdentity },
      onGuestPromptStart,
      onGuestPromptEnd,
    }, action);

    expect(onGuestPromptStart).not.toHaveBeenCalled();
    expect(onGuestPromptEnd).not.toHaveBeenCalled();
    expect(action).toHaveBeenCalledWith({
      proceed: true,
      mode: 'guest',
      identityChanged: false,
      payload: {},
    });
  });

  it('in guest mode aborts cleanly, fires onBlocked("cancelled") and onGuestPromptEnd', async () => {
    const onGuestPromptStart = vi.fn();
    const onGuestPromptEnd = vi.fn();
    const onBlocked = vi.fn();
    const ensureIdentity = vi.fn().mockRejectedValue(new Error('cancelled'));
    const action = vi.fn();

    const result = await runWithFeedbackIdentity({
      guestIdentity: { identityMode: 'guest', identity: null, ensureIdentity },
      onGuestPromptStart,
      onGuestPromptEnd,
      onBlocked,
    }, action);

    expect(result).toBeUndefined();
    expect(action).not.toHaveBeenCalled();
    expect(onGuestPromptStart).toHaveBeenCalledTimes(1);
    expect(onGuestPromptEnd).toHaveBeenCalledTimes(1);
    expect(onBlocked).toHaveBeenCalledWith('cancelled');
  });

  it('in simple mode executes synchronously with no microtask delay', () => {
    const order: string[] = [];
    const onPrompt = vi.fn();

    const result = runWithFeedbackIdentity({
      guestIdentity: { identityMode: 'simple', ensureIdentity: vi.fn() },
      requireNameEmail: true,
      savedIdentity: { name: 'Aoife', email: 'aoife@example.ie' },
      onPrompt,
    }, (gate) => {
      order.push('action');
      expect(gate).toEqual({
        proceed: true,
        mode: 'simple',
        identityChanged: false,
        payload: { guest_name: 'Aoife', guest_email: 'aoife@example.ie' },
      });
      return 'sync-result';
    });
    order.push('after');

    expect(result).toBe('sync-result');
    expect(onPrompt).not.toHaveBeenCalled();
    expect(order).toEqual(['action', 'after']);
  });

  it('in simple mode calls onPrompt and onBlocked("prompt") synchronously when identity is required', () => {
    const onPrompt = vi.fn();
    const onBlocked = vi.fn();
    const action = vi.fn();

    const result = runWithFeedbackIdentity({
      guestIdentity: { identityMode: 'simple', ensureIdentity: vi.fn() },
      requireNameEmail: true,
      savedIdentity: null,
      onPrompt,
      onBlocked,
    }, action);

    expect(result).toBeUndefined();
    expect(onPrompt).toHaveBeenCalledTimes(1);
    expect(onBlocked).toHaveBeenCalledWith('prompt');
    expect(action).not.toHaveBeenCalled();
  });

  it('in simple mode proceeds synchronously without prompting when no onPrompt is provided', () => {
    const action = vi.fn();
    runWithFeedbackIdentity({
      guestIdentity: null,
      requireNameEmail: true,
      savedIdentity: null,
    }, action);

    expect(action).toHaveBeenCalledWith({
      proceed: true,
      mode: 'simple',
      identityChanged: false,
      payload: {},
    });
  });

  it('propagates synchronous throws in simple mode and rejections in guest mode', async () => {
    expect(() => runWithFeedbackIdentity({
      guestIdentity: { identityMode: 'simple', ensureIdentity: vi.fn() },
    }, () => {
      throw new Error('sync boom');
    })).toThrow('sync boom');

    await expect(runWithFeedbackIdentity({
      guestIdentity: { identityMode: 'guest', identity: { id: 1 }, ensureIdentity: vi.fn().mockResolvedValue({ id: 1 }) },
    }, async () => {
      throw new Error('async boom');
    })).rejects.toThrow('async boom');
  });
});
