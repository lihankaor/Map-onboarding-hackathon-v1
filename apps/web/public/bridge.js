/* Nối giao diện mockup với backend MAP.
   - Dữ liệu nghiệp vụ (hồ sơ, merchant, yêu cầu, giao lắp, cảnh báo) lấy từ GET /api/ui/state, không lưu ở trình duyệt.
   - Thao tác nghiệp vụ gọi POST /api/ui/cmd/<lệnh>; backend kiểm tra vai trò, trạng thái, rồi trả kết quả.
   - Trình duyệt chỉ giữ: màn đang mở, biểu mẫu đang nhập, phiên đăng nhập. */
/* global S:writable, ACT, MODAL, OTP_CB:writable */

const LKEY = 'map-ui-1';
let LOC = { ui: null, tok: {}, users: {}, inst: {}, ef: {} };
try { LOC = Object.assign(LOC, JSON.parse(localStorage.getItem(LKEY) || '{}')); } catch (e) { /* trình duyệt chặn lưu trữ */ }
let LAST_OTP = ''; let LOADED = ''; let LAST_JSON = ''; let BUSY = false; let DRAFT_SENT = {}; let DRAFT_T = null; let MON_JSON = ''; let LOADING = null;
const clone = (x) => (x == null ? x : JSON.parse(JSON.stringify(x)));

/* ---------- gọi API ---------- */
async function api(method, url, body, token) {
  const h = {}; if (token) h.authorization = 'Bearer ' + token; if (body !== undefined) h['content-type'] = 'application/json';
  if (method !== 'GET') h['idempotency-key'] = Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
  let r; try { r = await fetch(url, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }); } catch (e) { throw new Error('Không kết nối được máy chủ MAP. Kiểm tra backend đang chạy.'); }
  const t = await r.text(); let j = null; try { j = t ? JSON.parse(t) : null; } catch (e) { j = null; }
  if (!r.ok) { const err = new Error((j && j.message) || 'Lỗi ' + r.status); err.status = r.status; throw err; }
  return j;
}
const pub = (name, body) => api('POST', '/api/ui/public/' + name, body || {});
async function token(force) {
  const side = S.ui.side;
  if (side === 'MM') { const k = 'MM:' + S.ui.role; if (!LOC.tok[k] || force) { LOC.tok[k] = (await api('POST', '/api/ui/demo/staff', { role: S.ui.role })).token; } return LOC.tok[k]; }
  if (side === 'MA' && S.ui.acct) { const k = 'MA:' + S.ui.acct; if (!LOC.tok[k] || force) { if (force) throw new Error('Phiên đăng nhập đã hết hạn.'); LOC.tok[k] = (await api('POST', '/api/ui/demo/customer', { phone: S.ui.acct })).token; } return LOC.tok[k]; }
  return null;
}
const sessKey = () => S.ui.side + ':' + (S.ui.side === 'MM' ? S.ui.role : S.ui.side === 'MA' ? (S.ui.acct || '') : '');

/* Chạy một lệnh: chặn bấm lặp, báo lỗi của backend, tải lại trạng thái rồi mới chạy bước tiếp theo trên màn hình */
async function act(fn, after) {
  if (BUSY) return; BUSY = true; document.body.style.cursor = 'progress';
  try { const r = await fn(); await refresh(true); BUSY = false; if (after) after(r || {}); else render(); } catch (e) { toast(e.message); try { if (e.status === 401 || e.status === 409) await refresh(true); } catch (x) { /* giữ màn hình hiện tại */ } render(); } finally { BUSY = false; document.body.style.cursor = ''; }
}
async function call(name, body) {
  try { return await api('POST', '/api/ui/cmd/' + name, body || {}, await token()); } catch (e) { if (e.status !== 401 || S.ui.side !== 'MM') throw e; return api('POST', '/api/ui/cmd/' + name, body || {}, await token(true)); }
}
const cmd = (name, body, after) => act(() => call(name, body), after);

