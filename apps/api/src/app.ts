/**
 * Ứng dụng Fastify. Mọi lệnh ghi nhận header Idempotency-Key (lặp lại trả đúng phản hồi cũ) và If-Match (version).
 * Lỗi thống nhất: 400 Zod, 401, 403, 404, 409, 422 (msgCode), 504.
 */
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { z, ZodError } from 'zod';
import { AppError, ManualClock, defaultCalendar, forbidden, systemClock, type Actor, type Clock } from '@map/core';
import { openDb, type DB } from './db/index.js';
import { seed as seedDb } from './db/seed.js';
import { Sim } from './sim/index.js';
import { defaultConfig, nowIso, type Config, type Deps } from './lib/deps.js';
import { maActor, maLogin, signToken, staffActor, verifyToken } from './lib/auth.js';
import { loadApplication, loadByCode, loadMerchant, mapRow, requireRole, requireStaff } from './lib/repo.js';
import * as appSvc from './services/applicationService.js';
import * as approval from './services/approvalService.js';
import * as dev from './services/deviceService.js';
import * as crSvc from './services/changeRequestService.js';
import * as mon from './services/monitoringService.js';
import * as views from './serializers/views.js';
import { callTool, listTools } from './mcp/mcpService.js';
import { runJobsOnce } from './jobs/index.js';
import { seedDemo } from './ui/demoSeed.js';
import { buildState } from './ui/state.js';
import { commands, publicCmds } from './ui/commands.js';
import { demoFirstScan, resetDemo } from './ui/demoReset.js';

declare module 'fastify' {
  interface FastifyRequest {
    actor?: Actor;
    rawBody?: string;
  }
}

export interface BuildOptions {
  db?: DB;
  dbPath?: string;
  clock?: Clock;
  config?: Partial<Config>;
  sim?: Sim;
  seed?: boolean;
  logger?: boolean;
}

/** Mật khẩu chung tài khoản cán bộ POC (thay cho IAM ngân hàng). */
export const STAFF_PASSWORD = 'Vtb@1234';

