import { appendFile } from 'node:fs';
import { join } from 'node:path';
import { Notification } from 'electron';
import { ForwardDParity } from '../scheduler/forwardDParity';
import type { AppDatabase } from '../storage/database';

export function createForwardDParity(db: AppDatabase, directory: string) {
  return new ForwardDParity(() => db.readForwardDCheckpoint(), message => {
    appendFile(join(directory, 'forward-d-parity.jsonl'), JSON.stringify({ at: Date.now(), message }) + '\n',
      { mode: 0o600 }, error => { if (error) console.warn('[双 D] 本地校验日志不可写'); });
  }, body => {
    if (!Notification.isSupported()) return;
    const notice = new Notification({ title: 'VolPulse 系统校验 · 双 D 模拟异常', body, silent: true });
    notice.on('failed', () => console.warn('[双 D] 系统通知投递失败'));
    notice.show();
  });
}
