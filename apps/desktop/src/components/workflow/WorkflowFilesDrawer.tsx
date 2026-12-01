import React, { useState } from 'react';
import type { WorkflowFileMeta } from '@api-lab/api-types';
import {
  AlertCircle,
  File,
  FileImage,
  FileUp,
  Plus,
  Trash2,
  X,
} from 'lucide-react';
import { uploadWorkflowFileBlob } from '../../utils/workflowNativeAdapter';
import { apiRequest } from '../../api/client';
import {
  WORKFLOW_MAX_FILES_PER_WORKFLOW,
  WORKFLOW_MAX_FILE_BYTES,
  formatFileSize,
  validateWorkflowFile,
} from '../../utils/workflowSchema';
import { ConfirmDeleteModal } from '../common/ConfirmDeleteModal';

interface WorkflowFilesDrawerProps {
  workflowId: string;
  files: WorkflowFileMeta[];
  onClose: () => void;
  onFilesChanged: () => void;
  onAddFileNode: (file: WorkflowFileMeta) => void;
}

export const WorkflowFilesDrawer: React.FC<WorkflowFilesDrawerProps> = ({
  workflowId,
  files,
  onClose,
  onFilesChanged,
  onAddFileNode,
}) => {
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fileToDelete, setFileToDelete] = useState<WorkflowFileMeta | null>(null);
  const [deleting, setDeleting] = useState(false);

  const handleFileUpload = async (fileList: FileList | null) => {
    const file = fileList?.[0];
    if (!file) return;
    const validation = validateWorkflowFile(
      { name: file.name, size: file.size },
      files.length
    );
    if (!validation.valid) {
      setError(validation.error || 'Invalid file');
      return;
    }

    setError(null);
    setUploading(true);
    try {
      await uploadWorkflowFileBlob(workflowId, file);
      onFilesChanged();
    } catch (err: any) {
      setError(err?.message || 'Failed to upload file');
    } finally {
      setUploading(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!fileToDelete) return;
    setDeleting(true);
    try {
      await apiRequest(`/workflows/${workflowId}/files/${fileToDelete.id}`, {
        method: 'DELETE',
      });
      setFileToDelete(null);
      onFilesChanged();
    } catch (err: any) {
      setError(err?.message || 'Failed to delete file');
    } finally {
      setDeleting(false);
    }
  };

  const totalBytes = files.reduce((sum, f) => sum + f.size_bytes, 0);

  return (
    <div className="w-80 border-l border-zinc-800/80 bg-zinc-950 flex flex-col h-full flex-shrink-0 select-none">
      {/* Header */}
      <div className="h-9 px-3 border-b border-zinc-800/80 flex items-center justify-between flex-shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-xs font-semibold text-zinc-100">Stored Files</span>
          <span className="text-[10px] font-mono text-zinc-500 tabular-nums">
            {files.length}/{WORKFLOW_MAX_FILES_PER_WORKFLOW}
          </span>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="p-1 rounded text-zinc-500 hover:text-zinc-200 hover:bg-zinc-900 transition"
          title="Close Files Drawer"
        >
          <X size={13} />
        </button>
      </div>

      {/* Upload Dropzone */}
      <div className="p-3 border-b border-zinc-800/80 space-y-2">
        <label
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            void handleFileUpload(e.dataTransfer.files);
          }}
          className="flex flex-col items-center justify-center gap-1.5 px-3 py-4 border border-dashed border-zinc-750 hover:border-primary/70 rounded bg-zinc-900/40 hover:bg-zinc-900/80 cursor-pointer transition text-center"
        >
          <FileUp size={16} className="text-primary" />
          <span className="text-xs font-medium text-zinc-200">
            {uploading ? 'Uploading to PostgreSQL...' : 'Drop file or click to upload'}
          </span>
          <span className="text-[10px] font-mono text-zinc-500">
            Max {formatFileSize(WORKFLOW_MAX_FILE_BYTES)} per file · Persisted in DB
          </span>
          <input
            type="file"
            className="hidden"
            disabled={uploading}
            onChange={(e) => {
              void handleFileUpload(e.target.files);
              e.target.value = '';
            }}
          />
        </label>

        {error && (
          <div className="flex items-start gap-1.5 px-2.5 py-2 rounded bg-red-950/40 border border-red-900/60 text-[11px] text-red-300">
            <AlertCircle size={13} className="flex-shrink-0 mt-0.5" />
            <span className="leading-snug">{error}</span>
          </div>
        )}
      </div>

      {/* File List */}
      <div className="flex-1 overflow-y-auto p-2 space-y-1.5 min-h-0">
        {files.length === 0 ? (
          <div className="py-10 text-center text-xs text-zinc-500">
            No files uploaded for this workflow yet.
          </div>
        ) : (
          files.map((file) => {
            const isImage = file.content_type.startsWith('image/');
            const pct = Math.min(100, Math.round((file.size_bytes / WORKFLOW_MAX_FILE_BYTES) * 100));
            return (
              <div
                key={file.id}
                className="p-2 rounded border border-zinc-800/80 bg-zinc-900/50 hover:border-zinc-750 space-y-1.5"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    {isImage ? (
                      <FileImage size={14} className="text-secondary flex-shrink-0" />
                    ) : (
                      <File size={14} className="text-zinc-400 flex-shrink-0" />
                    )}
                    <div className="min-w-0">
                      <div className="text-xs font-medium text-zinc-200 truncate" title={file.name}>
                        {file.name}
                      </div>
                      <div className="text-[10px] font-mono text-zinc-500 truncate tabular-nums">
                        {formatFileSize(file.size_bytes)} · {file.content_type}
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-0.5 flex-shrink-0">
                    <button
                      type="button"
                      onClick={() => onAddFileNode(file)}
                      className="p-1 rounded text-zinc-400 hover:text-primary hover:bg-zinc-800 transition"
                      title="Add as File Asset node on canvas"
                    >
                      <Plus size={12} />
                    </button>
                    <button
                      type="button"
                      onClick={() => setFileToDelete(file)}
                      className="p-1 rounded text-zinc-500 hover:text-red-400 hover:bg-zinc-800 transition"
                      title="Delete file"
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                </div>
                <div className="h-1 w-full bg-zinc-950 rounded overflow-hidden">
                  <div
                    className="h-full bg-primary/70"
                    style={{ width: `${pct}%` }}
                  />
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* Footer Total */}
      <div className="px-3 py-1.5 border-t border-zinc-800/80 flex items-center justify-between text-[10px] font-mono text-zinc-500 tabular-nums">
        <span>PostgreSQL BYTEA</span>
        <span>Total: {formatFileSize(totalBytes)}</span>
      </div>

      <ConfirmDeleteModal
        isOpen={Boolean(fileToDelete)}
        type="workflow_file"
        name={fileToDelete?.name}
        isPending={deleting}
        onConfirm={handleConfirmDelete}
        onClose={() => setFileToDelete(null)}
      />
    </div>
  );
};
