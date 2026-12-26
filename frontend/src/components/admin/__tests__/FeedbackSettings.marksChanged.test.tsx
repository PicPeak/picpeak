import React, { useState } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { FeedbackSettings } from '../FeedbackSettings';

vi.mock('react-i18next', async () => {
  const actual = await vi.importActual<typeof import('react-i18next')>('react-i18next');
  return {
    ...actual,
    useTranslation: () => ({
      t: (_key: string, fallback?: unknown) => (typeof fallback === 'string' ? fallback : _key),
      i18n: { language: 'en' },
    }),
  };
});

const baseSettings = {
  feedback_enabled: true,
  allow_ratings: true,
  allow_likes: true,
  allow_comments: true,
  allow_favorites: true,
  allow_reactions: true,
  allow_color_labels: false,
  require_name_email: false,
  moderate_comments: false,
  show_feedback_to_guests: true,
  notify_marks_changed: false,
  notify_marks_delay_seconds: 120,
};

describe('FeedbackSettings marks-changed notification', () => {
  it('hides delay input until notify_marks_changed is checked and converts minutes to seconds', async () => {
    const onChange = vi.fn();
    function Harness() {
      const [value, setValue] = useState(baseSettings);
      return (
        <FeedbackSettings
          settings={value}
          onChange={(next) => {
            setValue(next as typeof baseSettings);
            onChange(next);
          }}
        />
      );
    }

    render(<Harness />);

    expect(screen.queryByLabelText('Notification delay (minutes)')).toBeNull();

    await userEvent.click(screen.getByRole('checkbox', { name: /Email studio when guest marks change/i }));
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ notify_marks_changed: true }));

    const input = screen.getByLabelText('Notification delay (minutes)') as HTMLInputElement;
    expect(input.value).toBe('2');

    await userEvent.clear(input);
    await userEvent.type(input, '10');
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ notify_marks_delay_seconds: 600 }));
  });
});
