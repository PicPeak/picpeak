import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import '../../../../i18n/config';
import { ConfirmDialogProvider } from '../../../../components/common';
import { contractsService, type ContractBlock } from '../../../../services/contracts.service';
import { BlockLibraryPage } from '../BlockLibraryPage';

afterEach(() => { vi.restoreAllMocks(); });

it('only offers contract languages with a stored body and sends valid field names', async () => {
  const block = {
    id: 1, section: 'basics', name: 'Terms', slug: 'terms', isActive: true,
    bodyText: 'Terms', bodyTextDe: 'Bedingungen',
  } as ContractBlock;
  vi.spyOn(contractsService, 'listBlocks').mockResolvedValue({ blocks: [block] });
  const save = vi.spyOn(contractsService, 'updateBlock').mockResolvedValue({ block });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ConfirmDialogProvider><BlockLibraryPage /></ConfirmDialogProvider>
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByText('Deutsch'));
  expect(screen.getByText('2/7')).toBeInTheDocument();
  for (const name of ['العربية', 'Español', 'Slovenščina']) {
    expect(screen.queryByText(name)).not.toBeInTheDocument();
  }
  fireEvent.change(screen.getByDisplayValue('Bedingungen'), { target: { value: 'Neu' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(save).toHaveBeenCalledWith(1, expect.objectContaining({
    bodyText: 'Terms', bodyTextDe: 'Neu', bodyTextPl: null,
  })));
  expect(save.mock.calls[0][1]).not.toHaveProperty('undefined');
});
