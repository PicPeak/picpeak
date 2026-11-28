/**
 * The route of the photo editor's second display (issue 2619), mounted
 * under /admin beside the admin's layout: the picture alone, without the
 * admin's chrome, behind the editor's own gates.
 */
import React, { Suspense, lazy } from 'react';
import { Navigate, Outlet, Route } from 'react-router-dom';
import { RequireFeature } from '../../components/admin/RequireFeature';
import { RequirePermission } from '../../components/admin/RequirePermission';
import { useAdminAuth } from '../../contexts/AdminAuthContext';
import { FeatureFlagsProvider } from '../../contexts/FeatureFlagsContext';

// With the editor's own code, which neither the admin nor the gallery bundle carries.
const DisplayWindow = lazy(() => import('./DisplayWindow'));

/**
 * What AdminLayout asks before it shows a page, without the layout: a
 * signed-in admin, and only then the feature flags (their request needs
 * the session).
 */
const SignedIn: React.FC = () => {
  const { isAuthenticated, isLoading } = useAdminAuth();
  if (isLoading) return null;
  if (!isAuthenticated) return <Navigate to="/admin/login" replace />;
  return <FeatureFlagsProvider><Outlet /></FeatureFlagsProvider>;
};

export const displayRoute = (
  <Route element={<SignedIn />}>
    <Route element={<RequireFeature flag="photoEditor" />}>
      <Route element={<RequirePermission permission="photos.edit" />}>
        <Route path="photo-editor/display" element={<Suspense fallback={null}><DisplayWindow /></Suspense>} />
      </Route>
    </Route>
  </Route>
);
