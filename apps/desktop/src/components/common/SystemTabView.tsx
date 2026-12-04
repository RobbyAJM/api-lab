import React from 'react';
import type { SystemTabId } from '../../utils/systemTabs';
import { EnvironmentsView } from '../environments/EnvironmentsView';
import { SettingsView } from '../settings/SettingsView';
import { WorkspacesView } from '../workspaces/WorkspacesView';

/** Renders the body of a singleton system tab in the main workbench area. */
export const SystemTabView: React.FC<{ id: SystemTabId }> = ({ id }) => {
  switch (id) {
    case 'environments':
      return <EnvironmentsView />;
    case 'settings':
      return <SettingsView />;
    case 'workspaces':
      return <WorkspacesView />;
    default:
      return null;
  }
};
