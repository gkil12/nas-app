import { BackupService } from './backup-service.js';

let service = null;

/** Start one unref'd maintenance interval for the supplied service (or lazily created singleton). */
export function startScheduler(instance = null, intervalMs) {
  if (service && service.db.isOpen) service.stop();
  service = instance || service || new BackupService();
  service.start(intervalMs);
  return service.timer;
}

export function stopScheduler() {
  if (service) service.stop();
}

export function closeScheduler() {
  if (service) service.close();
  service = null;
}
