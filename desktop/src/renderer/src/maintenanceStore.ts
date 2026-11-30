import { create } from 'zustand';
import { bridge } from './bridge';
import type { EngineRequest, MaintenancePhase, MaintenanceResultDTO } from '../../shared/protocol';

type MaintenanceRequest = Extract<EngineRequest, { kind: 'maintenance.inspect' | 'maintenance.backup' | 'maintenance.verify' | 'maintenance.restoreCopy' | 'maintenance.readSource' }>;
export type MaintenanceAction = 'inspect' | 'backup' | 'verify' | 'restoreCopy' | 'readSource';
interface MaintenanceState {
  operationId: string | null;
  action: MaintenanceAction | null;
  phase: MaintenancePhase;
  status: 'idle' | 'running' | 'stopping' | 'success' | 'cancelled' | 'error' | 'unknown';
  result: MaintenanceResultDTO | null;
  error: string | null;
  run: (request: MaintenanceRequest) => Promise<void>;
  cancel: () => Promise<void>;
  refresh: () => Promise<void>;
}
export const useMaintenance = create<MaintenanceState>((set, get) => ({
  operationId: null, action: null, phase: 'preparing', status: 'idle', result: null, error: null,
  run: async request => {
    if (['running', 'stopping', 'unknown'].includes(get().status)) return;
    const operationId = crypto.randomUUID();
    set({ operationId, action: request.kind.slice('maintenance.'.length) as MaintenanceAction,
      phase: 'preparing', status: 'running', result: request.kind === 'maintenance.readSource'
        ? { ...get().result, sourcePreview: undefined } : null, error: null });
    try {
      const result = await bridge.request<MaintenanceResultDTO>({ ...request, operationId }, { timeoutMs: 30 * 60_000 });
      if (get().operationId === operationId) set({ status: 'success', result });
    } catch (error) {
      if (get().operationId !== operationId || !['running', 'stopping'].includes(get().status)) return;
      const message = (error as Error).message;
      const status = /timed out|disconnected/i.test(message) ? 'unknown' : /aborted/i.test(message) ? 'cancelled' : 'error';
      set({ status, error: status === 'cancelled' ? null : message });
    }
  },
  refresh: async () => {
    const operationId = get().operationId;
    if (!operationId) return;
    try {
      const { active } = await bridge.request<{ active: boolean }>({ kind: 'maintenance.status', operationId });
      if (get().operationId === operationId && get().status === 'unknown')
        set(active ? { status: 'running' } : { status: 'error', error: 'Maintenance outcome is unknown. Verify the copy before retrying.' });
    } catch (error) { if (get().operationId === operationId) set({ error: (error as Error).message }); }
  },
  cancel: async () => {
    const { operationId, status } = get();
    if (!operationId || !['running', 'unknown'].includes(status)) return;
    set({ status: 'stopping', error: null });
    try {
      await bridge.request({ kind: 'maintenance.cancel', operationId });
      if (status === 'unknown') {
        const { active } = await bridge.request<{ active: boolean }>({ kind: 'maintenance.status', operationId });
        if (!active && get().operationId === operationId && get().status === 'stopping') {
          set({ status: 'unknown' });
          await get().refresh();
        }
      }
    }
    catch (error) {
      if (get().operationId === operationId) set({ status: 'unknown', error: (error as Error).message });
    }
  },
}));

bridge.onEvent(event => {
  const current = useMaintenance.getState();
  if (event.kind === 'maintenance.progress' && event.operationId === current.operationId) {
    useMaintenance.setState({ phase: event.phase });
  }
  if (event.kind === 'maintenance.finished' && event.operationId === current.operationId) {
    useMaintenance.setState(event.cancelled ? { status: 'cancelled', error: null } : event.error
      ? { status: 'error', error: event.error } : { status: 'success', result: event.result ?? null, error: null });
  }
  if (event.kind === 'engine.disconnected' && ['running', 'stopping'].includes(current.status)) {
    useMaintenance.setState({ status: 'unknown', error: event.reason });
  }
});