/* ---------- trạng thái ---------- */
async function fetchState() {
  const u = '/api/ui/state?side=' + S.ui.side; let t = await token();
  try { return await api('GET', u, undefined, t); } catch (e) { if (e.status !== 401) throw e; if (S.ui.side === 'MM') { t = await token(true); return api('GET', u, undefined, t); } throw e; }
}
async function refresh(quiet) {
  const key = sessKey(); const st = await fetchState(); if (key !== sessKey()) return refresh(quiet);
  const js = JSON.stringify(st); const changed = js !== LAST_JSON || key !== LOADED;
  if (changed) { const before = key === LOADED ? S.aioq.concat(S.loaq).map((x) => [x.id, x.status]) : []; LAST_JSON = js; LOADED = key; applyState(st);
    before.forEach((b) => { const x = S.aioq.concat(S.loaq).find((y) => y.id === b[0]); if (x && x.status !== b[1]) toast(x.vendorName + ' cập nhật yêu cầu ' + x.code + ': ' + (x.kind === 'LD' ? AIO_ST : LOA_ST)[x.status][0] + '.'); }); }
  if (!quiet && changed) render();
  return changed;
}
function applyState(st) {
  const acct = S.ui.side === 'MA' ? S.ui.acct : null;
  ['apps', 'merchants', 'reqs', 'alerts', 'members', 'inst', 'aioq', 'loaq', 'posStock', 'efl', 'efSign'].forEach((k) => { S[k] = st[k]; });
  S.tids = st.tids || {}; S.mon = st.mon; MON_JSON = JSON.stringify(S.mon); Object.assign(CIF, st.cif || {});
  S.fees = seedFees(); if (st.feesExtra) { S.fees.cvs = S.fees.cvs.concat(st.feesExtra.cvs); S.fees.rows = S.fees.rows.concat(st.feesExtra.rows); }
  /* eFast giả lập: người lập, người duyệt dùng chung hồ sơ đã gửi */
  const es = st.ef || {}; const le = LOC.ef || {}; S.ef = { who: le.who || 'maker', sess: le.sess, draft: es.sub ? es.draft : le.draft || es.draft || null, sub: es.sub || null };
  const demo = S.ui.side === 'MA' && !acct ? seed().users : []; S.users = st.users.concat(demo);
  const u = acct && S.users.find((x) => x.phone === acct);
  if (u) {
    const p = LOC.users[acct]; if (p) { if (p.draft !== undefined) u.draft = p.draft; u.merchantId = p.merchantId || null; u.defMid = p.defMid; } else u.merchantId = null;
    DRAFT_SENT[acct] = JSON.stringify(u.draft || null);
    if (u.draft && u.draft.appId && !S.apps.some((a) => a.id === u.draft.appId)) u.draft = null;
    if (u.merchantId && !S.members.some((x) => x.phone === acct && x.mid === u.merchantId && x.status === 'active')) u.merchantId = null;
    eflDraft(u);
  }
  S.inst.forEach((x) => { const o = LOC.inst[x.id]; if (!o) return; if (x.status === 'cho_gan' && o.devs) x.stores.forEach((s, i) => { s.devs = o.devs[i] || []; }); if (x.status === 'cho_lap' && o.bb) x.bb = o.bb; });
}
/* Khách hàng vào từ liên kết eFast: bản nháp có sẵn thông tin doanh nghiệp */
function eflDraft(u) {
  if (!u.profile || u.draft || u.merchantId || S.apps.some((a) => a.owner === u.phone)) return;
  u.draft = { step: 1, svc: emptySvc(), info: Object.assign({ mismatch: false, mismatchWhy: '', mccSug: EFL_CO.mcc }, EFL_CO), lookup: true, ocr: { dk: 'Đồng bộ từ eFast, CIF ' + EFL_CO.cif, cccd: 'Đã định danh trên eFast', face: true }, busy: '', sign: 'efast', caProv: 'VNPT-CA', caSerial: '', agree: true, appId: null, stores: [], efast: true, enOk: true };
}
save = function () {
  const u = S.ui.side === 'MA' && S.ui.acct ? S.users.find((x) => x.phone === S.ui.acct) : null;
  /* Vừa chuyển từ MM, eFast sang: S.users còn là danh sách của cổng kia, không có bản nháp, đừng ghi đè */
  if (u && (LOADED === sessKey() || u.draft || u.merchantId)) {
    const p = LOC.users[u.phone] || {}; LOC.users[u.phone] = { draft: u.draft === undefined ? p.draft : u.draft, merchantId: u.merchantId || null, defMid: u.defMid };
    const j = JSON.stringify(u.draft || null);
    if (LOADED === sessKey() && DRAFT_SENT[u.phone] !== j) { clearTimeout(DRAFT_T); DRAFT_T = setTimeout(() => { if (S.ui.acct !== u.phone || S.ui.side !== 'MA') return; DRAFT_SENT[u.phone] = j; call('saveDraft', { draft: JSON.parse(j) }).catch(() => { DRAFT_SENT[u.phone] = ''; }); }, 900); }
  }
  (S.inst || []).forEach((x) => { if (x.status === 'cho_gan') LOC.inst[x.id] = { devs: x.stores.map((s) => s.devs || []) }; else if (x.status === 'cho_lap') LOC.inst[x.id] = { bb: x.bb }; else delete LOC.inst[x.id]; });
  if (S.ef) LOC.ef = { who: S.ef.who, sess: S.ef.sess, draft: S.ef.sub ? null : S.ef.draft };
  if (S.ui.side === 'MM' && /^TSC/.test(S.ui.role) && LOADED === sessKey() && MON_JSON && JSON.stringify(S.mon) !== MON_JSON) { MON_JSON = JSON.stringify(S.mon); cmd('monCfg', { mon: clone(S.mon) }, () => { render(); toast('Đã lưu cấu hình quét.'); }); }
  const ui = clone(S.ui); if (ui.auth) { ui.auth.pass = ''; if (ui.auth.r) { ui.auth.r.pass = ''; ui.auth.r.pass2 = ''; } if (ui.auth.f) { ui.auth.f.pass = ''; ui.auth.f.pass2 = ''; } } if (ui.EF) ui.EF.lp = '';
  LOC.ui = ui; try { localStorage.setItem(LKEY, JSON.stringify(LOC)); } catch (e) { /* bỏ qua */ }
};
/* Đổi cổng, đổi vai, đổi tài khoản: tải dữ liệu của phiên mới rồi mới vẽ */
const render0 = render;
render = function () {
  if (LOADED === sessKey()) return render0();
  if (LOADING) return;
  LOADING = refresh(true).then(() => { LOADING = null; save(); render0(); }).catch((e) => {
    LOADING = null;
    if (S.ui.side === 'MA' && S.ui.acct) { delete LOC.tok['MA:' + S.ui.acct]; S.ui.acct = null; S.ui.MA = { view: 'login', p: {} }; toast(e.message); render(); return; }
    document.getElementById('app').innerHTML = '<div style="padding:40px;max-width:560px;margin:auto"><h1>Chưa kết nối được máy chủ MAP</h1><p>' + esc(e.message) + '</p><button class="btn1" onclick="location.reload()">Thử lại</button></div>';
  });
};
/* Tự cập nhật khi bên kia (khách hàng, ngân hàng, đối tác) xử lý */
tick = async function () {
  if (BUSY || LOADING || document.hidden || LOADED !== sessKey()) return;
  const f = document.activeElement; const typing = f && /INPUT|TEXTAREA|SELECT/.test(f.tagName);
  try {
    if (S.ui.side === 'MA' && !S.ui.acct && !S.efl) return;
    const es0 = S.efSign && S.efSign.status; const el0 = S.efl && S.efl.status;
    if (typing) return;
    if (!(await refresh(true))) return;
    if (!MODAL) return render();
    if (S.efSign && S.efSign.status !== es0 && document.querySelector('#modal .efl-wait')) esDraw(); else if (S.efl && S.efl.status !== el0 && document.querySelector('#modal .efl-wait')) eflDraw();
  } catch (e) { if (e.status === 401 && S.ui.side === 'MA') { toast('Phiên đăng nhập đã hết hạn.'); ACT.logout(); } }
};

