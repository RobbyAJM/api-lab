import React, { useEffect, useState } from 'react';
import { Save } from 'lucide-react';
import type { CollectionFolder } from '@api-lab/api-types';
import { useBreadcrumbContextMenu } from './useBreadcrumbContextMenu';
import { EndpointConflictAlert } from './EndpointConflictAlert';
import {
  EDITOR_BREADCRUMB_ACTIONS_CLASS,
  EDITOR_BREADCRUMB_ROW_CLASS,
  EDITOR_BREADCRUMB_SEGMENT_CLASS,
  EDITOR_BREADCRUMB_SEPARATOR_CLASS,
  EDITOR_BREADCRUMB_TRAIL_CLASS,
  EDITOR_BREADCRUMB_UNSAVED_CLASS,
  EDITOR_RENAME_BUTTON_CLASS,
  EDITOR_RENAME_INPUT_CLASS,
  EDITOR_SAVE_BUTTON_CLASS,
  EDITOR_STATUS_CHIP_CLASS,
  getBreadcrumbCollectionLabel,
} from '../../utils/endpointEditorChrome';

export interface EndpointBreadcrumbProps {
  endpointId: string;
  endpointName: string;
  collectionId: string;
  collectionName?: string | null;
  collectionSettings?: Record<string, any>;
  folders: readonly CollectionFolder[];
  /** Ancestor folders of the endpoint, root first (see `getFolderPath`). */
  folderPath: readonly CollectionFolder[];
  endpointFolderId?: string | null;
  /** Untitled (unsaved) tabs show "UNSAVED" instead of the collection / folder trail. */
  isUntitled?: boolean;
  /** Protocol icon shown before the trail. */
  icon: React.ReactNode;
  /** Called with the trimmed new name when the inline rename is committed. */
  onRename: (nextName: string) => void;
  /** Extra badges after the endpoint name (status, stream type…). */
  trailing?: React.ReactNode;
  statusMessage?: string | null;
  onSave: () => void;
  saving?: boolean;
  saveTitle?: string;
}

/**
 * Breadcrumb row shared by endpoint editors: protocol icon, collection › folders › name
 * (click to reveal in sidebar, right-click for actions, click the name to rename), and on
 * the right the conflict alert, status chip and Save button. Markup matches the inline
 * breadcrumb in `HttpRequestEditor` / `GrpcRequestEditor`.
 */
export const EndpointBreadcrumb: React.FC<EndpointBreadcrumbProps> = ({
  endpointId,
  endpointName,
  collectionId,
  collectionName,
  collectionSettings,
  folders,
  folderPath,
  endpointFolderId,
  isUntitled = false,
  icon,
  onRename,
  trailing,
  statusMessage,
  onSave,
  saving = false,
  saveTitle = 'Save changes (Ctrl+S)',
}) => {
  const breadcrumb = useBreadcrumbContextMenu({
    collectionId,
    collectionSettings,
    folders,
    endpointFolderId,
  });
  const [isEditingName, setIsEditingName] = useState(false);
  const [editNameValue, setEditNameValue] = useState(endpointName);
  useEffect(() => {
    setEditNameValue(endpointName);
  }, [endpointName]);

  const commitRename = () => {
    setIsEditingName(false);
    onRename(editNameValue);
  };

  return (
    <div className={EDITOR_BREADCRUMB_ROW_CLASS}>
      <div className={EDITOR_BREADCRUMB_TRAIL_CLASS}>
        {icon}
        {isUntitled ? (
          <span
            className={EDITOR_BREADCRUMB_UNSAVED_CLASS}
            title="Not saved to a collection yet (Ctrl+S to save)"
          >
            UNSAVED
          </span>
        ) : (
          <>
            <button
              type="button"
              onClick={() => breadcrumb.reveal()}
              onContextMenu={breadcrumb.onContextMenu({ kind: 'collection', collectionId })}
              className={EDITOR_BREADCRUMB_SEGMENT_CLASS}
              title="Show collection in sidebar (right-click for actions)"
            >
              {getBreadcrumbCollectionLabel(collectionName)}
            </button>
            {breadcrumb.menuElement}
            {folderPath.map((f) => (
              <React.Fragment key={f.id}>
                <span className={EDITOR_BREADCRUMB_SEPARATOR_CLASS}>&gt;</span>
                <button
                  type="button"
                  onClick={() => breadcrumb.reveal(f.id)}
                  onContextMenu={breadcrumb.onContextMenu({
                    kind: 'folder',
                    collectionId,
                    folderId: f.id,
                  })}
                  className={EDITOR_BREADCRUMB_SEGMENT_CLASS}
                  title={`Show folder "${f.name}" in sidebar (right-click for settings)`}
                >
                  {f.name}
                </button>
              </React.Fragment>
            ))}
          </>
        )}
        <span className={EDITOR_BREADCRUMB_SEPARATOR_CLASS}>&gt;</span>
        {isEditingName ? (
          <input
            type="text"
            value={editNameValue}
            onChange={(e) => setEditNameValue(e.target.value)}
            onBlur={commitRename}
            onKeyDown={(e) => {
              if (e.key === 'Enter') commitRename();
              if (e.key === 'Escape') {
                setEditNameValue(endpointName);
                setIsEditingName(false);
              }
            }}
            autoFocus
            aria-label="Endpoint name"
            className={EDITOR_RENAME_INPUT_CLASS}
          />
        ) : (
          <button
            type="button"
            onClick={() => setIsEditingName(true)}
            className={EDITOR_RENAME_BUTTON_CLASS}
            title="Click to rename"
          >
            {endpointName}
          </button>
        )}
        {trailing}
      </div>

      <div className={EDITOR_BREADCRUMB_ACTIONS_CLASS}>
        <EndpointConflictAlert endpointId={endpointId} />
        {statusMessage && <span className={EDITOR_STATUS_CHIP_CLASS}>{statusMessage}</span>}
        <button
          type="button"
          onClick={onSave}
          disabled={saving}
          className={EDITOR_SAVE_BUTTON_CLASS}
          title={saveTitle}
        >
          <Save size={12} className="text-zinc-400" />
          <span>{saving ? 'Saving' : 'Save'}</span>
        </button>
      </div>
    </div>
  );
};
