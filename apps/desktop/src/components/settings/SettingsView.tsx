import React, { useState, useEffect } from 'react';
import {
  X,
  User as UserIcon,
  Palette,
  Server,
  Keyboard,
  Download,
  Check,
  RefreshCw,
  type LucideIcon,
} from 'lucide-react';
import { useAppStore } from '../../store/useAppStore';
import { useUpdateStore } from '../../store/useUpdateStore';
import { apiRequest } from '../../api/client';
import {
  parseAvatar,
  formatAvatar,
  type DiceBearStyle,
  type AvatarOptions,
} from '../../utils/dicebear';
import { DiceBearPlayground } from './DiceBearPlayground';
import { UpdateSettingsTab } from './UpdateSettingsTab';
import { THEMES } from '../../utils/theme';
import { getServerUrl, setServerUrl, testServerConnection } from '../../utils/serverConfig';
import { ShortcutsList } from '../common/ShortcutsList';
import type { AppSettingsTab } from '../../store/useAppStore';
import { formatVersionLabel } from '../../utils/appVersion';
import { useClientVersion, useServerVersion } from '../../hooks/useAppVersion';
import type { UserSummary } from '@api-lab/api-types';

const SECTIONS: Array<{
  id: AppSettingsTab;
  label: string;
  title: string;
  description: string;
  icon: LucideIcon;
}> = [
  {
    id: 'profile',
    label: 'Profile & Avatar',
    title: 'Profile & Avatar',
    description: 'Your display name and generated avatar, visible to workspace members.',
    icon: UserIcon,
  },
  {
    id: 'appearance',
    label: 'Appearance',
    title: 'Appearance & Themes',
    description: 'Color theme for the desktop interface. Applies instantly.',
    icon: Palette,
  },
  {
    id: 'general',
    label: 'Connection',
    title: 'Server Connection',
    description: 'Backend server used for sync, collaboration and API calls.',
    icon: Server,
  },
  {
    id: 'shortcuts',
    label: 'Shortcuts',
    title: 'Keyboard Shortcuts',
    description: 'Every shortcut available in the workbench.',
    icon: Keyboard,
  },
  {
    id: 'update',
    label: 'Update',
    title: 'Software Update',
    description: 'Check for and install new desktop releases.',
    icon: Download,
  },
];

/**
 * App Settings as a full-height workbench tab: flush section nav on the left,
 * section header + content on the right. The selected section is remembered.
 */