/* ---------- sửa, thay hàm của mockup ---------- */
cbNo = (a) => a.no;
const tidOf0 = tidOf; tidOf = (sn) => (S.tids && S.tids[sn]) || tidOf0(sn);
reqHasCard = (r) => !!r.needLimits;
monEnsure = () => {}; /* backend tự quét */
/* Mockup khai báo stChip hai lần nên nhãn trạng thái hồ sơ bị trống: gộp cả hai */
const stChip0 = stChip; stChip = (s) => (ST[s] ? '<span class="chip ' + ST[s][1] + '">' + ST[s][0] + '</span>' : stChip0(s));
ACT.otpOk = () => { const v = [...document.querySelectorAll('#modal [data-otp]')].map((x) => x.value).join(''); if (!/^\d{6}$/.test(v)) { toast('Nhập đủ 6 chữ số OTP.'); return; } LAST_OTP = v; const cb = OTP_CB; OTP_CB = null; modal(null); if (cb) cb(); };
ACT.reset = () => modal('<div class="hd"><h2>Làm lại từ đầu?</h2>' + closeBtn + '</div><p style="margin:0">Xóa toàn bộ hồ sơ, merchant và yêu cầu đã tạo trong bản trải nghiệm trên máy chủ này, <b>của mọi người đang dùng chung</b>, quay về dữ liệu mẫu ban đầu. Máy chủ tự sao lưu trước khi xóa.</p><div class="acts"><button class="btn2" data-act="closeModal">Hủy</button><button class="btn3" data-act="resetOk">Xóa và làm lại</button></div>');
ACT.resetOk = async () => { try { await api('POST', '/api/ui/demo/reset', {}); localStorage.removeItem(LKEY); location.reload(); } catch (e) { toast(e.message); } };

