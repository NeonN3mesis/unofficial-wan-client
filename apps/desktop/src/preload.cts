import { contextBridge, ipcRenderer } from "electron";
import type {
  BackgroundWatchSettings,
  DesktopPreferences,
  DesktopSimulationSettings,
  DesktopState,
  DesktopDiagnosticsSnapshot
} from "../../../packages/shared/src/index.js";

contextBridge.exposeInMainWorld("desktopBridge", {
  isDesktop: true,
  getState: () => ipcRenderer.invoke("desktop:get-state") as Promise<DesktopState>,
  getDiagnostics: () => ipcRenderer.invoke("desktop:get-diagnostics") as Promise<DesktopDiagnosticsSnapshot>,
  clearDiagnostics: () => ipcRenderer.invoke("desktop:clear-diagnostics") as Promise<DesktopDiagnosticsSnapshot>,
  copyDiagnostics: () => ipcRenderer.invoke("desktop:copy-diagnostics") as Promise<void>,
  getApiHeaders: () => ipcRenderer.invoke("desktop:get-api-headers") as Promise<Record<string, string>>,
  updateSettings: (settings: Partial<BackgroundWatchSettings>) =>
    ipcRenderer.invoke("desktop:update-settings", settings) as Promise<DesktopState>,
  updatePreferences: (preferences: Partial<DesktopPreferences>) =>
    ipcRenderer.invoke("desktop:update-preferences", preferences) as Promise<DesktopState>,
  updateSimulation: (settings: Partial<DesktopSimulationSettings>) =>
    ipcRenderer.invoke("desktop:update-simulation", settings) as Promise<DesktopState>,
  resetSimulation: () => ipcRenderer.invoke("desktop:reset-simulation") as Promise<DesktopState>,
  checkNow: () => ipcRenderer.invoke("desktop:check-now") as Promise<DesktopState>,
  quit: () => ipcRenderer.invoke("desktop:quit") as Promise<void>,
  reportHeartbeat: (details: Record<string, unknown>) =>
    ipcRenderer.send("desktop:renderer-heartbeat", details),
  reportIssue: (details: Record<string, unknown>) =>
    ipcRenderer.send("desktop:renderer-issue", details),
  reportPlaybackEvent: (details: Record<string, unknown>) =>
    ipcRenderer.send("desktop:renderer-playback-event", details),
  onStateChange: (listener: (state: DesktopState) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, state: DesktopState) => listener(state);
    ipcRenderer.on("desktop:state-changed", handler);
    return () => {
      ipcRenderer.removeListener("desktop:state-changed", handler);
    };
  }
});
