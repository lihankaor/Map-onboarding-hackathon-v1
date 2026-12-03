/** npm run backup: sao lưu ngay. npm run restore -- <file>: khôi phục (phải dừng server trước). */
import { copyFileSync, existsSync, rmSync } from 'node:fs';
import Database from 'better-sqlite3';
import { backupDb } from './backup.js';

const file = process.env.MAP_DB ?? (process.env.MAP_DEMO === '0' ? 'data/map.db' : 'data/map-demo.db');
const [mode, src] = process.argv.slice(2);
const stop = (m: string): never => { console.error(m); process.exit(1); };

if (mode === 'restore') {
  if (!src || !existsSync(src)) stop('Chỉ ra file sao lưu: npm run restore -- data/backups/<tên file>.db');
  const port = process.env.PORT ?? 3000;
  const live = await fetch(`http://localhost:${port}/api/health`).then(() => true, () => false);
  if (live) stop(`Server đang chạy ở cổng ${port}. Dừng server rồi khôi phục.`);
  const b = new Database(src, { readonly: true });
  const ok = b.pragma('integrity_check', { simple: true }) === 'ok' && !!b.prepare("SELECT 1 FROM sqlite_master WHERE name = 'applications'").get();
  b.close();
  if (!ok) stop('File sao lưu hỏng hoặc không phải dữ liệu MAP.');
  if (existsSync(file)) {
    const cur = new Database(file);
    console.log('Đã giữ dữ liệu hiện tại:', backupDb(cur, 'truoc-khoi-phuc'));
    cur.close();
  }
  // Bản sao lưu có thể vừa bị dọn vì quá 20 bản
  if (!existsSync(src)) stop('File sao lưu không còn, chưa thay đổi dữ liệu.');
  for (const x of ['', '-wal', '-shm']) rmSync(file + x, { force: true });
  copyFileSync(src, file);
  console.log(`Đã khôi phục ${src} vào ${file}. Chạy lại: npm start`);
} else {
  if (!existsSync(file)) stop(`Chưa có ${file}.`);
  const db = new Database(file);
  console.log('Đã sao lưu:', backupDb(db, 'thu-cong'));
  db.close();
}