/* ---------- MA: đăng nhập, đăng ký, quên mật khẩu ---------- */
const doLogin0 = ACT.doLogin;
ACT.doLogin = async () => {
  const a = A(); const ph = normPhone(a.phone); if (!ph) return aErr('Nhập số điện thoại.'); if (!a.pass) return aErr('Nhập mật khẩu.'); if (BUSY) return; BUSY = true;
  const pass = a.pass; const keep = a.remember ? a.phone : '';
  try {
    const r = await api('POST', '/api/ma/auth/login', { phone: ph, password: pass }); LOC.tok['MA:' + ph] = r.token; S.ui.acct = ph; LOADED = ''; await refresh(true);
    const u = S.users.find((x) => x.phone === ph); u.pass = pass; u.locked = false; S.ui.auth = Object.assign(a, { phone: ph, pass, remember: a.remember }); doLogin0(); delete u.pass; S.ui.remember = keep; save();
  } catch (e) { S.ui.acct = null; LOADED = sessKey(); if (!S.ui.auth) S.ui.auth = a; aErr(e.message); } finally { BUSY = false; }
};
const logout0 = ACT.logout; ACT.logout = () => { delete LOC.tok['MA:' + S.ui.acct]; logout0(); };
const pubStep = (fn) => async () => { const a = A(); try { await fn(a); a.err = ''; save(); render(); } catch (e) { aErr(e.message); } };
ACT.regOtp = pubStep(async (a) => { const ph = normPhone(a.r.phone); await pub('regCheck', { phone: ph }); a.r.phone = ph; a.r.step = 2; toast('Đã gửi mã OTP tới ' + fmtPhone(ph) + '.'); });
const regVerify0 = ACT.regVerify; ACT.regVerify = () => { A().r.otp = readOtp(); regVerify0(); };
ACT.regDone = pubStep(async (a) => { const r = a.r; if (!r.name.trim()) throw new Error('Nhập họ và tên.'); if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(r.email)) throw new Error('Email chưa đúng định dạng.'); if (!pwRules(r.pass).ok) throw new Error('Mật khẩu chưa đạt yêu cầu.'); if (r.pass !== r.pass2) throw new Error('Mật khẩu nhập lại không khớp.'); await pub('register', { phone: r.phone, type: r.type, name: r.name, email: r.email, pass: r.pass, otp: r.otp }); r.step = 4; });
ACT.fgOtp = pubStep(async (a) => { const ph = normPhone(a.f.phone); await pub('forgotCheck', { phone: ph }); a.f.phone = ph; a.f.step = 2; });
const fgVerify0 = ACT.fgVerify; ACT.fgVerify = () => { A().f.otp = readOtp(); fgVerify0(); };
ACT.fgDone = pubStep(async (a) => { const f = a.f; if (!pwRules(f.pass).ok) throw new Error('Mật khẩu chưa đạt yêu cầu.'); if (f.pass !== f.pass2) throw new Error('Mật khẩu nhập lại không khớp.'); await pub('forgot', { phone: f.phone, pass: f.pass, otp: f.otp }); a.phone = f.phone; a.pass = ''; f.step = 4; });

/* ---------- MA: đăng ký dịch vụ ---------- */
function sendOb(sign, after) {
  const d = D(); const b = supBr(d); const x = clone(d); delete x.adv; if (d.admin !== false) x.admin = true; x.branch = b.br || BR_DEF; x.advice = obAdvice(d) ? { needs: advList(d), note: String((d.adv || {}).note || '').trim(), time: (d.adv || {}).time || 'Giờ hành chính' } : null;
  cmd('obSubmit', { draft: x, sign, otp: LAST_OTP }, (r) => { const u = D(); u.appId = r.id; u.step = 5; save(); render(); window.scrollTo(0, 0); if (after) after(); });
}
obSubmit = (sign) => sendOb(sign);
obSubmitAdvice = () => sendOb('none', () => toast('Đã gửi hồ sơ cho ' + (appById(D().appId) || {}).branch + '. Cán bộ VietinBank sẽ liên hệ để tư vấn.'));
ACT.obWithdraw = () => { const a0 = appById(D().appId); cmd('obWithdraw', { id: a0.id }, () => { const u = curUser(); if (!u.draft) newDraft(); const d = u.draft; d.appId = null; if (a0.advice && CIF[d.info.mst]) { d.step = 3; d.accMode = 'one'; toast('Đã rút hồ sơ khỏi hàng đợi chi nhánh. Khai báo tài khoản nhận tiền.'); } else { d.step = 4; d.sign = d.info.type === 'Hộ kinh doanh' ? 'ipay' : 'efast'; toast('Đã rút hồ sơ khỏi hàng đợi chi nhánh. Chọn phương thức ký số.'); } save(); render(); window.scrollTo(0, 0); }); };
ACT.obResubmit = () => cmd('obResubmit', { id: D().appId });
ACT.obToDone = () => { const d = D(); d.step = 6; save(); render(); window.scrollTo(0, 0); };
/* ---------- MA: sau kích hoạt ---------- */
addStoreDo = (m, f, L, sign) => cmd('addStore', { mid: m.id, f: clone(f), sign }, (r) => {
  if (r.status === 'xong') { toast('Điểm bán ' + f.name.toUpperCase() + ' đã kích hoạt.'); const n = merById(m.id); go('stores', { sel: n.stores.length - 1 }); return; }
  toast(sign === 'paper' ? 'Đã chuyển chi nhánh. Cán bộ VietinBank sẽ liên hệ hẹn ký phụ lục tại chi nhánh.' : L.lane === 'x' ? 'Đã ký phụ lục. Điểm bán kích hoạt ngay khi VietinBank ký phụ lục.' : 'Đã gửi yêu cầu, VietinBank sẽ xem xét.'); go('myReqs');
});
plSubmit = (sign, ctx) => {
  const m = merById(ctx.mid) || me(); if (ctx.flow === 'addStore') return addStoreDo(m, ctx.f, ctx.L, sign);
  cmd('addSvc', { mid: m.id, addQr: ctx.addQr, payload: ctx.payload, sign }, () => { toast(sign === 'paper' ? 'Đã chuyển chi nhánh. Cán bộ VietinBank sẽ liên hệ hẹn ký phụ lục tại chi nhánh.' : ctx.L.lane === 'x' ? 'Đã ký phụ lục. Dịch vụ mới kích hoạt ngay khi VietinBank ký phụ lục.' : 'Đã ký phụ lục, VietinBank sẽ ký và xem xét.'); go('myReqs'); });
};
fdUp = (id, name) => cmd('fdUp', { id, file: name }, () => { render(); toast('Đã gửi bổ sung cho ngân hàng.'); });
ACT.instOk = (id) => otpDialog('Xác nhận đã nhận máy POS', 'Nhập mã OTP gửi tới số điện thoại quản trị viên', () => cmd('instOk', { id, otp: LAST_OTP }, () => { render(); toast('Đã xác nhận nhận máy. POS đã hoạt động.'); }), 'Xác nhận đã nhận máy');