export function buildApp(o: BuildOptions = {}) {
  const db = o.db ?? openDb(o.dbPath ?? ':memory:');
  const clock = o.clock ?? systemClock;
  const d: Deps = { db, clock, cal: defaultCalendar(), sim: o.sim ?? new Sim(), config: defaultConfig(o.config) };
  if (o.seed !== false) seedDb(db, clock.now());
  if (d.config.demo && seedDemo(d)) demoFirstScan(d);
  const app = Fastify({ logger: o.logger ?? false });
  app.decorate('deps', d);

  // Giữ body gốc để kiểm HMAC callback.
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    (req as FastifyRequest).rawBody = body as string;
    try {
      done(null, body ? JSON.parse(body as string) : {});
    } catch {
      done(new AppError(400, 'BAD_REQUEST', 'JSON không hợp lệ.'), undefined);
    }
  });

  app.setErrorHandler((err: any, _req, reply) => {
    if (err instanceof ZodError) return reply.status(400).send({ error: 'VALIDATION', message: 'Dữ liệu không hợp lệ.', details: err.issues });
    if (err instanceof AppError) return reply.status(err.status).send(err.toJSON());
    if (err?.code === 'SQLITE_CONSTRAINT_UNIQUE' || err?.code === 'SQLITE_CONSTRAINT_TRIGGER')
      return reply.status(409).send({ error: 'CONFLICT', message: 'Dữ liệu trùng hoặc đã thay đổi. Tải lại rồi thử lại.' });
    if (err?.statusCode && err.statusCode < 500) return reply.status(err.statusCode).send({ error: 'BAD_REQUEST', message: err.message });
    app.log.error(err);
    return reply.status(500).send({ error: 'INTERNAL', message: 'Lỗi hệ thống.' });
  });

  // ------------------------------------------------------------ xác thực
  app.addHook('onRequest', async (req) => {
    const h = req.headers.authorization;
    if (!h?.startsWith('Bearer ')) return;
    const t = verifyToken(d, h.slice(7));
    if (!t) return;
    req.actor = (t.kind === 'STAFF' ? staffActor(d, t.sub) : maActor(d, t.sub)) ?? undefined;
  });
  const need = (req: FastifyRequest, kind?: 'STAFF' | 'MA'): Actor => {
    if (!req.actor) throw new AppError(401, 'UNAUTHORIZED', 'Đăng nhập để tiếp tục.');
    if (kind === 'STAFF') requireStaff(req.actor);
    if (kind === 'MA' && req.actor.kind !== 'MA') throw forbidden('Chức năng dành cho khách hàng trên MA.');
    // Bản sao: vai trò MA gán theo ngữ cảnh merchant từng request.
    return { ...req.actor };
  };

  // ------------------------------------------------------------ idempotency
  /** Bọc lệnh ghi: Idempotency-Key lặp lại trả lại phản hồi đã lưu. */
  const write =
    (kind: 'STAFF' | 'MA' | 'ANY', fn: (actor: Actor, req: FastifyRequest) => unknown | Promise<unknown>, status = 200) =>
    async (req: FastifyRequest, reply: FastifyReply) => {
      const actor = need(req, kind === 'ANY' ? undefined : kind);
      const key = req.headers['idempotency-key'] as string | undefined;
      const route = `${req.method} ${req.url}`;
      if (key) {
        const hit = db.prepare('SELECT * FROM idempotency WHERE key = ? AND actor_id = ?').get(key, actor.id) as any;
        if (hit) {
          if (hit.route !== route) throw new AppError(422, 'IDEMPOTENCY_KEY_REUSED', 'Idempotency-Key đã dùng cho lệnh khác.');
          return reply.status(hit.status_code).header('idempotent-replay', 'true').send(JSON.parse(hit.response));
        }
      }
      const out = await fn(actor, req);
      if (key)
        db.prepare('INSERT OR IGNORE INTO idempotency (key, actor_id, route, status_code, response, created_at) VALUES (?,?,?,?,?,?)').run(
          key, actor.id, route, status, JSON.stringify(out ?? null), nowIso(d),
        );
      return reply.status(status).send(out);
    };
  const read = (kind: 'STAFF' | 'MA' | 'ANY', fn: (actor: Actor, req: FastifyRequest) => unknown) => async (req: FastifyRequest) =>
    fn(need(req, kind === 'ANY' ? undefined : kind), req);
  const P = (req: FastifyRequest) => req.params as Record<string, string>;
  const B = (req: FastifyRequest) => ({ ...((req.body as any) ?? {}), ifMatch: req.headers['if-match'] ?? (req.body as any)?.ifMatch });
  const Q = (req: FastifyRequest) => req.query as Record<string, string>;

  // ------------------------------------------------------------ chung
  app.get('/api/health', async () => ({ ok: true, time: nowIso(d), db: !!db.prepare('SELECT 1 AS x').get() }));

  app.post('/api/mm/auth/login', async (req) => {
    const b = z.object({ username: z.string().min(1), password: z.string().min(1) }).parse(req.body);
    const a = staffActor(d, b.username);
    if (!a || b.password !== STAFF_PASSWORD) throw new AppError(401, 'UNAUTHORIZED', 'Sai tên đăng nhập hoặc mật khẩu.');
    return { token: signToken(d, a.id, 'STAFF'), user: a };
  });
  app.post('/api/ma/auth/login', async (req) => {
    const b = z.object({ phone: z.string().regex(/^0\d{9}$/), password: z.string().min(1) }).parse(req.body);
    return maLogin(d, b.phone, b.password);
  });
  app.get('/api/me', read('ANY', (a) => a));

  // ------------------------------------------------------------ MA: onboarding
  app.post('/api/ma/applications', write('MA', (a, r) => appSvc.createMa(d, a, r.body).then((x: any) => withMaView(x, a)), 201));
  app.get('/api/ma/applications', read('MA', (a) => (db.prepare('SELECT * FROM applications WHERE owner_phone = ? ORDER BY created_at DESC').all(a.id).map(mapRow) as any[]).map((x) => views.maApplicationView(d, x, a))));
  app.get('/api/ma/applications/:code', read('MA', (a, r) => views.maApplicationView(d, loadApplication(d, P(r).code, a), a)));
  app.patch('/api/ma/applications/:code', write('MA', (a, r) => appSvc.updateMa(d, a, P(r).code, r.body).then((x: any) => withMaView(x, a))));
  app.post('/api/ma/applications/:code/documents', write('MA', (a, r) => appSvc.uploadDocument(d, a, P(r).code, r.body).then((x: any) => withMaView(x, a))));
  app.post('/api/ma/applications/:code/sign', write('MA', (a, r) => withMaView(appSvc.maSign(d, a, P(r).code, r.body ?? {}), a)));
  app.post('/api/ma/applications/:code/withdraw-branch', write('MA', (a, r) => withMaView(appSvc.maWithdrawBranch(d, a, P(r).code), a)));
  app.post('/api/ma/applications/:code/resubmit', write('MA', (a, r) => views.maApplicationView(d, appSvc.resubmit(d, a, P(r).code, r.body ?? {}), a)));

  function withMaView(x: any, a: Actor) {
    if (!x) return x;
    const appRow = x.application ?? (x.code && x.status ? x : null);
    if (!appRow) return x;
    const v = views.maApplicationView(d, appRow, a);
    return x.application ? { ...x, application: v } : v;
  }

  // MA: merchant, yêu cầu, giao lắp, bổ sung
  const myMerchants = (a: Actor) =>
    (db.prepare("SELECT m.* FROM merchants m JOIN memberships s ON s.merchant_id = m.id WHERE s.phone = ? AND s.status = 'ACTIVE'").all(a.id).map(mapRow) as any[]);
  app.get('/api/ma/merchants', read('MA', (a) => myMerchants(a).map((m) => views.maMerchantView(d, m))));
  app.get('/api/ma/merchants/:mid', read('MA', (a, r) => views.maMerchantView(d, loadMerchant(d, P(r).mid, a))));
  const maCr = (a: Actor, r: FastifyRequest, mid: string) => {
    const x: any = crSvc.createChangeRequest(d, a, mid, r.body ?? {});
    return { ...x, changeRequest: views.crView(d, x.changeRequest, a) };
  };
  app.post('/api/ma/change-requests', write('MA', (a, r) => maCr(a, r, z.object({ mid: z.string() }).passthrough().parse(r.body).mid), 201));
  app.post('/api/ma/merchants/:mid/change-requests', write('MA', (a, r) => maCr(a, r, P(r).mid), 201));
  app.get('/api/ma/change-requests', read('MA', (a) => crSvc.listChangeRequests(d, a).map((c) => views.crView(d, c, a))));
  app.get('/api/ma/change-requests/:code', read('MA', (a, r) => views.crView(d, loadByCode(d, 'change_requests', P(r).code, a, 'yêu cầu'), a)));
  app.get('/api/ma/install-requests', read('MA', (a) =>
    myMerchants(a).flatMap((m) => (db.prepare('SELECT * FROM install_requests WHERE merchant_id = ? ORDER BY created_at DESC').all(m.id).map(mapRow) as any[]).map((x) => views.installView(d, x, a)))));
  app.post('/api/ma/install-requests/:code/confirm', write('MA', (a, r) => dev.customerConfirm(d, a, P(r).code, r.body ?? {})));
  app.get('/api/ma/supplements', read('MA', (a) =>
    myMerchants(a).flatMap((m) => db.prepare('SELECT code, title, body, due_at AS dueAt, status, submitted_at AS submittedAt, created_at AS createdAt FROM supplement_requests WHERE merchant_id = ? ORDER BY created_at DESC').all(m.id))));
  app.post('/api/ma/supplements/:code/submit', write('MA', (a, r) => mon.customerSupplement(d, a, P(r).code, z.object({ files: z.array(z.string()).min(1), note: z.string().optional() }).parse(r.body))));
  /** UC-MA-15 Hồ sơ của tôi (BR-29): hồ sơ, yêu cầu, giao lắp, bổ sung, mọi kênh, mọi làn. */
  app.get('/api/ma/my-records', read('MA', (a) => {
    const ms = myMerchants(a);
    const apps = (db.prepare('SELECT * FROM applications WHERE owner_phone = ? OR merchant_id IN (SELECT merchant_id FROM memberships WHERE phone = ?)').all(a.id, a.id).map(mapRow) as any[])
      .map((x) => ({ kind: 'HS', ...pick(views.maApplicationView(d, x, a), ['code', 'status', 'statusText', 'createdAt']) }));
    const crs = crSvc.listChangeRequests(d, a).map((c) => ({ kind: 'YC', code: c.code, title: c.title, status: c.status, statusText: c.stateText, createdAt: c.createdAt }));
    const ins = ms.flatMap((m) => db.prepare('SELECT code, kind, status, created_at AS createdAt FROM install_requests WHERE merchant_id = ?').all(m.id) as any[])
      .map((x) => ({ kind: x.kind, code: x.code, status: x.status, statusText: views.installView(d, { ...x }, a).statusText, createdAt: x.createdAt }));
    const rs = ms.flatMap((m) => db.prepare('SELECT code, title, status, created_at AS createdAt FROM supplement_requests WHERE merchant_id = ?').all(m.id) as any[]).map((x) => ({ kind: 'RS', ...x }));
    return [...apps, ...crs, ...ins, ...rs].sort((x: any, y: any) => String(y.createdAt).localeCompare(String(x.createdAt)));
  }));

  // ------------------------------------------------------------ MM: onboarding
  app.get('/api/mm/lookup', read('STAFF', (a, r) => appSvc.mmLookup(d, a, z.object({ idNo: z.string().min(9) }).parse(r.query).idNo)));
  app.post('/api/mm/applications', write('STAFF', (a, r) => appSvc.createMm(d, a, r.body ?? {}).then((x: any) => ({ ...x, application: views.mmApplicationView(d, x.application ?? x, a) })), 201));
  app.get('/api/mm/applications', read('STAFF', (a, r) => {
    const q = Q(r);
    return (db.prepare('SELECT * FROM applications ORDER BY created_at DESC').all().map(mapRow) as any[])
      .filter((x) => ['TSC_RM', 'TSC_KSV', 'TSC_ADMIN'].includes(a.role) || x.branchCode === a.branch)
      .filter((x) => x.status !== 'draft' && (!q.status || x.status === q.status) && (!q.lane || x.lane === q.lane))
      .map((x) => views.mmApplicationView(d, x, a))
      .filter((x) => q.mine !== 'true' || x.allowedActions.length)
      .map(({ history: _h, ...x }) => x);
  }));
  app.get('/api/mm/applications/:code', read('STAFF', (a, r) => views.mmApplicationView(d, loadApplication(d, P(r).code, a), a)));
  const mmApp = (a: Actor, code: string, x: any) => ({ ...x, application: views.mmApplicationView(d, loadApplication(d, code, a), a) });
  const appActions: Record<string, (a: Actor, code: string, b: any) => any> = {
    send: (a, c, b) => appSvc.mmSend(d, a, c, b),
    'cif-confirm': (a, c) => appSvc.cifConfirm(d, a, c),
    'advice-confirm': (a, c, b) => appSvc.adviceConfirm(d, a, c, b),
    'branch-paper-upload': (a, c, b) => appSvc.branchPaperUpload(d, a, c, b),
    'customer-not-sign': (a, c, b) => appSvc.customerNotSign(d, a, c, b),
    'reassign-device': (a, c, b) => dev.reassignDevice(d, a, c, b),
    'rm-submit': (a, c, b) => approval.rmSubmit(d, c, a, b),
    'bank-sign': (a, c, b) => approval.bankSign(d, 'APPLICATION', c, a, b),
    'bank-paper-upload': (a, c, b) => approval.bankPaperUpload(d, 'APPLICATION', c, a, b),
    approve: (a, c, b) => approval.approve(d, 'APPLICATION', c, a, b),
    'rmv-submit': (a, c, b) => approval.rmvSubmit(d, 'APPLICATION', c, a, b),
    'rmv-return-branch': (a, c, b) => approval.rmvReturnBranch(d, 'APPLICATION', c, a, b),
    'return-rmv': (a, c, b) => approval.tscReturnRmv(d, 'APPLICATION', c, a, b),
    return: (a, c, b) => approval.returnToCustomer(d, c, a, b),
    reject: (a, c, b) => approval.reject(d, 'APPLICATION', c, a, b),
  };
  /** RM tải giấy tờ (OCR, BR-03 đến BR-05) khi core banking chưa có bản còn hiệu lực (MSG-M02). */
  app.post('/api/mm/applications/:code/documents', write('STAFF', async (a, r) => {
    requireRole(a, ['RM']);
    const out: any = await appSvc.uploadDocument(d, a, P(r).code, r.body ?? {});
    return mmApp(a, P(r).code, { result: out.result });
  }));
  app.post('/api/mm/applications/:code/:action', write('STAFF', (a, r) => {
    const { code, action } = P(r);
    const f = appActions[action];
    if (!f) throw new AppError(404, 'NOT_FOUND', 'Không có thao tác này.');
    const out = f(a, code, B(r));
    return mmApp(a, code, stripEntity(out));
  }));
  app.put('/api/mm/applications/:code/rmv-draft', write('STAFF', (a, r) => mmApp(a, P(r).code, stripEntity(approval.rmvSaveDraft(d, 'APPLICATION', P(r).code, a, B(r))))));
  app.post('/api/mm/sign/batch', write('STAFF', (a, r) => {
    const b = z.object({ items: z.array(z.object({ type: z.enum(['APPLICATION', 'CHANGE_REQUEST']), code: z.string() })).min(1), certificate: z.string().optional() }).parse(r.body);
    return approval.bankSignBatch(d, a, b.items, { certificate: b.certificate });
  }));

  // MM: yêu cầu sau onboarding
  app.post('/api/mm/change-requests', write('STAFF', (a, r) => crSvc.createChangeRequest(d, a, (r.body as any)?.mid ?? '', r.body ?? {})));
  app.get('/api/mm/change-requests', read('STAFF', (a, r) => crSvc.listChangeRequests(d, a, Q(r)).map((c) => views.crView(d, c, a)).map(({ history: _h, ...x }: any) => x)));
  app.get('/api/mm/change-requests/:code', read('STAFF', (a, r) => views.crView(d, loadByCode(d, 'change_requests', P(r).code, a, 'yêu cầu'), a)));
  const crActions: Record<string, (a: Actor, code: string, b: any) => any> = {
    'paper-upload': (a, c, b) => crSvc.custPaperUpload(d, a, c, b),
    'bank-sign': (a, c, b) => approval.bankSign(d, 'CHANGE_REQUEST', c, a, b),
    'bank-paper-upload': (a, c, b) => approval.bankPaperUpload(d, 'CHANGE_REQUEST', c, a, b),
    approve: (a, c, b) => approval.approve(d, 'CHANGE_REQUEST', c, a, b),
    'rmv-submit': (a, c, b) => approval.rmvSubmit(d, 'CHANGE_REQUEST', c, a, b),
    'rmv-return-branch': (a, c, b) => approval.rmvReturnBranch(d, 'CHANGE_REQUEST', c, a, b),
    'return-rmv': (a, c, b) => approval.tscReturnRmv(d, 'CHANGE_REQUEST', c, a, b),
    reject: (a, c, b) => approval.reject(d, 'CHANGE_REQUEST', c, a, b),
  };
  app.post('/api/mm/change-requests/:code/:action', write('STAFF', (a, r) => {
    const { code, action } = P(r);
    const f = crActions[action];
    if (!f) throw new AppError(404, 'NOT_FOUND', 'Không có thao tác này.');
    const out = stripEntity(f(a, code, B(r)));
    return { ...out, changeRequest: views.crView(d, loadByCode(d, 'change_requests', code, a, 'yêu cầu'), a) };
  }));
  app.put('/api/mm/change-requests/:code/rmv-draft', write('STAFF', (a, r) => stripEntity(approval.rmvSaveDraft(d, 'CHANGE_REQUEST', P(r).code, a, B(r)))));

  // MM: giao lắp, thiết bị
  app.get('/api/mm/install-requests', read('STAFF', (a, r) =>
    (db.prepare('SELECT * FROM install_requests ORDER BY created_at DESC').all().map(mapRow) as any[])
      .filter((x) => ['TSC_RM', 'TSC_KSV', 'TSC_ADMIN'].includes(a.role) || x.branchCode === a.branch)
      .filter((x) => (!Q(r).kind || x.kind === Q(r).kind) && (!Q(r).status || x.status === Q(r).status))
      .map((x) => views.installView(d, x, a))));
  app.get('/api/mm/install-requests/:code', read('STAFF', (a, r) => views.installView(d, dev.loadInstall(d, P(r).code, a), a)));
  const insActions: Record<string, (a: Actor, code: string, b: any) => any> = {
    assign: (a, c, b) => dev.assignDevice(d, a, c, b),
    appointment: (a, c, b) => dev.appointment(d, a, c, b),
    handover: (a, c, b) => dev.handover(d, a, c, b),
    done: (a, c, b) => dev.handover(d, a, c, b),
  };
  app.post('/api/mm/install-requests/:code/:action', write('STAFF', async (a, r) => {
    const { code, action } = P(r);
    if (action === 'resend') {
      requireRole(a, ['RM', 'GDV']);
      dev.loadInstall(d, code, a);
      return dev.sendPartnerOrder(d, code);
    }
    const f = insActions[action];
    if (!f) throw new AppError(404, 'NOT_FOUND', 'Không có thao tác này.');
    const out = f(a, code, B(r));
    return { ...out, install: views.installView(d, dev.loadInstall(d, code, a), a) };
  }));
  app.get('/api/mm/devices', read('STAFF', (a, r) =>
    db.prepare('SELECT * FROM devices WHERE (? IS NULL OR stock_branch = ?) AND (? IS NULL OR status = ?) ORDER BY serial')
      .all(a.branch ?? null, a.branch ?? null, Q(r).status ?? null, Q(r).status ?? null)));

  // MM: merchant
  app.get('/api/mm/merchants', read('STAFF', (a) =>
    (db.prepare('SELECT * FROM merchants ORDER BY created_at DESC').all().map(mapRow) as any[]).filter((m) => ['TSC_RM', 'TSC_KSV', 'TSC_ADMIN'].includes(a.role) || m.branchCode === a.branch)));
  app.get('/api/mm/merchants/:mid', read('STAFF', (a, r) => views.mmMerchantView(d, loadMerchant(d, P(r).mid, a))));

  // MM: giám sát
  app.get('/api/mm/alerts', read('STAFF', (a, r) => mon.listAlerts(d, a, Q(r))));
  app.get('/api/mm/alerts/:code', read('STAFF', (a, r) => views.alertView(d, loadByCode(d, 'alerts', P(r).code, a, 'cảnh báo'), a)));
  app.post('/api/mm/alerts/:code/:action', write('STAFF', (a, r) => mon.alertAction(d, a, P(r).code, P(r).action, B(r))));
  app.get('/api/mm/scan-config', read('STAFF', (a) => {
    requireRole(a, ['TSC_KSV', 'TSC_ADMIN', 'TSC_RM', 'KSV', 'RM']);
    return mon.getScanConfig(d);
  }));
  app.put('/api/mm/scan-config', write('STAFF', (a, r) => mon.updateScanConfig(d, a, z.object({
    cycleX: z.number().optional(), cycleV: z.number().optional(), cycleD: z.number().optional(), samplePct: z.number().optional(),
    rules: z.array(z.string()).optional(), events: z.array(z.string()).optional(), version: z.number().optional(),
  }).parse(r.body))));
  app.post('/api/mm/scan/run', write('STAFF', (a) => mon.runScan(d, a)));

  // ------------------------------------------------------------ giao diện (dữ liệu theo cấu trúc mockup, lệnh gọi service lõi)
  app.get('/api/ui/state', async (req) => {
    const side = z.enum(['MA', 'MM', 'EF']).parse(Q(req).side);
    // eFast là hệ thống ngoài được giả lập: không có phiên, chỉ trả hồ sơ, văn bản đang chờ của chính luồng eFast
    if (side === 'EF' && !d.config.simApi) throw new AppError(404, 'NOT_FOUND', 'Không tìm thấy.');
    if (side === 'MM') return buildState(d, need(req, 'STAFF'), side);
    return buildState(d, side === 'MA' && req.actor?.kind === 'MA' ? req.actor : null, side);
  });
  app.post('/api/ui/cmd/:name', write('ANY', async (a, r) => {
    const f = Object.hasOwn(commands, P(r).name) ? commands[P(r).name] : null;
    if (!f) throw new AppError(404, 'NOT_FOUND', 'Không có thao tác này.');
    return stripEntity(await f(d, a, (r.body as any) ?? {}));
  }));
  app.post('/api/ui/public/:name', async (req) => {
    const n = P(req).name;
    const f = Object.hasOwn(publicCmds, n) ? publicCmds[n] : null;
    // Các lệnh này nhận OTP giả lập (6 số bất kỳ) nên chỉ mở ở bản trải nghiệm
    if (!f || !d.config.demo) throw new AppError(404, 'NOT_FOUND', 'Không có thao tác này.');
    return f(d, (req.body as any) ?? {});
  });
  if (d.config.demo) {
    /** Thanh "Đóng vai" của bản trải nghiệm: cấp phiên cán bộ mẫu theo vai. */
    const ROLE_USER: Record<string, string> = { RM: 'rm.hn', KSV: 'ksv.hn', BGD: 'bgd.hn', TSCR: 'tsc.rm', TSC: 'tsc.vht', TSCA: 'tsc.admin' };
    app.post('/api/ui/demo/staff', async (req) => {
      const b = z.object({ role: z.enum(['RM', 'KSV', 'BGD', 'TSCR', 'TSC', 'TSCA']) }).parse(req.body);
      return { token: signToken(d, ROLE_USER[b.role], 'STAFF') };
    });
    /** Nút Làm lại từ đầu. */
    app.post('/api/ui/demo/reset', async () => { const f = resetDemo(d); if (f) app.log.info(`Đã sao lưu trước khi làm lại: ${f}`); return { ok: true }; });
    /** Xem phía khách hàng từ MM, vào MA sau liên kết eFast. */
    app.post('/api/ui/demo/customer', async (req) => {
      const b = z.object({ phone: z.string().regex(/^0\d{9}$/) }).parse(req.body);
      if (!maActor(d, b.phone)) throw new AppError(404, 'NOT_FOUND', 'Khách hàng chưa có tài khoản MA.');
      return { token: signToken(d, b.phone, 'MA') };
    });
  }

  // ------------------------------------------------------------ callbacks (HMAC, chống lặp)
  const verifyHmac = (req: FastifyRequest) => {
    const sig = String(req.headers['x-signature'] ?? '');
    const exp = createHmac('sha256', d.config.callbackSecret).update(req.rawBody ?? '').digest('hex');
    if (sig.length !== exp.length || !timingSafeEqual(Buffer.from(sig), Buffer.from(exp))) throw new AppError(401, 'BAD_SIGNATURE', 'Sai chữ ký callback.');
  };
  const inbox = (source: string, key: string, payload: unknown, fn: () => unknown) => {
    const hit = db.prepare('SELECT result FROM callback_inbox WHERE idempotency_key = ?').get(key) as any;
    if (hit) return { duplicate: true, result: JSON.parse(hit.result ?? 'null') };
    const result = fn();
    db.prepare('INSERT INTO callback_inbox (idempotency_key, source, payload, result, received_at) VALUES (?,?,?,?,?)').run(key, source, JSON.stringify(payload), JSON.stringify(result ?? null), nowIso(d));
    return { duplicate: false, result };
  };
  app.post('/callbacks/sign', async (req) => {
    verifyHmac(req);
    const b = z.object({ idempotencyKey: z.string().min(1), signRequestId: z.string(), result: z.enum(['SIGNED', 'REJECTED']) }).parse(req.body);
    return inbox('SIGN', b.idempotencyKey, b, () => stripEntity(crSvc.handleSignResult(d, b.signRequestId, b.result)));
  });
  app.post('/callbacks/partner/:kind', async (req) => {
    verifyHmac(req);
    const b = z.object({ idempotencyKey: z.string().min(1), code: z.string(), event: z.enum(['order.accepted', 'order.installed', 'speaker.connected']), data: z.record(z.any()).optional() }).parse(req.body);
    return inbox(`PARTNER_${P(req).kind.toUpperCase()}`, b.idempotencyKey, b, () => {
      const r = dev.applyPartnerEvent(d, b.code, b.event, b.data ?? {});
      return { to: r.to, message: r.message };
    });
  });

  // ------------------------------------------------------------ MCP nội bộ
  app.get('/internal/mcp/tools', read('STAFF', (a) => listTools(a)));
  app.post('/internal/mcp/call', write('ANY', (a, r) => {
    const b = z.object({ tool: z.string(), args: z.record(z.any()).optional() }).parse(r.body);
    return callTool(d, a, b.tool, b.args ?? {});
  }));

  // ------------------------------------------------------------ giả lập (demo)
  if (d.config.simApi) {
    const signBody = (body: unknown) => {
      const raw = JSON.stringify(body);
      return { raw, sig: createHmac('sha256', d.config.callbackSecret).update(raw).digest('hex') };
    };
    app.decorate('signCallback', signBody);
    app.post('/api/sim/sign/:id', async (req) => {
      const b = z.object({ result: z.enum(['SIGNED', 'REJECTED']).default('SIGNED') }).parse(req.body ?? {});
      return stripEntity(crSvc.handleSignResult(d, P(req).id, b.result));
    });
    app.post('/api/sim/events', async (req) => {
      const b = z.object({ mid: z.string(), eventType: z.string(), detail: z.string().optional() }).parse(req.body);
      return mon.addSimEvent(d, b.mid, b.eventType, b.detail);
    });
    app.post('/api/sim/partner/:code/:event', async (req) => {
      const ev = P(req).event;
      const map: Record<string, string> = { accepted: 'order.accepted', installed: 'order.installed', connected: 'speaker.connected' };
      const r = dev.applyPartnerEvent(d, P(req).code, map[ev] ?? ev, (req.body as any) ?? {});
      return { to: r.to, message: r.message };
    });
    app.post('/api/sim/system', async (req) => {
      const b = z.object({ system: z.string(), down: z.boolean().optional(), latencyMs: z.number().optional() }).parse(req.body);
      if (b.down) d.sim.down.add(b.system as any);
      else d.sim.down.delete(b.system as any);
      if (b.latencyMs != null) d.sim.latency.set(b.system as any, b.latencyMs);
      return { down: [...d.sim.down] };
    });
    app.post('/api/sim/clock', async (req) => {
      if (!(clock instanceof ManualClock)) throw new AppError(409, 'CLOCK_FIXED', 'Máy chủ đang dùng đồng hồ hệ thống (đặt MAP_MANUAL_CLOCK=1).');
      const b = z.object({ set: z.string().optional(), advanceMinutes: z.number().optional(), advanceDays: z.number().optional() }).parse(req.body);
      if (b.set) clock.set(b.set);
      if (b.advanceMinutes) clock.advanceMinutes(b.advanceMinutes);
      if (b.advanceDays) clock.advanceDays(b.advanceDays);
      return { now: nowIso(d) };
    });
    /** Giả lập chi nhánh mở CIF, tài khoản thanh toán trên core cho khách hàng chưa có CIF (TC-12). */
    app.post('/api/sim/open-cif', async (req) => {
      const b = z.object({ taxCode: z.string().min(1), branch: z.string().default('HN') }).parse(req.body);
      const n = String(Date.now()).slice(-6);
      const v = { cif: `3009${n}`, accounts: [{ no: `11100${n}1`, branches: [b.branch] }] };
      d.sim.openedCif.set(b.taxCode, v);
      return v;
    });
    app.post('/api/sim/jobs/run', async () => runJobsOnce(d));
    app.get('/api/sim/outbox', async () => db.prepare('SELECT * FROM outbox ORDER BY id DESC LIMIT 100').all());
  }

  return { app, deps: d };
}

function stripEntity(x: any) {
  if (!x || typeof x !== 'object') return x;
  const { entity: _e, application: _a, ...rest } = x;
  return rest;
}

function pick<T extends Record<string, any>>(o: T, keys: string[]) {
  return Object.fromEntries(keys.map((k) => [k, o[k]]));
}

export type App = FastifyInstance;
