import React, { ReactNode } from 'react';
import { EngineStatusPanel, EngineStatusData } from './EngineStatusPanel';
import { EventStreamStatus } from '../api_client';
import { MicPermissionState } from '../types/speech';

export interface AppShellProps {
  children: ReactNode;
  activeTab: 'studio' | 'transcripts' | 'history';
  onTabChange: (tab: 'studio' | 'transcripts' | 'history') => void;
  serviceOnline?: boolean;
  engineStatus?: EngineStatusData;
  streamStatus?: EventStreamStatus;
  isMockMode?: boolean;
  micPermission?: MicPermissionState;
  isScreenContextEnabled?: boolean;
  onToggleScreenContext?: (enabled: boolean) => void;
  voiceReplyEnabled?: boolean;
  onToggleVoiceReply?: () => void;
  startupEnabled?: boolean;
  onToggleStartup?: (enabled: boolean) => void;
  onOpenMiniHud?: () => void;
}

export const AppShell: React.FC<AppShellProps> = ({
  children,
  activeTab,
  onTabChange,
  serviceOnline = true,
  engineStatus,
  streamStatus,
  isMockMode = false,
  micPermission = 'prompt',
  isScreenContextEnabled = false,
  onToggleScreenContext,
  voiceReplyEnabled = false,
  onToggleVoiceReply,
  startupEnabled = false,
  onToggleStartup,
  onOpenMiniHud,
}) => {
  return (
    <div className="saas-app-shell">
      {/* Skip Navigation Link for Screen Readers and Keyboard Navigation */}
      <a href="#main-content" className="skip-to-content-link">
        Skip to main content
      </a>

      {/* Accessible Sidebar Navigation */}
      <aside className="app-sidebar" aria-label="Application Sidebar">
        <div className="brand-lockup">
          <div className="brand-logo" aria-hidden="true">
            <span>A</span>
          </div>
          <div className="brand-text">
            <span className="brand-name">AcademiaAI</span>
            <span className="brand-sub">// JARVIS HUD</span>
          </div>
        </div>

        <nav className="sidebar-nav" aria-label="Main Navigation">
          <div className="nav-group-label" id="workspace-label">
            WORKSPACE
          </div>
          <ul className="nav-list" role="menubar" aria-labelledby="workspace-label">
            <li role="none">
              <button
                type="button"
                role="menuitem"
                className={`nav-button ${activeTab === 'studio' ? 'is-active' : ''}`}
                onClick={() => onTabChange('studio')}
                aria-current={activeTab === 'studio' ? 'page' : undefined}
              >
                <span className="nav-icon" aria-hidden="true">🎙</span>
                <span className="nav-label">Voice Studio</span>
              </button>
            </li>

            <li role="none">
              <button
                type="button"
                role="menuitem"
                className={`nav-button ${activeTab === 'transcripts' ? 'is-active' : ''}`}
                onClick={() => onTabChange('transcripts')}
                aria-current={activeTab === 'transcripts' ? 'page' : undefined}
              >
                <span className="nav-icon" aria-hidden="true">📄</span>
                <span className="nav-label">Live Transcripts</span>
              </button>
            </li>

            <li role="none">
              <button
                type="button"
                role="menuitem"
                className={`nav-button ${activeTab === 'history' ? 'is-active' : ''}`}
                onClick={() => onTabChange('history')}
                aria-current={activeTab === 'history' ? 'page' : undefined}
              >
                <span className="nav-icon" aria-hidden="true">🕒</span>
                <span className="nav-label">Session History</span>
              </button>
            </li>
          </ul>
        </nav>

        {/* Engine Status Panel */}
        <EngineStatusPanel status={engineStatus} />

        {/* Synced Sidebar Permissions Telemetry */}
        <section className="sidebar-permissions-card" aria-label="Permissions">
          <h3 className="engine-status-label">PERMISSIONS</h3>
          <div className="permissions-rows">
            <div className="permission-row">
              <span className="permission-name">Microphone</span>
              <span className={`permission-value perm-${micPermission}`}>
                {micPermission.toUpperCase()}
              </span>
            </div>

            {onToggleScreenContext && (
              <div className="permission-row">
                <span className="permission-name">Screen Context (Alt+C)</span>
                <button
                  type="button"
                  className={`permission-toggle-pill ${isScreenContextEnabled ? 'is-on' : 'is-off'}`}
                  aria-pressed={isScreenContextEnabled}
                  aria-label={`Sidebar screen context permission: ${isScreenContextEnabled ? 'ON' : 'OFF'}`}
                  onClick={() => onToggleScreenContext(!isScreenContextEnabled)}
                >
                  {isScreenContextEnabled ? 'ON' : 'OFF'}
                </button>
              </div>
            )}

            {onToggleVoiceReply && (
              <div className="permission-row">
                <span className="permission-name">Voice Barge-in</span>
                <button
                  type="button"
                  className={`permission-toggle-pill ${voiceReplyEnabled ? 'is-on' : 'is-off'}`}
                  aria-pressed={voiceReplyEnabled}
                  aria-label={`Voice barge-in replies: ${voiceReplyEnabled ? 'ON' : 'OFF'}`}
                  onClick={onToggleVoiceReply}
                >
                  {voiceReplyEnabled ? 'ON' : 'OFF'}
                </button>
              </div>
            )}
            {onToggleStartup && (
              <div className="permission-row">
                <span className="permission-name">
                  {typeof window !== 'undefined' &&
                  window.desktopAPI?.platform &&
                  window.desktopAPI.platform !== 'win32'
                    ? 'System Startup'
                    : 'Windows Startup'}
                </span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={startupEnabled}
                  className={`permission-toggle-pill ${startupEnabled ? 'is-on' : 'is-off'}`}
                  aria-label={`Launch Emerald Vortex at ${
                    typeof window !== 'undefined' &&
                    window.desktopAPI?.platform &&
                    window.desktopAPI.platform !== 'win32'
                      ? 'system'
                      : 'Windows'
                  } startup: ${startupEnabled ? 'ON' : 'OFF'}`}
                  onClick={() => onToggleStartup(!startupEnabled)}
                >
                  {startupEnabled ? 'ON' : 'OFF'}
                </button>
              </div>
            )}
          </div>
        </section>

        <div className="sidebar-footer">
          <div className="user-profile-badge">
            <div className="avatar-circle" aria-hidden="true">
              U
            </div>
            <div className="profile-details">
              <span className="profile-name">Academia User</span>
              <span className="profile-role">Emerald Vortex HUD</span>
            </div>
          </div>
        </div>
      </aside>

      {/* Main App Layout */}
      <div className="app-main-layout">
        <header className="app-topbar" role="banner">
          <div className="topbar-breadcrumb">
            <span className="crumb-root">WORKSPACE</span>
            <span className="crumb-separator" aria-hidden="true">/</span>
            <span className="crumb-current">
              {activeTab === 'studio' && 'VOICE STUDIO'}
              {activeTab === 'transcripts' && 'TRANSCRIPTS'}
              {activeTab === 'history' && 'RECORDING HISTORY'}
            </span>
          </div>

          <div className="topbar-actions">
            {/* Hotkey Reference Pills */}
            <div className="topbar-hotkeys" aria-label="Keyboard shortcuts">
              <kbd className="hotkey-chip" title="Start or Stop Recording">Alt+R</kbd>
              <kbd className="hotkey-chip" title="Pause or Resume Recording">Alt+P</kbd>
              <kbd className="hotkey-chip" title="Toggle Screen Context">Alt+C</kbd>
              <kbd className="hotkey-chip" title="Dismiss Approval Dialog">Esc</kbd>
            </div>

            {isMockMode && (
              <span
                className="topbar-mock-pill"
                role="status"
                aria-label="Mock Demo Mode Active"
              >
                MOCK DEMO MODE
              </span>
            )}

            {onOpenMiniHud && (
              <button
                type="button"
                className="minimize-hud-btn"
                onClick={onOpenMiniHud}
                aria-label="Minimize to Mini-HUD"
                title="Float Mini-HUD orb and compact transcript overlay"
              >
                <span aria-hidden="true">⤢</span> Minimize to Mini-HUD
              </button>
            )}

            {streamStatus && (
              <div
                className={`stream-status-pill status-${streamStatus.toLowerCase()}`}
                role="status"
                aria-label={`Event stream connection status: ${streamStatus}`}
              >
                <span className={`stream-dot dot-${streamStatus.toLowerCase()}`} aria-hidden="true" />
                <span className="stream-label">{streamStatus}</span>
              </div>
            )}

            <div
              className="system-health-pill"
              role="status"
              aria-label={`System status: ${serviceOnline ? 'Service Online' : 'Service Offline'}`}
            >
              <span
                className={`health-dot ${serviceOnline ? 'is-online' : 'is-offline'}`}
                aria-hidden="true"
              />
              <span className="health-label">
                {serviceOnline ? 'SYSTEM READY' : 'OFFLINE'}
              </span>
            </div>

            {typeof window !== 'undefined' && window.desktopAPI?.isDesktop && (
              <div className="desktop-window-controls" role="group" aria-label="Desktop window controls">
                <button
                  type="button"
                  className="desktop-win-btn"
                  onClick={() => {
                    if (onOpenMiniHud) {
                      onOpenMiniHud();
                    } else {
                      void window.desktopAPI?.setWindowMode('mini');
                    }
                  }}
                  aria-label="Minimize Studio to Mini-HUD"
                  title="Minimize Studio to floating Mini-HUD"
                >
                  <span aria-hidden="true">—</span>
                </button>
                <button
                  type="button"
                  className="desktop-win-btn"
                  onClick={() => {
                    void window.desktopAPI?.hideWindow?.();
                  }}
                  aria-label="Hide to System Tray"
                  title="Hide Emerald Vortex to Windows System Tray"
                >
                  <span aria-hidden="true">⌄</span>
                </button>
                <button
                  type="button"
                  className="desktop-win-btn win-close"
                  onClick={() => {
                    void window.desktopAPI?.closeWindow();
                  }}
                  aria-label="Close desktop window"
                  title="Hide window to Windows System Tray"
                >
                  <span aria-hidden="true">×</span>
                </button>
                <button
                  type="button"
                  className="desktop-win-btn win-exit"
                  onClick={() => {
                    void window.desktopAPI?.exitApplication?.();
                  }}
                  aria-label="Exit Emerald Vortex"
                  title="Exit Emerald Vortex completely"
                >
                  <span aria-hidden="true">⏻</span>
                </button>
              </div>
            )}
          </div>
        </header>

        <main id="main-content" className="app-content-container" tabIndex={-1}>
          {children}
        </main>

        <footer className="app-footer" role="contentinfo">
          <span className="footer-copyright">
            © {new Date().getFullYear()} AcademiaAI · Emerald Vortex Co-Pilot
          </span>
          <span className="footer-standard">
            Tactical Voice HUD · WCAG 2.1 AA Compliant
          </span>
        </footer>
      </div>
    </div>
  );
};