/* ---------- ký trên eFast, liên kết eFast, đăng ký MAP trên eFast ---------- */
const esPost = (req) => cmd('esSend', { req }, () => { render(); esDraw(); });
ACT.esSend = () => { const d = D(); const i = d.info; esPost({ mst: i.mst, co: i.name, rep: i.rep, title: i.title || 'Người đại diện', docs: esDocs(d).map((x) => x[1]), info: clone(i), svc: clone(d.svc) }); };
plEsSend = (m, ctx) => { const docs = plDocs(ctx); esPost({ kind: 'pl', mst: m.mst, co: m.name, rep: m.rep, title: m.repTitle || 'Người đại diện', docs: docs.map((x) => x[1]), docsK: docs, ctx: clone(ctx), contract: m.contract }); };
ACT.esCancel = () => { modal(null); cmd('esCancel'); };
ACT.esOk = () => { const r = esReq(); if (r) otpDialog('Smart OTP eFast', 'Ký số ' + r.docs.length + ' văn bản, ' + r.rep, () => act(() => pub('esResult', { ok: true, otp: LAST_OTP }), () => { S.ui.EF = { view: 'esDone', p: {} }; save(); render(); window.scrollTo(0, 0); })); };
ACT.esNo = () => act(() => pub('esResult', { ok: false }), () => { S.ui.EF = { view: 'home', p: {} }; save(); render(); toast('Đã từ chối ký.'); });
/* Hoàn tất ký: S.efSign do backend xóa khi nhận hồ sơ */
ACT.esDone = () => { const r = esReq(); modal(null); if (!r || r.status !== 'signed') return; if (r.kind === 'pl') { plSubmit('efast', r.ctx); return; } const d = D(); if (d && !d.appId) obSubmit('efast'); else render(); };
ACT.esBackMA = () => { const r = esReq(); S.ui.side = 'MA'; if (r && r.owner) S.ui.acct = r.owner; save(); render(); if (LOADING) LOADING.then(() => esDraw()); else esDraw(); };
ACT.eflSend = () => { const s = A().efl; s.user = ((document.getElementById('eflUser') || {}).value || '').trim(); pub('eflSend', { user: s.user }).then(async () => { s.err = ''; await refresh(true); save(); eflDraw(); }).catch((e) => { s.err = e.message; eflDraw(); }); };
ACT.eflCancel = () => act(() => pub('eflCancel'), () => { modal(null); render(); toast('Đã hủy yêu cầu liên kết.'); });
ACT.efLinkNo = () => act(() => pub('eflResult', { ok: false }), () => { S.ui.EF = { view: 'home', p: {} }; save(); render(); toast('Đã từ chối yêu cầu liên kết.'); });
ACT.efLinkOk = () => otpDialog('Smart OTP eFast', 'Xác nhận liên kết với MAP, ' + EFL_CO.rep, () => act(() => pub('eflResult', { ok: true, otp: LAST_OTP, profile: clone(EFL_CO) }), () => { S.ui.EF = { view: 'linkDone', p: {} }; save(); render(); window.scrollTo(0, 0); }));
ACT.eflBackMA = () => { S.ui.side = 'MA'; if (!S.ui.acct) A().efl = A().efl || { user: EFL_CO.efUser, err: '' }; save(); render(); const f = () => { if (!S.ui.acct) eflDraw(); }; if (LOADING) LOADING.then(f); else f(); };
ACT.eflGo = () => { const r = eflReq(); if (!r || !r.phone) return; modal(null); S.ui.acct = r.phone; S.ui.auth = null; S.ui.MA = { view: 'home0', p: {} }; save(); pub('eflCancel').finally(() => { render(); toast('Đăng nhập MA bằng liên kết eFast.'); }); };
ACT.efSend = () => otpDialog('Xác nhận gửi hồ sơ', 'Smart OTP eFast, ' + EF_USERS.maker[0], () => act(() => pub('efSend', { draft: clone(efDraft()), otp: LAST_OTP }), () => { S.ui.EF = { view: 'map', p: {} }; save(); render(); toast('Đã gửi người duyệt ' + EF_USERS.checker[0] + '.'); }));
ACT.efReject = () => act(() => pub('efReject'), () => { S.ui.EF = { view: 'reg', p: {} }; save(); render(); toast('Đã từ chối, hồ sơ trả về người lập.'); });
ACT.efSign = () => otpDialog('Ký số hợp đồng trên eFast', EF_USERS.checker[0] + ', ' + EF_CO.name, () => { const L = efLane(efDraft()); const d = clone(efDraft()); d.stores.forEach((s) => { s.acc = s.acc || EF_ACC[1][0]; }); act(() => pub('efSign', { draft: d, otp: LAST_OTP }), () => { S.ui.EF = { view: 'done', p: {} }; save(); render(); toast(L.lane === 'x' ? 'Đã ký. Hồ sơ chuyển VietinBank ký số hợp đồng, kích hoạt ngay sau khi ký.' : 'Đã gửi hồ sơ, VietinBank sẽ xem xét.'); }); });
ACT.efToMA = () => { const a = S.apps.find((x) => x.id === EF().sub.app); if (!a) return; LOC.users[a.owner] = { draft: null, merchantId: a.merchantId }; S.ui.side = 'MA'; S.ui.acct = a.owner; S.ui.MA = { view: 'home', p: {} }; LOADED = ''; render(); toast('Đăng nhập MA với ' + a.info.rep + '.'); };

