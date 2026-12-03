/** Bản trải nghiệm: quét giám sát lần đầu và nút "Làm lại từ đầu". */
import { backupDb } from '../db/backup.js';
import { seed } from '../db/seed.js';
import { SYSTEM_ACTOR } from '@map/core';
import type { Deps } from '../lib/deps.js';
import { runScan } from '../services/monitoringService.js';
import { scanFindings } from './commands.js';
import { seedDemo } from './demoSeed.js';

export function demoFirstScan(d: Deps) {
  scanFindings(d);
  runScan(d, SYSTEM_ACTOR);
}

/** Xóa sạch dữ liệu rồi nạp lại. Nhật ký chỉ thêm nên phải gỡ, tạo lại trigger trong cùng transaction. */
export function resetDemo(d: Deps) {
  if (!d.config.demo) throw new Error('Chỉ dùng ở bản trải nghiệm.');
  const db = d.db;
  // Sao lưu không được thì dừng, không xóa
  const backup = backupDb(db, 'truoc-lam-lai');
  const trg = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger'").all() as Array<{ name: string; sql: string }>;
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name != '_migrations'").all() as Array<{ name: string }>;
  db.pragma('foreign_keys = OFF');
  try {
    db.transaction(() => {
      for (const t of trg) db.exec(`DROP TRIGGER ${t.name}`);
      for (const t of tables) db.exec(`DELETE FROM ${t.name}`);
      for (const t of trg) db.exec(t.sql);
    })();
  } finally {
    db.pragma('foreign_keys = ON');
  }
  d.sim.openedCif.clear();
  seed(db, d.clock.now());
  seedDemo(d);
  demoFirstScan(d);
  return backup;
}
