/**
 * The landing editor's draft model: a field the admin changed (draft differs
 * from the last server value) is never overwritten by a refetch; untouched
 * fields follow the server; a save reconciles from what was stored.
 */
import { describe, expect, it } from 'vitest';
import { changedValues, dirtyFields, discardDraft, editDraft, hydrateDraft, INITIAL_LANDING, resetDraft, savedDraft } from '../landingDraft';

const server = { enabled: true, html: '<h1>One</h1>', css: '.one{}' };
const loaded = hydrateDraft(INITIAL_LANDING, server);

describe('landing draft', () => {
  it('first hydration fills the draft and is clean', () => {
    expect(loaded.draft).toEqual(server);
    expect(dirtyFields(loaded)).toEqual([]);
  });

  it('a refetch keeps changed fields and updates untouched ones', () => {
    const edited = editDraft(loaded, 'html', '<h1>Mine</h1>');
    const refetched = hydrateDraft(edited, { enabled: false, html: '<h1>Theirs</h1>', css: '.theirs{}' });
    expect(refetched.draft).toEqual({ enabled: false, html: '<h1>Mine</h1>', css: '.theirs{}' });
    expect(dirtyFields(refetched)).toEqual(['html']);
  });

  it('a save takes the stored values for the fields still holding what was sent', () => {
    const sent = { enabled: true, html: '  <h1>Two</h1>  ', css: '.one{}' };
    const typedAfter = editDraft(editDraft(loaded, 'html', sent.html), 'css', '.later{}');
    const saved = savedDraft(typedAfter, sent, { ...sent, html: '<h1>Two</h1>' });
    expect(saved.draft).toEqual({ enabled: true, html: '<h1>Two</h1>', css: '.later{}' });
    expect(dirtyFields(saved)).toEqual(['css']);
  });

  it('a save the server normalises back to the stored value reads clean at once', () => {
    const sent = { ...server, html: `${server.html}   ` };
    const saved = savedDraft(editDraft(loaded, 'html', sent.html), sent, server);
    expect(dirtyFields(saved)).toEqual([]);
    expect(saved.draft).toEqual(server);
  });

  it('a reset takes the template for the fields unchanged since it started', () => {
    const atStart = editDraft(loaded, 'css', '.mine{}');
    const typedDuring = editDraft(atStart, 'html', '<h1>Typed during reset</h1>');
    const reset = resetDraft(typedDuring, atStart.draft, { html: '<h1>Default</h1>', css: '' });
    expect(reset.server).toEqual({ enabled: true, html: '<h1>Default</h1>', css: '' });
    // css was unchanged during the reset: it takes the template; html was typed: it stays.
    expect(reset.draft).toEqual({ enabled: true, html: '<h1>Typed during reset</h1>', css: '' });
    expect(dirtyFields(reset)).toEqual(['html']);
  });

  it('a save sends only the changed fields', () => {
    expect(changedValues(loaded)).toEqual({});
    expect(changedValues(editDraft(loaded, 'html', '<h1>Mine</h1>'))).toEqual({ html: '<h1>Mine</h1>' });
  });

  it('discard goes back to the server values', () => {
    expect(discardDraft(editDraft(loaded, 'css', '.x{}')).draft).toEqual(server);
  });
});
