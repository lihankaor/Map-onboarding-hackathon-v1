/** Sao lưu SQLite ra data/backups (cạnh file dữ liệu), giữ 20 bản mới nhất. VACUUM INTO chép cả phần còn trong WAL, không cần dừng server. */
import { existsSync, mkdirSync, readdirSync, unlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { DB } from './index.js';

export const KEEP = 20;

/** Trả đường dẫn bản sao; DB trong bộ nhớ (test) thì không sao lưu. Lỗi thì ném ra để bên gọi dừng lại. */
export function backupDb(db: DB, reason: string, now = new Date()): string | null {
  if (db.memory) return null;
  const dir = join(dirname(db.name), 'backups');
  const prefix = basename(db.name).replace(/\.db$/, '');
  mkdirSync(dir, { recursive: true });
  const t = new Date(now.getTime() + 7 * 3_600_000).toISOString().slice(0, 23).replace(/[-:.]/g, '').replace('T', '-');
  const file = join(dir, `${prefix}-${t}-${reason}.db`);
  if (existsSync(file)) throw new Error(`Đã có bản sao lưu ${file}.`);
  db.prepare('VACUUM INTO ?').run(file);
  const mine = readdirSync(dir).filter((f) => new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-\\d{8}-\\d{9}-.*\\.db$`).test(f)).sort();
  for (const f of mine.slice(0, -KEEP)) unlinkSync(join(dir, f));
  return file;
}
