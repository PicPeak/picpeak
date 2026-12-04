/**
 * The second display's route (issue 2619) stands behind the editor's own
 * gates: a signed-in admin, the photo editor switched on, and photos.edit.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

const who = vi.hoisted(() => ({ auth: { isAuthenticated: true, isLoading: false }, flags: { photoEditor: true }, permissions: ['photos.edit'], flagsMounted: 0 }));

vi.mock('../../../contexts/AdminAuthContext', () => ({ useAdminAuth: () => who.auth }));
vi.mock('../../../contexts/FeatureFlagsContext', () => ({
  FeatureFlagsProvider: ({ children }: { children: React.ReactNode }) => { who.flagsMounted += 1; return <>{children}</>; },
  useFeatureFlags: () => ({ flags: who.flags, isLoading: false }),
}));
vi.mock('../../../contexts/PermissionsContext', () => ({
  usePermissions: () => ({ isLoading: false, hasAnyPermission: (wanted: string[]) => wanted.some((one) => who.permissions.includes(one)) }),
}));
vi.mock('../DisplayWindow', () => ({ default: () => <p>the display</p> }));

import { displayRoute } from '../displayRoute';

const open = () => render(
  <MemoryRouter initialEntries={['/admin/photo-editor/display?session=s1']}>
    <Routes>
      <Route path="/admin">
        {displayRoute}
        <Route path="login" element={<p>the login</p>} />
        <Route path="dashboard" element={<p>the dashboard</p>} />
      </Route>
    </Routes>
  </MemoryRouter>,
);

beforeEach(() => {
  Object.assign(who, { auth: { isAuthenticated: true, isLoading: false }, flags: { photoEditor: true }, permissions: ['photos.edit'], flagsMounted: 0 });
});

describe('the display route', () => {
  it('shows the display to an admin who may edit photos, with the editor switched on', async () => {
    open();
    expect(await screen.findByText('the display')).toBeInTheDocument();
  });

  it('sends a visitor who is not signed in to the login, and asks for no flags before', () => {
    who.auth = { isAuthenticated: false, isLoading: false };
    open();
    expect(screen.getByText('the login')).toBeInTheDocument();
    expect(who.flagsMounted).toBe(0);
  });

  it('shows nothing while the session is being looked up', () => {
    who.auth = { isAuthenticated: false, isLoading: true };
    const view = open();
    expect(view.container).toBeEmptyDOMElement();
  });

  it('is closed while the photo editor is switched off', () => {
    who.flags = { photoEditor: false };
    open();
    expect(screen.getByText('the dashboard')).toBeInTheDocument();
  });

  it('is closed to a role without photos.edit', () => {
    who.permissions = ['photos.view'];
    open();
    expect(screen.getByText('the dashboard')).toBeInTheDocument();
  });
});