/* ---------- MM: hồ sơ onboarding ---------- */
const done = (txt, view) => () => { if (view) go(view); else render(); if (txt) toast(typeof txt === 'function' ? txt() : txt); };
const pid = () => U().p.id;
ACT.k1Cif = () => cmd('cifOpen', { id: pid() }, done('Đã mở CIF, tài khoản thanh toán.'));
ACT.advDone = () => { const a = curApp(); const f = U().p.adv; const accs = advAccs(a); if (!accs.length) { toast('Khách hàng chưa có tài khoản thanh toán.'); return; } const n = a.stores.length; const each = {}; for (let k = 0; k < n; k++) each[k] = f.each[k] || accs[0]; cmd('adviceDone', { id: a.id, mode: f.mode, one: f.one || accs[0], each, note: 'chốt tài khoản nhận tiền ' + (f.mode === 'each' ? 'theo từng điểm bán' : fmtAcc(f.one || accs[0])) }, done('Đã chốt tài khoản nhận tiền.')); };
ACT.k1Send = () => { const a = curApp(); if (a.advice && !a.adviceDone) { toast('Chốt tài khoản nhận tiền với khách hàng trước.'); return; } cmd('k1Send', { id: a.id, file: U().p.k1.up }, done(a.lane === 'x' ? 'Chờ Giám đốc CN ký tay hợp đồng, sau đó hệ thống tự duyệt.' : 'Đã gửi. Hồ sơ chuyển RM thẩm định.', 'queue')); };
ACT.k1Cancel = () => cmd('k1Cancel', { id: pid() }, done('Đã hủy hồ sơ.'));
ACT.gdDone = () => { const id = pid(); cmd('gdDone', { id, file: U().p.g.up }, done(() => (['da_duyet', 'active'].includes((appById(id) || {}).status) ? 'VietinBank đã ký, hồ sơ được duyệt.' : 'VietinBank đã ký, hồ sơ chuyển cấp phê duyệt.'))); };
ACT.rmSubmit = () => { const p = U().p; if (!String(p.rmNote == null ? 'x' : p.rmNote).trim()) { toast('Nhập ý kiến RM.'); return; } cmd('rmSubmit', { id: p.id, note: p.rmNote || 'Đã xác minh thông tin khách hàng và điểm bán. Đề nghị phê duyệt.' }, done('Đã trình BGĐ CN ký hợp đồng, tờ trình. Sau khi ký, hồ sơ chuyển KSV CN.', 'queue')); };
ACT.ksvOk = () => { const a = curApp(); cmd('approve', { id: a.id, note: U().p.ksvNote || 'Đồng ý.' }, done(a.lane === 'd' ? 'Đã chuyển TSC.' : 'Đã phê duyệt, hồ sơ được kích hoạt.', 'queue')); };
ACT.rjGo = () => { const rj = U().p.rj; const note = ((document.getElementById('rjNote') || {}).value || '').trim(); if (!note) { toast('Nhập lý do.'); return; } modal(null); cmd('reject', { id: pid(), mode: rj.mode, note }, done(rj.mode === 'bs' ? 'Đã yêu cầu khách hàng bổ sung.' : 'Đã từ chối hồ sơ.')); };
/* Thẩm định, phê duyệt tại TSC (hồ sơ và yêu cầu) */
const rmvBody = (o, card) => { const v = U().p.rv; return { id: o.id, checks: { eff: card ? v.ck.eff : true, branchOpinion: v.ck.br, risk: v.ck.risk }, limits: card ? { lim: v.lim, limTx: v.limTx, mon: v.mon, hold: v.hold, fn: v.fn } : null, prop: v.prop, note: v.note }; };
ACT.rmvGo = (ctx) => { const c = rmvCtx(ctx); const o = clone(c.o); const card = c.req ? reqHasCard(o) : true; if (!rmvSubmit(o, U().p, card)) return; cmd('rmvSubmit', rmvBody(o, card), () => { U().p.rv = null; U().p.t = null; go('queue'); toast('Đã trình KSV VHT phê duyệt hồ sơ ' + o.code + '.'); }); };
ACT.rmvBack = (ctx) => { const c = rmvCtx(ctx); const o = c.o; const why = String((U().p.rv || {}).note || '').trim(); if (!why || why === RMV_NOTE) { toast('Nhập lý do trả về chi nhánh vào ô ý kiến RM VHT.'); return; } cmd('rmvReturn', rmvBody(o, c.req ? reqHasCard(o) : true), () => { U().p.rv = null; go('queue'); toast('Đã trả hồ sơ ' + o.code + ' về chi nhánh bổ sung thẩm định.'); }); };
ACT.tscBackRmv = (ctx) => { const o = rmvCtx(ctx).o; const why = String(U().p.tNote || '').trim(); if (!why || why === 'Phê duyệt theo đề xuất RM VHT.') { toast('Nhập lý do trả RM VHT vào ô ý kiến KSV VHT.'); return; } cmd('tscReturn', { id: o.id, note: why }, () => { U().p.t = null; U().p.tNote = null; go('queue'); toast('Đã trả hồ sơ ' + o.code + ' cho RM VHT.'); }); };
ACT.tscOk = () => { const a = curApp(); const r = tscCheck(clone(a), U().p, true); if (r) cmd('approve', { id: a.id, note: r.note, limits: r.limits }, done('KSV VHT đã phê duyệt, hồ sơ được kích hoạt.', 'queue')); };

