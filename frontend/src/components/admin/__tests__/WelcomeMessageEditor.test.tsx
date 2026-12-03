/**
 * The welcome message editor names the Markdown it supports and previews
 * the message the way the gallery renders it (issue 2701).
 */
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, fallback?: unknown) => (typeof fallback === 'string' ? fallback : key) }),
}));

import { WelcomeMessageEditor } from '../WelcomeMessageEditor';

const Harness = ({ initial = '' }: { initial?: string }) => {
  const [value, setValue] = useState(initial);
  return <WelcomeMessageEditor value={value} onChange={setValue} />;
};

const preview = () => screen.getByTestId('welcome-preview');

describe('WelcomeMessageEditor', () => {
  it('names the supported Markdown under the field', () => {
    render(<Harness />);
    expect(screen.getByText(/\*\*bold\*\*, \*italic\*, \[link text\]\(https:\/\/…\)/)).toBeInTheDocument();
  });

  it('caps the field at 10,000 characters as a person counts them, as the server does', () => {
    render(<Harness />);
    const field = screen.getByRole('textbox') as HTMLTextAreaElement;
    // No native maxlength: it counts UTF-16 units and would stop at 5,000 emoji.
    expect(field).not.toHaveAttribute('maxLength');
    fireEvent.change(field, { target: { value: '\u{1F600}'.repeat(10000) } });
    expect(Array.from(field.value)).toHaveLength(10000);
    fireEvent.change(field, { target: { value: '\u{1F600}'.repeat(10001) } });
    expect(Array.from(field.value)).toHaveLength(10000);
  });

  it('previews lists, bold and links live, as the gallery shows them', () => {
    render(<Harness />);
    fireEvent.change(screen.getByRole('textbox'), {
      target: { value: 'Rules:\n- **private** use\n- see [our site](https://example.com)' },
    });
    expect(preview().querySelectorAll('ul li')).toHaveLength(2);
    expect(preview().querySelector('strong')?.textContent).toBe('private');
    const link = preview().querySelector('a') as HTMLAnchorElement;
    expect(link.getAttribute('href')).toBe('https://example.com');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer nofollow');
    expect(preview().closest('.text-center')).not.toBeNull();
  });

  it('previews a plain message with its line breaks and raw HTML as text', () => {
    render(<Harness initial={'Hello\nWelcome <img src=x onerror=alert(1)>\n[x](javascript:alert(1))'} />);
    expect(preview().querySelector('img, script')).toBeNull();
    expect(preview().querySelector('a')).toBeNull();
    expect(preview().querySelector('p')?.innerHTML)
      .toBe('Hello<br>Welcome &lt;img src=x onerror=alert(1)&gt;<br>[x](javascript:alert(1))');
  });
});