export const SettingsView: React.FC = () => {
  const {
    appSettingsTab,
    setAppSettingsTab,
    user,
    token,
    setAuth,
    workspaces,
    activeWorkspaceId,
    activeThemeId,
    setTheme,
  } = useAppStore();

  // Profile Form State
  const [name, setName] = useState('');
  const [style, setStyle] = useState<DiceBearStyle>('croodles-neutral');
  const [seed, setSeed] = useState('api-lab');
  const [avatarOptions, setAvatarOptions] = useState<AvatarOptions>({});

  const [savingProfile, setSavingProfile] = useState(false);
  const [profileSuccess, setProfileSuccess] = useState(false);
  const [profileError, setProfileError] = useState<string | null>(null);

  // General Tab State
  const [serverUrlInput, setServerUrlInput] = useState('');
  const [testingConn, setTestingConn] = useState(false);
  const [connStatus, setConnStatus] = useState<{ ok: boolean; message: string } | null>(null);
  const [testedServerVersion, setTestedServerVersion] = useState<{
    version: string;
    gitSha?: string;
  } | null>(null);

  const clientVersion = useClientVersion();
  const { data: serverVersionInfo, isFetching: isFetchingServerVersion } = useServerVersion(
    getServerUrl()
  );

  const hasAvailableUpdate = useUpdateStore(
    (s) =>
      s.status === 'available' ||
      s.status === 'downloading' ||
      s.status === 'installing' ||
      s.status === 'ready'
  );

  useEffect(() => {
    if (user) {
      setName(user.name || '');
      const parsed = parseAvatar(user.avatar);
      setStyle(parsed.style);
      setSeed(parsed.seed);
      setAvatarOptions(parsed.options);

      setProfileSuccess(false);
      setProfileError(null);
      setServerUrlInput(getServerUrl());
      setConnStatus(null);
      setTestedServerVersion(null);
    }
  }, [user]);

  const currentWorkspace = workspaces.find((w) => w.id === activeWorkspaceId);
  const previewAvatar = formatAvatar(style, seed, avatarOptions);

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!token || !user) return;
    setSavingProfile(true);
    setProfileError(null);
    setProfileSuccess(false);

    try {
      const updated = await apiRequest<UserSummary>('/auth/profile', {
        method: 'PUT',
        body: JSON.stringify({
          name: name.trim() || user.name,
          avatar: previewAvatar,
        }),
      });

      setAuth(token, updated, currentWorkspace);
      setProfileSuccess(true);
      setTimeout(() => setProfileSuccess(false), 3000);
    } catch (err: any) {
      setProfileError(err?.message || 'Failed to update profile');
    } finally {
      setSavingProfile(false);
    }
  };

  const handleSaveServerUrl = () => {
    setServerUrl(serverUrlInput);
    setConnStatus({ ok: true, message: 'Server URL saved. Reload to apply.' });
  };

  const handleTestConnection = async () => {
    setTestingConn(true);
    setConnStatus(null);
    try {
      const res = await testServerConnection(serverUrlInput);
      if (res.ok) {
        if (res.serverVersion) {
          setTestedServerVersion({ version: res.serverVersion, gitSha: res.serverGitSha });
        } else {
          setTestedServerVersion(null);
        }
        setConnStatus({
          ok: true,
          message: res.message || 'Successfully connected to API Lab server.',
        });
      } else {
        setTestedServerVersion(null);
        setConnStatus({ ok: false, message: res.message || 'Server responded with an error.' });
      }
    } catch (err: any) {
      setTestedServerVersion(null);
      setConnStatus({ ok: false, message: err?.message || 'Connection failed.' });
    } finally {
      setTestingConn(false);
    }
  };

  const section = SECTIONS.find((x) => x.id === appSettingsTab) ?? SECTIONS[0];
  // Forms read best at a bounded width; grids and lists use more of the tab.
  const contentWidth =
    appSettingsTab === 'general'
      ? 'max-w-xl'
      : appSettingsTab === 'shortcuts' || appSettingsTab === 'update'
      ? 'max-w-3xl'
      : 'max-w-6xl';

  return (
    <div className="flex-1 flex min-h-0 bg-zinc-950 text-zinc-100 select-none">
      {/* Section nav */}
      <nav
        aria-label="Settings sections"
        className="w-56 flex-shrink-0 border-r border-zinc-800/80 flex flex-col min-h-0"
      >
        <div className="h-10 flex items-center px-3 border-b border-zinc-800/80 text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
          Settings
        </div>
        <div className="flex-1 overflow-y-auto py-1">
          {SECTIONS.map((item) => {
            const Icon = item.icon;
            const selected = item.id === appSettingsTab;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setAppSettingsTab(item.id)}
                aria-current={selected ? 'page' : undefined}
                className={`w-full h-8 flex items-center gap-2.5 px-3 text-xs text-left transition ${
                  selected
                    ? 'bg-zinc-900 text-zinc-100 font-medium'
                    : 'text-zinc-400 hover:text-zinc-200 hover:bg-zinc-900/50'
                }`}
              >
                <Icon size={13} />
                <span className="flex-1 truncate">{item.label}</span>
                {item.id === 'update' && hasAvailableUpdate && (
                  <span className="w-1.5 h-1.5 rounded-full bg-primary flex-shrink-0" title="Update available" />
                )}
              </button>
            );
          })}
        </div>
        <div className="px-3 py-2 border-t border-zinc-800/80 text-[10px] font-mono text-zinc-500 tabular-nums">
          Client {formatVersionLabel(clientVersion)}
        </div>
      </nav>

      {/* Section content */}
      <div className="flex-1 flex flex-col min-w-0 min-h-0">
        <header className="h-10 flex items-center gap-3 px-6 border-b border-zinc-800/80 flex-shrink-0">
          <h2 className="text-sm font-semibold text-zinc-100">{section.title}</h2>
          <p className="text-xs text-zinc-500 truncate">{section.description}</p>
        </header>

        <div className="flex-1 overflow-y-auto min-h-0 select-text">
          <div className={`${contentWidth} px-6 py-5`}>
            {appSettingsTab === 'profile' && (
              <form onSubmit={handleSaveProfile} className="space-y-4">
                {/* Top Profile Summary Bar */}
                <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3 p-3 bg-zinc-900/60 rounded border border-zinc-800">
                  <div className="flex items-center gap-3 flex-1 min-w-0">
                    <div className="w-48 sm:w-64">
                      <label className="block text-[11px] font-medium text-zinc-400 mb-1">
                        Display Name
                      </label>
                      <input
                        type="text"
                        value={name}
                        onChange={(e) => setName(e.target.value)}
                        required
                        placeholder="Your display name"
                        className="w-full bg-zinc-900 border border-zinc-800 rounded px-2.5 py-1.5 text-xs text-zinc-100 focus:outline-none focus:border-blue-500"
                      />
                    </div>
                    <div className="hidden sm:block text-[11px] text-zinc-500 font-mono mt-4 truncate">
                      {user?.email}
                    </div>
                  </div>

                  <div className="flex items-center gap-3 justify-end flex-shrink-0">
                    {profileError && <span className="text-xs text-red-400">{profileError}</span>}
                    {profileSuccess && (
                      <span className="text-xs text-emerald-400 flex items-center gap-1 font-medium">
                        <Check size={13} />
                        <span>Profile updated!</span>
                      </span>
                    )}

                    <button
                      type="submit"
                      disabled={savingProfile}
                      className="px-4 py-2 bg-blue-600 hover:bg-blue-500 text-white rounded text-xs font-medium transition disabled:opacity-50 flex items-center gap-1.5"
                    >
                      <Check size={13} />
                      <span>{savingProfile ? 'Saving...' : 'Save Profile & Avatar'}</span>
                    </button>
                  </div>
                </div>

                {/* Interactive DiceBear Playground */}
                <DiceBearPlayground
                  style={style}
                  seed={seed}
                  options={avatarOptions}
                  onChange={(newStyle, newSeed, newOptions) => {
                    setStyle(newStyle);
                    setSeed(newSeed);
                    setAvatarOptions(newOptions);
                  }}
                />
              </form>
            )}

            {/* Appearance & Themes Tab with verified swatch palette */}
            {appSettingsTab === 'appearance' && (
              <div className="space-y-4">
                <div className="space-y-3.5">
                  {/* Dark Themes */}
                  <div>
                    <div className="px-1 pb-1 text-[10px] font-mono tracking-wider uppercase text-zinc-500 font-semibold border-b border-zinc-800/60 mb-2">
                      Dark Themes
                    </div>
                    <div className="grid grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4 gap-2">
                      {THEMES.filter((t) => !t.isLight).map((theme) => {
                        const isSelected = theme.id === activeThemeId;
                        return (
                          <button
                            key={theme.id}
                            type="button"
                            onClick={() => setTheme(theme.id)}
                            className={`flex items-center justify-between p-2 rounded-md border text-left transition ${
                              isSelected
                                ? 'border-blue-500 bg-zinc-900 shadow-sm ring-1 ring-blue-500'
                                : 'border-zinc-800 bg-zinc-900/60 hover:bg-zinc-900 hover:border-zinc-700'
                            }`}
                          >
                            <div className="flex items-center gap-2.5 min-w-0">
                              <div
                                className="w-5 h-5 rounded border border-zinc-700 flex items-center justify-center p-0.5 shadow-sm flex-shrink-0"
                                style={{ backgroundColor: theme.palette.neutral }}
                                title={`Background: ${theme.palette.neutral}`}
                              >
                                <div className="flex gap-0.5">
                                  <div
                                    className="w-1.5 h-1.5 rounded-full"
                                    style={{ backgroundColor: theme.palette.primary }}
                                  />
                                  <div
                                    className="w-1.5 h-1.5 rounded-full"
                                    style={{
                                      backgroundColor: theme.palette.accent ?? theme.palette.info,
                                    }}
                                  />
                                </div>
                              </div>
                              <div className="text-xs font-medium text-zinc-200 truncate">
                                {theme.name}
                              </div>
                            </div>
                            {isSelected && <Check size={14} className="text-blue-400 flex-shrink-0" />}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {/* Light Themes */}
                  <div className="pt-2">
                    <div className="px-1 pb-1 text-[10px] font-mono tracking-wider uppercase text-zinc-500 font-semibold border-b border-zinc-800/60 mb-2">
                      Light Themes
                    </div>
                    <div className="grid grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4 gap-2">
                      {THEMES.filter((t) => t.isLight).map((theme) => {
                        const isSelected = theme.id === activeThemeId;
                        return (
                          <button
                            key={theme.id}
                            type="button"
                            onClick={() => setTheme(theme.id)}
                            className={`flex items-center justify-between p-2 rounded-md border text-left transition ${
                              isSelected
                                ? 'border-blue-500 bg-zinc-900 shadow-sm ring-1 ring-blue-500'
                                : 'border-zinc-800 bg-zinc-900/60 hover:bg-zinc-900 hover:border-zinc-700'
                            }`}
                          >
                            <div className="flex items-center gap-2.5 min-w-0">
                              <div
                                className="w-5 h-5 rounded border border-zinc-700 flex items-center justify-center p-0.5 shadow-sm flex-shrink-0"
                                style={{ backgroundColor: theme.palette.neutral }}
                                title={`Background: ${theme.palette.neutral}`}
                              >
                                <div className="flex gap-0.5">
                                  <div
                                    className="w-1.5 h-1.5 rounded-full"
                                    style={{ backgroundColor: theme.palette.primary }}
                                  />
                                  <div
                                    className="w-1.5 h-1.5 rounded-full"
                                    style={{
                                      backgroundColor: theme.palette.accent ?? theme.palette.info,
                                    }}
                                  />
                                </div>
                              </div>
                              <div className="text-xs font-medium text-zinc-200 truncate">
                                {theme.name}
                              </div>
                            </div>
                            {isSelected && <Check size={14} className="text-blue-400 flex-shrink-0" />}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>
              </div>
            )}

            {appSettingsTab === 'general' && (
              <div className="space-y-4">
                <div>
                  <label className="block text-xs font-medium text-zinc-300 mb-1">API Server URL</label>
                  <input
                    type="text"
                    value={serverUrlInput}
                    onChange={(e) => setServerUrlInput(e.target.value)}
                    placeholder="http://localhost:8080"
                    className="w-full bg-zinc-900 border border-zinc-800 rounded px-2.5 py-1.5 text-xs text-zinc-200 focus:outline-none focus:border-blue-500 font-mono"
                  />
                </div>

                {connStatus && (
                  <p
                    className={`text-xs flex items-center gap-1 ${
                      connStatus.ok ? 'text-emerald-400' : 'text-red-400'
                    }`}
                  >
                    {connStatus.ok ? <Check size={13} /> : <X size={13} />}
                    <span>{connStatus.message}</span>
                  </p>
                )}

                <div className="flex items-center gap-2 pt-2">
                  <button
                    type="button"
                    onClick={handleTestConnection}
                    disabled={testingConn}
                    className="px-3 py-1.5 bg-zinc-800 hover:bg-zinc-700 text-zinc-200 rounded text-xs flex items-center gap-1.5 transition disabled:opacity-50"
                  >
                    <RefreshCw size={12} className={testingConn ? 'animate-spin' : ''} />
                    <span>{testingConn ? 'Testing...' : 'Test Connection'}</span>
                  </button>

                  <button
                    type="button"
                    onClick={handleSaveServerUrl}
                    className="px-3 py-1.5 bg-blue-600 hover:bg-blue-500 text-white rounded text-xs font-medium transition"
                  >
                    Save URL
                  </button>
                </div>

                {/* Client & Server Versions */}
                <div className="pt-4 mt-4 border-t border-zinc-800/80 space-y-2">
                  <div className="text-[11px] font-medium text-zinc-400">Version Info</div>
                  <div className="divide-y divide-zinc-800/60 border border-zinc-800/80 rounded bg-zinc-900/40 text-xs">
                    <div className="flex items-center justify-between px-3 py-2">
                      <span className="text-zinc-400">Desktop Client</span>
                      <span className="font-mono text-zinc-200 tabular-nums">
                        {formatVersionLabel(clientVersion)}
                      </span>
                    </div>
                    <div className="flex items-center justify-between px-3 py-2">
                      <span className="text-zinc-400">Backend Server</span>
                      <span className="font-mono text-zinc-200 tabular-nums">
                        {testedServerVersion
                          ? `${formatVersionLabel(testedServerVersion.version)}${
                              testedServerVersion.gitSha && testedServerVersion.gitSha !== 'unknown'
                                ? ` (${testedServerVersion.gitSha})`
                                : ''
                            }`
                          : serverVersionInfo
                          ? `${formatVersionLabel(serverVersionInfo.version)}${
                              serverVersionInfo.git_sha && serverVersionInfo.git_sha !== 'unknown'
                                ? ` (${serverVersionInfo.git_sha})`
                                : ''
                            }`
                          : isFetchingServerVersion
                          ? 'Checking...'
                          : 'Unavailable'}
                      </span>
                    </div>
                  </div>
                </div>
              </div>
            )}

            {appSettingsTab === 'shortcuts' && <ShortcutsList filterable />}

            {appSettingsTab === 'update' && <UpdateSettingsTab />}
          </div>
        </div>
      </div>
    </div>
  );
};