/* ---------- MM: ký số ---------- */
const signIds = (ids, title, after) => otpDialog(title, BGD_NAME, () => { const s = document.querySelector('.main select.in'); cmd('bankSign', { ids, otp: LAST_OTP, certificate: s && /token|HSM/.test(s.value) ? s.value : 'USB token' }, after); });
ACT.sgGo = () => { const p = U().p; const ids = Object.keys(p.sel).filter((k) => p.sel[k] && (S.apps.some((a) => a.id === k && needsBankSign(a)) || S.reqs.some((r) => r.id === k && reqNeedsSign(r)))); if (!ids.length) return; signIds(ids, 'Ký số ' + ids.length + ' văn bản', (r) => { U().p.sel = {}; save(); render(); const bad = r.results.filter((x) => !x.ok).length; toast('Đã ký ' + r.signed + ' văn bản.' + (bad ? ' ' + bad + ' văn bản chưa ký được, kiểm tra lại.' : ' Làn Xanh hệ thống tự duyệt, kích hoạt; Vàng, Đỏ chuyển cấp phê duyệt.')); }); };
ACT.spSign = (id) => signIds([id], 'Ký số hợp đồng ' + appById(id).contract, done('VietinBank đã ký hồ sơ.'));
ACT.reqBankSign = () => { const r0 = curReq(); signIds([r0.id], 'Ký số phụ lục ' + (r0.type === 'addSvc' ? 'bổ sung dịch vụ' : r0.type === 'addStore' ? 'bổ sung điểm bán, thiết bị' : 'thay đổi'), done(() => ((curReq() || {}).status === 'xong' ? 'Đã ký phụ lục, hệ thống tự duyệt và áp dụng.' : 'Đã ký phụ lục. Yêu cầu chuyển cấp phê duyệt.'))); };

/* ---------- MM: yêu cầu sau onboarding ---------- */
ACT.reqOk = () => { const r = curReq(); let b = { id: r.id, note: U().p.note || 'Đồng ý.' }; if (r.need === 'TSC') { const c = tscCheck(clone(r), U().p, reqHasCard(r)); if (!c) return; b = { id: r.id, note: c.note, limits: c.limits }; } cmd('approve', b, done(r.lane === 'd' && r.need === 'KSV' ? 'Đã chuyển TSC, RM VHT thẩm định.' : 'Đã phê duyệt, merchant thấy kết quả trên MA.')); };
ACT.reqReject = () => cmd('reject', { id: pid(), note: String(U().p.note || '').trim() || 'Không đủ điều kiện' }, done('Đã từ chối yêu cầu.'));
ACT.reqPaperUp = (name) => cmd('reqPaperUp', { id: pid(), file: name }, done('Đã tải phụ lục khách hàng ký. Trình Giám đốc chi nhánh ký tay, sau đó tải bản đủ chữ ký.'));
ACT.reqPaperFull = (name) => cmd('gdDone', { id: pid(), file: name }, done(() => ((curReq() || {}).status === 'xong' ? 'Hệ thống tự duyệt, áp dụng phụ lục.' : 'Đã chuyển cấp phê duyệt.')));

/* ---------- MM: khai báo merchant mới ---------- */
const u3Next0 = ACT.u3Next;
ACT.u3Next = async () => { const d = uc3Draft(); if (d.step === 1 && d.lookup && !d.code) { try { d.code = (await call('reserveCode')).code; } catch (e) { toast(e.message); return; } } u3Next0(); };
ACT.u3Step5 = () => { const d = uc3Draft(); const L = uc3Lane(d); const x = clone(d); x.ch = u3Ch(d); x.profit = u3Eff(d).profit; cmd('uc3Submit', { draft: x }, (r) => { U().p.d = null; go('app', { id: r.id }); toast('Đã gửi ' + (x.ch === 'cn' ? 'Giám đốc CN ký tay' : 'BGĐ CN ký số') + ' hợp đồng. Sau khi ký, ' + (L.lane === 'x' ? 'hệ thống tự duyệt và kích hoạt.' : 'hồ sơ chuyển KSV CN phê duyệt.')); }); };

/* ---------- MM: giao lắp, NCC, đối tác loa ---------- */
ACT.instAssigned = () => { const x = instById(pid()); cmd('instAssign', { id: x.id, items: x.stores.flatMap((s) => (s.devs || []).map((serial) => ({ storeId: s.sid, serial }))) }, done('Đã gán thiết bị, sinh TID.')); };
ACT.instAppt = () => { const p = U().p; cmd('instAppt', { id: p.id, at: p.appt || '09:00 ngày làm việc kế tiếp' }, done('Đã gửi SMS hẹn lịch cho khách hàng.')); };
ACT.instDone = () => cmd('instDone', { id: pid(), file: instById(pid()).bb }, done('Đã gửi yêu cầu xác nhận nhận máy tới khách hàng trên MA.'));
ACT.aioSim = ACT.loaSim = (id) => cmd('partnerStep', { id }, done());
ACT.instSeeMA = () => { const x = instById(pid()); const m = S.members.find((y) => y.mid === x.mid && y.role === 'admin' && y.status === 'active'); if (!m) { toast('Merchant chưa có quản trị viên MA.'); return; } LOC.users[m.phone] = { draft: null, merchantId: x.mid }; S.ui.side = 'MA'; S.ui.acct = m.phone; S.ui.auth = null; S.ui.MA = { view: 'rec', p: { k: 'inst', id: x.id } }; render(); };

/* ---------- MM: giám sát, cảnh báo, biểu phí ---------- */
const alertCmd = (action, body, txt) => cmd('alert', { id: pid(), action, body }, () => { U().p.cbNote = ''; save(); render(); toast(txt); });
ACT.cbVerify = () => alertCmd('verify', { note: String(U().p.cbNote || '').trim() || 'Đã rà soát, xác minh, hồ sơ phù hợp.' }, 'Đã chuyển KSV CN xác nhận.');
ACT.cbPropClose = () => { const n = String(U().p.cbNote || '').trim(); if (!n) { toast('Nhập lý do đề xuất đóng merchant.'); return; } alertCmd('propose-close', { reason: n }, 'Đã chuyển KSV CN phê duyệt đóng merchant.'); };
ACT.cbAskGo = () => { const a = curCb(); const t = String((document.getElementById('cbAskT') || {}).value || '').trim(); const d = String((document.getElementById('cbAskD') || {}).value || '').trim(); if (!d) { toast('Nhập nội dung gửi khách hàng.'); return; } const ttl = t || cbCust(a).title; modal(null); alertCmd('ask-customer', { title: ttl, body: d }, 'Khách hàng thấy yêu cầu tại Hồ sơ của tôi trên MA.'); };
ACT.cbBack = () => alertCmd('return', { reason: curCb().proposal === 'close' ? 'Chưa đồng ý đóng merchant' : 'Rà soát lại' }, 'Đã trả RM rà soát lại.');
ACT.cbDone = () => alertCmd('confirm', {}, 'Đã đóng cảnh báo.');
ACT.cbCloseMer = () => { modal(null); alertCmd('confirm', {}, 'Đã đóng merchant. Khách hàng nhận thông báo qua SMS, MA.'); };
ACT.monRun = () => cmd('monRun', {}, (r) => { render(); toast(r.n ? 'Quét xong: ' + r.n + ' cảnh báo mới' + (r.nk ? ', ' + r.nk + ' giao chi nhánh rà soát' : '') + '.' : 'Quét xong, không có cảnh báo mới.'); });
ACT.feeAdd = () => {
  const f = U().p.f; if (!f.name.trim() || !f.rate.trim() || !f.cv.trim() || !f.link.trim()) { toast('Nhập khoản phí, mức phí, số và link công văn.'); return; }
  const G = { qr: 'VietQR', pos: 'Thanh toán thẻ qua POS', ecom: 'Cổng thanh toán trực tuyến (Ecom)', aio: 'Thiết bị', loa: 'Thiết bị', tragop: 'Trả góp' };
  cmd('feeAdd', { cv: { cv: f.cv, date: new Date().toLocaleDateString('vi-VN'), eff: f.eff || 'ngay', by: 'Khối KHDN, VietinBank', sum: 'Biểu phí ' + f.name, link: f.link }, row: { svc: f.svc, group: G[f.svc], name: f.name, when: 'Khai báo mới', rate: f.rate, basis: 'Theo công văn', min: f.min, cv: f.cv } }, () => { U().p.f = null; save(); render(); toast('Đã lưu. Nút Xem biểu phí trên MA hiển thị ngay.'); });
};

/* ---------- khởi động ---------- */
S = seed(); S.users = []; S.apps = []; S.merchants = []; S.reqs = []; S.inst = []; S.aioq = []; S.loaq = []; S.alerts = []; S.members = []; S.posStock = [];
if (LOC.ui) S.ui = Object.assign(S.ui, LOC.ui);
render();
setInterval(() => tick(), 3000);
