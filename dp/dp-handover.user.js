// ==UserScript==
// @name         DP 交机批量（Dealer Portal Delivery Order）
// @namespace    https://github.com/chickentende985-stack/d365-workbench
// @version      0.1.0
// @description  在 Dealer Portal 里按照片文件夹批量做交机单：建单 → 接单 → 传照片 → 写字段 → 现场完工 → 服务完工（提交审批）。每台机可以单独选交机日期。
// @match        https://dealer-eu.sanyglobal.com/t/sanycrm/*
// @grant        none
// @run-at       document-idle
// @updateURL    https://raw.githubusercontent.com/chickentende985-stack/d365-workbench/main/dp/dp-handover.user.js
// @downloadURL  https://raw.githubusercontent.com/chickentende985-stack/d365-workbench/main/dp/dp-handover.user.js
// ==/UserScript==

/*
 * 和 D365 工作台“交机（有照片）”一样的用法：
 *   照片总文件夹下面每台机一个子文件夹，名字是“机号_机型_吨位_工时”，里面放 1.jpg 铭牌、2.jpg 整机远照、3.jpg 工时照、4.jpg 其他照片
 *   （有 5.jpg 时：4.jpg 当第二张工时照，5.jpg 当其他照片）。
 *
 * 全部走 DP 网页自己用的接口（页面上的 window.rt），不点按钮：
 *   找设备  api/service/SanyConsultationOrder/CustomQueryEquipment?ordertype=3（就是新建交机单时“Equipment Number”查找框用的）
 *   建单    api/common/new_consultationorder/GetDefaultValueByAttributeMapping（选了设备后表单自动带出的字段）
 *           + api/dynamic/new_consultationorder/SaveAndFetch
 *   接单    api/service/SanyConsultationOrder/receive
 *   传照片  api/attachment/GetUploadUrls → PUT 到存储 → api/attachment/UploadAttachmentByOSS → api/service/SanyConsultationOrder/UploadFile
 *   现场完工 api/service/SanyConsultationOrder/serviceFinishedCheckOnNow
 *   服务完工 api/service/SanyConsultationOrder/serviceFinishedCheck（提交审批）
 */
(function () {
  'use strict';
  if (window.top !== window.self) return;
  if (window.__dpHandover) return;
  window.__dpHandover = true;

  const VERSION = '0.1.0';
  const FORM_ID = 'ffc02858-1dfc-3700-f366-eb9564000001'; // Delivery Order 表单
  const Q_FILES = 'ffc03931-23b1-1800-4307-b0168c000001'; // 附件子表
  const Q_CHECKS = 'ffc02986-189b-5300-1466-eb9564000001'; // 检查项子表
  const ST = { Created: 10, Dispatched: 20, Accepted: 30, OnSite: 70, InApproval: 80, Completed: 90, Canceled: 100 };
  const ST_TEXT = { 10: 'Created', 20: 'Dispatched', 21: 'Transferred', 29: 'Refused', 30: 'Accepted', 35: 'Paused', 40: 'Departed', 50: 'Arrived', 70: 'On-Site Completion', 80: 'Pending Approval', 81: 'Rejected', 90: 'Service Completion', 100: 'Canceled' };
  const DONE = [ST.OnSite, ST.InApproval, ST.Completed];
  // DP 附件类型（new_uploadfile.new_filename）
  const PHOTO = {
    nameplate: { type: 1, text: 'Nameplate Photo', label: '铭牌' },
    far: { type: 2, text: 'Overall Photo of the Equipment', label: '整机远照' },
    hours: { type: 3, text: 'Working Hour Photo', label: '工时照' },
    other: { type: 11, text: 'Other Photos', label: '其他照片' },
  };
  const LS = 'dp-handover-state';
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const pad = (n) => String(n).padStart(2, '0');
  const today = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
  const stamp = () => { const d = new Date(); return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`; };
  const h = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  class Skip extends Error {}

  // ---------- 接口：用页面自己的 rt（自动带登录和刷新 token） ----------
  function rt() {
    if (!window.rt?.get) throw new Error('页面还没加载好（找不到 rt），等几秒再点');
    return window.rt;
  }
  const errText = (e) => (typeof e === 'string' ? e : (e?.Message || e?.message || JSON.stringify(e)));
  async function get(path) { try { return await rt().get(path); } catch (e) { throw new Error(errText(e)); } }
  async function post(path, body) { try { return await rt().post(path, body); } catch (e) { throw new Error(errText(e)); } }

  let me = null;
  async function currentUser() {
    if (me) return me;
    const u = await get('api/PortalUser/simpleUserInfo');
    me = { id: u.SystemUserId, name: u.UserName };
    return me;
  }

  async function findEquipment(sn) {
    const r = await get(`api/service/SanyConsultationOrder/CustomQueryEquipment?ordertype=3&entityName=new_equipment&page=1&count=20&select=new_name,new_equipmentid,createdon&orderby=createdon%20desc&filter=new_name&filterValue=${encodeURIComponent(sn)}&countType=0&returnTotalRecordCount=false`);
    const list = r?.Data || r?.Entities || [];
    return list.find((e) => String(e.new_name).toUpperCase() === sn.toUpperCase()) || null;
  }

  async function handoverOrders(sn) {
    const f = encodeURIComponent(`new_ordertype eq 3 and new_equipmentname eq '${sn.replace(/'/g, "''")}'`);
    const r = await get(`api/dynamic/new_consultationorder?$select=new_name,new_status,statecode,new_approvalstatus,createdon&$orderby=createdon desc&$filter=${f}`);
    return (r?.Entities || []).filter((o) => Number(o.statecode) === 0 && Number(o.new_status) !== ST.Canceled);
  }

  const readOrder = (id) => get(`api/dynamic/new_consultationorder/get?&id=${id}&formId=${FORM_ID}`);
  const saveOrder = (body) => post(`api/dynamic/new_consultationorder/SaveAndFetch?formId=${FORM_ID}`, body);

  async function subgrid(entityName, queryid, attr, id, extra = {}) {
    const r = await post('api/vlist/ExecuteQuery', {
      entityName, queryid, $pageIndex: '1', $pageSize: '100', $paging: 'true', $search: '',
      relationFilterAttribute: attr, relationFilterValue: id, isLookup: 'true', ...extra,
    });
    return r?.Entities || [];
  }
  const orderFiles = (id) => subgrid('new_uploadfile', Q_FILES, 'new_consultationorderid', id, { relationshipName: 'lk_new_consultationorder_new_uploadfile_new_consultationorderid' });
  const orderChecks = (id) => subgrid('new_consultationordercheckitem', Q_CHECKS, 'new_consultationorder', id);

  // 交机日期：DP 存的是带时区的时间，按当地上午 9 点
  const dateIso = (d) => new Date(`${d}T09:00:00`).toISOString();

  // ---------- 照片文件夹（浏览器的“选择文件夹”，记住上次选的） ----------
  const IDB = 'dp-handover';
  function idb() {
    return new Promise((res, rej) => {
      const q = indexedDB.open(IDB, 1);
      q.onupgradeneeded = () => q.result.createObjectStore('kv');
      q.onsuccess = () => res(q.result);
      q.onerror = () => rej(q.error);
    });
  }
  async function idbSet(k, v) { const db = await idb(); return new Promise((r) => { const t = db.transaction('kv', 'readwrite'); t.objectStore('kv').put(v, k); t.oncomplete = r; }); }
  async function idbGet(k) { const db = await idb(); return new Promise((r) => { const q = db.transaction('kv').objectStore('kv').get(k); q.onsuccess = () => r(q.result); q.onerror = () => r(null); }); }

  function parseFolderName(name) {
    const parts = name.split('_').map((x) => x.trim()).filter(Boolean);
    if (!parts.length) return null;
    const sn = parts[0].toUpperCase();
    if (!/^[A-Z0-9-]{6,}$/.test(sn)) return null;
    const last = parts[parts.length - 1];
    const hours = parts.length >= 4 && /^\d+(?:\.\d+)?h?$/i.test(last) ? last.replace(/h$/i, '') : '';
    return { sn, model: parts[1] || '', tonnage: parts[2] || '', hours, ok: parts.length >= 4 && Boolean(hours) };
  }

  async function scanRoot(root) {
    const machines = {};
    for await (const [name, handle] of root.entries()) {
      if (handle.kind !== 'directory') continue;
      const info = parseFolderName(name);
      if (!info) continue;
      const files = {};
      for await (const [fname, fh] of handle.entries()) {
        const m = /^([1-5])\.(jpe?g|png)$/i.exec(fname);
        if (fh.kind === 'file' && m) files[m[1]] = fh;
      }
      machines[info.sn] = { ...info, dir: name, handle, files };
    }
    return machines;
  }

  // 1～4 号：铭牌、远照、工时照、其他；有 5 号时 4 号是第二张工时照、5 号是其他
  function photoPlan(m) {
    const k = Object.keys(m.files);
    if (k.includes('5')) return [['1', PHOTO.nameplate], ['2', PHOTO.far], ['3', PHOTO.hours], ['4', PHOTO.hours], ['5', PHOTO.other]];
    return [['1', PHOTO.nameplate], ['2', PHOTO.far], ['3', PHOTO.hours], ['4', PHOTO.other]];
  }
  const photoOk = (m) => ['1', '2', '3'].every((x) => m.files[x]) && (m.files['4'] || m.files['5']);

  // ---------- 上传一张照片（和附件区“Click to Upload”一样） ----------
  async function uploadPhoto(orderId, file, spec, ext) {
    const name = `${spec.text}_${stamp()}.${ext}`;
    const type = file.type || (ext === 'png' ? 'image/png' : 'image/jpeg');
    const reqs = await post('api/attachment/GetUploadUrls', {
      ObjectTypeName: 'new_consultationorder', ObjectId: orderId, IsOverWrite: false,
      FileNameList: [{ contentLength: file.size, fileName: name, contentType: type }],
    });
    const oss = (reqs || [])[0];
    if (!oss?.requestUrl) throw new Error('GetUploadUrls 没有返回上传地址');
    const headers = {};
    if (oss.OssProvider === 'azureblob') {
      Object.assign(headers, { 'x-ms-version': oss.x_ms_version, 'x-ms-date': oss.x_ms_date, 'x-ms-client-request-id': oss.x_ms_client_request_id, 'x-ms-blob-type': oss.x_ms_blob_type, Authorization: oss.Authorization, 'Content-Type': type });
    } else if (oss.OssProvider === 'huaweiobs') {
      Object.assign(headers, { 'x-obs-date': oss.x_obs_date, 'Content-Type': type, Authorization: oss.Authorization });
    } else {
      Object.assign(headers, { 'x-amz-date': oss.x_amz_date, 'Content-Type': oss.Content_Type || type, Authorization: oss.Authorization });
    }
    for (const x of oss.Headers || []) headers[x.name] = x.value;
    for (const k of Object.keys(headers)) if (headers[k] === undefined || headers[k] === null) delete headers[k];
    const put = await fetch(oss.requestUrl, { method: 'PUT', headers, body: file });
    if (!put.ok) throw new Error(`上传到存储失败：HTTP ${put.status}`);
    const ids = await post('api/attachment/UploadAttachmentByOSS', { ObjectTypeName: 'new_consultationorder', ObjectId: orderId, FileName: name, FilePath: oss.filePath, FileSize: file.size });
    const attId = Array.isArray(ids) ? ids[0] : ids;
    await post('api/service/SanyConsultationOrder/UploadFile', [{ fileName: name, filePath: `api/attachment/download/new_consultationorder/${attId}`, orderId }]);
    return name;
  }

  // ---------- 一台机的步骤 ----------
  const STEPS = ['resolve', 'create', 'receive', 'photos', 'fields', 'checks', 'onSite', 'complete'];

  async function step(item, ctx) {
    const log = (t) => ctx.log(`${item.sn}：${ctx.dry ? '［演练］' : ''}${t}`);
    const status = async () => (item.orderId && !item.dryNew ? Number((await readOrder(item.orderId)).new_status) : ST.Created);
    switch (item.next) {
      case 'resolve': {
        // 先看有没有交机单（已经有交机单的设备，新建时的设备查找框里就不再出现了）
        const orders = await handoverOrders(item.sn);
        const done = orders.find((o) => DONE.includes(Number(o.new_status)));
        if (done) throw new Skip(`已经有交机单 ${done.new_name}（${ST_TEXT[done.new_status] || done.new_status}），不用再做`);
        const open = orders[0];
        if (!open) {
          const eq = await findEquipment(item.sn);
          if (!eq) throw new Skip('这个账号在 DP 里选不到这台设备（新建交机单时 Equipment Number 查不到），可能要换账号');
          item.equipmentId = eq.new_equipmentid;
        }
        if (open) {
          item.orderId = open.$id || open.new_consultationorderid;
          item.orderNo = open.new_name;
          log(`用已有的交机单 ${open.new_name}（${ST_TEXT[open.new_status] || open.new_status}）`);
        }
        return 'create';
      }
      case 'create': {
        if (item.orderId) return 'receive';
        const [eq, mapped, u] = await Promise.all([
          get(`api/dynamic/new_equipment/get?id=${item.equipmentId}`),
          post('api/common/new_consultationorder/GetDefaultValueByAttributeMapping', { new_equipment: { id: item.equipmentId, logicalName: 'new_equipment' } }),
          currentUser(),
        ]);
        let productTest = '';
        if (eq.new_productgroupid?.id) {
          const pg = await get(`api/dynamic/new_productgroup/get?id=${eq.new_productgroupid.id}`).catch(() => null);
          productTest = pg?.new_code || pg?.new_name_en || '';
        }
        const body = {};
        for (const [k, v] of Object.entries(mapped || {})) {
          if (/^(\$|Formatted|Privacy|keyattributes)/.test(k) || v === null || v === undefined) continue;
          body[k] = v;
        }
        Object.assign(body, {
          new_isreinput: false, new_warrantystatus: body.new_warrantystatus ?? 30, new_ordersource: 10, new_status: 10,
          new_existfault: false, new_acceptancepassed: false, new_ordertype: 3,
          new_equipment: { id: item.equipmentId, name: item.sn, logicalname: 'new_equipment' },
          // 和表单上选了设备之后自动带出的一样
          new_preacceptancetypes: eq.new_arrivalacceptancetime ? 2 : 1,
          new_productmajorcategory: eq.new_typespectrumclassification_id || null,
          new_energytype: eq.new_energytype ?? null,
          new_product_test: productTest || null,
          new_customer: eq.new_actualcustomer || eq.new_customer || null,
          new_equipmentcontact1: ctx.contact.name,
          new_equipmentcontacttel: ctx.contact.phone,
          new_handoverdate: dateIso(item.date || ctx.date),
          new_systemrunningtime: item.hours ? Number(item.hours) : null,
        });
        if (!body.new_personnel_40) body.new_personnel_40 = { id: u.id, name: u.name, logicalname: 'systemuser' };
        if (!body.new_equipmentlocation) body.new_equipmentlocation = eq.new_equipmentaddress || ctx.location || 'UK';
        if (ctx.description) body.new_description = ctx.description;
        for (const k of Object.keys(body)) if (body[k] === null) delete body[k];
        if (!body.new_customer) throw new Error('设备上没有客户（Customer），DP 建单要求必填');
        if (!body.new_equipmentcontact1 || !body.new_equipmentcontacttel) throw new Error('没填联系人 / 电话（面板上方填）');
        if (ctx.dry) {
          log(`（不执行）新建交机单：客户 ${body.new_customer.name}，位置 ${body.new_equipmentlocation}，负责工程师 ${body.new_personnel_40?.name || ''}，交机日期 ${item.date || ctx.date}，工时 ${item.hours || '-'}`);
          item.orderId = 'DRY';
          item.dryNew = true;
          return 'receive';
        }
        const res = await saveOrder(body);
        item.orderId = res?.$id || res?.new_consultationorderid || (typeof res === 'string' ? res : '');
        if (!item.orderId) throw new Error('建单后没有返回订单 ID');
        item.orderNo = res?.new_name || (await readOrder(item.orderId)).new_name;
        log(`新建交机单 ${item.orderNo}`);
        return 'receive';
      }
      case 'receive': {
        const st = await status();
        if (![ST.Created, ST.Dispatched, 21].includes(st)) return 'photos';
        if (ctx.dry) { log('（不执行）接单'); return 'photos'; }
        await get(`api/service/SanyConsultationOrder/receive?orderId=${item.orderId}`);
        log('已接单');
        return 'photos';
      }
      case 'photos': {
        const have = item.dryNew ? [] : await orderFiles(item.orderId);
        const count = {};
        for (const f of have) if (f.new_filename) count[f.new_filename] = (count[f.new_filename] || 0) + 1;
        const need = {};
        for (const [key, spec] of photoPlan(item.machine)) {
          need[spec.type] = (need[spec.type] || 0) + 1;
          if ((count[spec.type] || 0) >= need[spec.type]) { log(`订单上已经有${spec.label}，不用再传`); continue; }
          const fh = item.machine.files[key];
          if (!fh) throw new Error(`文件夹里没有 ${key}.jpg（${spec.label}）`);
          const file = await fh.getFile();
          const ext = (file.name.match(/\.([^.]+)$/)?.[1] || 'jpg').toLowerCase().replace('jpeg', 'jpg');
          if (ctx.dry) { log(`（不执行）上传 ${key}.jpg → ${spec.text}（${Math.round(file.size / 1024)} KB）`); continue; }
          const name = await uploadPhoto(item.orderId, file, spec, ext);
          log(`已上传 ${key}.jpg → ${spec.text}`);
          // 上传后附件类型没自动认出来：按我们取的文件名补上
          const rows = await orderFiles(item.orderId);
          const row = rows.find((r) => r.new_name === name);
          if (row && !row.new_filename) await post('api/dynamic/new_uploadfile/SaveAndFetch', { $id: row.$id, new_filename: spec.type });
        }
        return 'fields';
      }
      case 'fields': {
        const want = {
          new_handoverdate: dateIso(item.date || ctx.date),
          new_acceptancepassed: true,
          new_isneedonsitetraining: false,
          new_existfault: false,
        };
        if (item.hours) want.new_systemrunningtime = Number(item.hours);
        const o = item.dryNew ? {} : await readOrder(item.orderId);
        if (!o.new_equipmentcontact1) want.new_equipmentcontact1 = ctx.contact.name;
        if (!o.new_equipmentcontacttel) want.new_equipmentcontacttel = ctx.contact.phone;
        if (o.new_travelmode === null || o.new_travelmode === undefined) want.new_travelmode = 30;
        const text = `交机日期 ${item.date || ctx.date}、Acceptance Passed、无需培训、无故障${item.hours ? `、工时 ${item.hours}` : ''}`;
        if (ctx.dry) { log(`（不执行）写入 ${text}`); return 'checks'; }
        await saveOrder({ $id: item.orderId, ...want });
        log(`已写入 ${text}`);
        return 'checks';
      }
      case 'checks': {
        // 检查项没填结果的标成 Passed（和你在网页上一项项点“通过”一样）
        if (item.dryNew) { log('（不执行）检查项没填结果的标成 Passed'); return 'onSite'; }
        const rows = await orderChecks(item.orderId);
        const empty = rows.filter((r) => r.new_checkresult === null || r.new_checkresult === undefined);
        if (empty.length) {
          if (ctx.dry) { log(`（不执行）${empty.length} 个检查项标成 Passed`); return 'onSite'; }
          for (const r of empty) await post('api/dynamic/new_consultationordercheckitem/SaveAndFetch', { $id: r.$id, new_checkresult: 10 });
          log(`${empty.length} 个检查项标成 Passed`);
        }
        return 'onSite';
      }
      case 'onSite': {
        const st = await status();
        if (DONE.includes(st)) return 'complete';
        if (ctx.dry) { log('（不执行）现场完工'); return 'complete'; }
        await get(`api/service/SanyConsultationOrder/serviceFinishedCheckOnNow?consultationOrderid=${item.orderId}`);
        log('已现场完工');
        return 'complete';
      }
      case 'complete': {
        const st = await status();
        if (st === ST.InApproval || st === ST.Completed) { log(`已是 ${ST_TEXT[st]}`); return null; }
        if (ctx.dry) { log('（不执行）服务完工（提交审批）'); return null; }
        await get(`api/service/SanyConsultationOrder/serviceFinishedCheck?consultationOrderid=${item.orderId}`);
        log('已服务完工（提交审批）');
        return null;
      }
      default:
        return null;
    }
  }

  window.__dpHo = { step, findEquipment, handoverOrders, orderFiles, orderChecks, currentUser, Skip }; // 排查用

  // ---------- 面板 ----------
  const state = { root: null, machines: {}, checked: new Set(), dates: {}, items: [], running: false, pause: false, skip: false };
  function saveRun() {
    try {
      localStorage.setItem(LS, JSON.stringify({
        items: state.items.map(({ machine, ...x }) => x), date: $('dpDate').value, contact: $('dpContact').value, phone: $('dpPhone').value,
      }));
    } catch { /* 无所谓 */ }
  }

  const css = `
  #dpHo{position:fixed;right:16px;bottom:16px;width:560px;max-height:86vh;z-index:99999;background:#fff;border:1px solid #c9d2dc;border-radius:8px;box-shadow:0 6px 24px rgba(0,0,0,.18);font:13px/1.45 -apple-system,Segoe UI,Microsoft YaHei,sans-serif;color:#1f2a37;display:flex;flex-direction:column}
  #dpHo header{background:#123a6b;color:#fff;padding:8px 12px;border-radius:8px 8px 0 0;display:flex;justify-content:space-between;align-items:center;cursor:pointer}
  #dpHo .body{padding:10px 12px;overflow:auto}
  #dpHo.min .body{display:none}
  #dpHo label{display:block;margin:6px 0 2px;color:#55606e}
  #dpHo input[type=text],#dpHo input[type=date]{width:100%;box-sizing:border-box;padding:5px 7px;border:1px solid #c9d2dc;border-radius:4px;font:inherit}
  #dpHo .row{display:flex;gap:8px;margin-top:8px;flex-wrap:wrap}
  #dpHo .row>*{flex:1}
  #dpHo button{padding:6px 8px;border:1px solid #9fb0c2;background:#f4f7fa;border-radius:4px;cursor:pointer;font:inherit}
  #dpHo button.pri{background:#1565c0;color:#fff;border-color:#1565c0}
  #dpHo button:disabled{opacity:.5;cursor:default}
  #dpHo table{width:100%;border-collapse:collapse;margin-top:8px}
  #dpHo td,#dpHo th{border-bottom:1px solid #eef1f4;padding:3px 4px;text-align:left;vertical-align:middle}
  #dpHo td input[type=date]{width:132px;padding:2px 4px}
  #dpHo .ph{display:inline-block;width:16px;text-align:center;border-radius:3px;margin-right:2px;background:#eee;color:#999}
  #dpHo .ph.y{background:#e3f4e6;color:#1b7a2e}
  #dpHo .muted{color:#7a8794}
  #dpHo .bad{color:#c62828}
  #dpHo .ok{color:#1b7a2e}
  #dpHo pre{background:#0f1720;color:#d9e2ec;padding:8px;border-radius:4px;max-height:200px;overflow:auto;white-space:pre-wrap;margin:8px 0 0;font:12px/1.4 Consolas,monospace}
  #dpHo .tbl{max-height:260px;overflow:auto}`;
  const style = document.createElement('style');
  style.textContent = css;
  document.head.appendChild(style);
  const box = document.createElement('div');
  box.id = 'dpHo';
  box.innerHTML = `
    <header><b>DP 交机批量 <span style="font-weight:400;opacity:.8">v${VERSION}</span></b><span id="dpMin">—</span></header>
    <div class="body">
      <div class="row">
        <div><label>默认交机日期（下面每台机可以单独选）</label><input id="dpDate" type="date"></div>
      </div>
      <div class="row">
        <div><label>Service Contact Person</label><input id="dpContact" type="text" placeholder="例如 Rasool Khan"></div>
        <div><label>Service Contact Phone</label><input id="dpPhone" type="text" placeholder="例如 02890 844251"></div>
      </div>
      <label>Description（可不填）</label><input id="dpDesc" type="text">
      <div class="row">
        <button id="dpPick">选择照片总文件夹</button>
        <button id="dpReuse">沿用上次文件夹</button>
      </div>
      <div id="dpRoot" class="muted" style="margin-top:6px"></div>
      <div class="row" style="align-items:center"><button id="dpAll">全选</button><button id="dpNone">全不选</button><span id="dpCount" class="muted" style="flex:2;text-align:right"></span></div>
      <div class="tbl"><table id="dpTable"></table></div>
      <div class="row">
        <button id="dpDry">先演练一遍（只查不写）</button>
        <button id="dpStart" class="pri">开始</button>
      </div>
      <div class="row">
        <button id="dpPause">暂停</button>
        <button id="dpSkip">跳过当前这台</button>
        <button id="dpClear">清除任务</button>
      </div>
      <pre id="dpLog"></pre>
    </div>`;
  document.body.appendChild(box);
  const $ = (id) => box.querySelector(`#${id}`);
  $('dpMin').parentElement.onclick = () => box.classList.toggle('min');
  $('dpDate').value = today();
  $('dpDate').max = today();

  function log(t) {
    const d = new Date();
    const line = `[${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}] ${t}`;
    const el = $('dpLog');
    el.textContent += `${line}\n`;
    el.scrollTop = el.scrollHeight;
  }

  function render() {
    const rows = Object.values(state.machines).sort((a, b) => a.sn.localeCompare(b.sn));
    const itemBy = Object.fromEntries(state.items.map((x) => [x.sn, x]));
    $('dpTable').innerHTML = rows.length ? `<tr><th></th><th>机号</th><th>工时</th><th>照片</th><th>交机日期</th><th>状态</th></tr>${rows.map((m) => {
      const on = state.checked.has(m.sn);
      const it = itemBy[m.sn];
      const st = it ? (it.stage === 'done' ? `<span class="ok">完成 ${h(it.orderNo || '')}</span>` : it.stage === 'skipped' ? `<span class="muted">跳过：${h(it.note)}</span>` : it.stage === 'failed' ? `<span class="bad">出错：${h(it.note)}</span>` : `<span class="muted">${h(it.stage)}</span>`)
        : (!photoOk(m) ? '<span class="bad">照片不全</span>' : (!m.ok ? '<span class="bad">文件夹名没有工时</span>' : ''));
      return `<tr><td><input type="checkbox" data-sn="${h(m.sn)}" ${on ? 'checked' : ''}></td><td>${h(m.sn)}</td><td>${h(m.hours)}</td>
        <td>${['1', '2', '3', '4', '5'].map((x) => `<span class="ph ${m.files[x] ? 'y' : ''}">${x}</span>`).join('')}</td>
        <td><input type="date" data-date="${h(m.sn)}" max="${today()}" value="${h(state.dates[m.sn] || '')}" title="不选就用上面的默认交机日期"></td><td>${st}</td></tr>`;
    }).join('')}` : '<tr><td class="muted">还没选照片文件夹</td></tr>';
    $('dpCount').textContent = rows.length ? `已勾选 ${[...state.checked].filter((k) => state.machines[k]).length} 台 / 共 ${rows.length} 台` : '';
  }
  $('dpTable').addEventListener('change', (e) => {
    const sn = e.target.dataset.sn;
    if (sn) { if (e.target.checked) state.checked.add(sn); else state.checked.delete(sn); render(); return; }
    const d = e.target.dataset.date;
    if (d) state.dates[d] = e.target.value || '';
  });
  $('dpAll').onclick = () => { for (const k of Object.keys(state.machines)) state.checked.add(k); render(); };
  $('dpNone').onclick = () => { state.checked.clear(); render(); };

  async function useRoot(root) {
    state.root = root;
    $('dpRoot').textContent = `照片总文件夹：${root.name}（扫描中…）`;
    state.machines = await scanRoot(root);
    state.checked = new Set(Object.values(state.machines).filter((m) => photoOk(m) && m.ok).map((m) => m.sn));
    $('dpRoot').textContent = `照片总文件夹：${root.name}，找到 ${Object.keys(state.machines).length} 台`;
    render();
  }
  $('dpPick').onclick = async () => {
    if (!window.showDirectoryPicker) return alert('这个浏览器不支持选文件夹，请用 Edge 或 Chrome');
    try {
      const root = await window.showDirectoryPicker({ id: 'dp-handover', mode: 'read' });
      await idbSet('root', root);
      await useRoot(root);
    } catch (e) { if (e?.name !== 'AbortError') log(`选文件夹失败：${errText(e)}`); }
  };
  $('dpReuse').onclick = async () => {
    const root = await idbGet('root');
    if (!root) return log('还没选过文件夹，先点“选择照片总文件夹”');
    try {
      if ((await root.queryPermission({ mode: 'read' })) !== 'granted' && (await root.requestPermission({ mode: 'read' })) !== 'granted') return log('没有读取这个文件夹的权限');
      await useRoot(root);
    } catch (e) { log(`读取上次的文件夹失败：${errText(e)}`); }
  };

  // 联系人：没填就用我最近一张交机单上的
  (async () => {
    try {
      const saved = JSON.parse(localStorage.getItem(LS) || '{}');
      if (saved.contact) $('dpContact').value = saved.contact;
      if (saved.phone) $('dpPhone').value = saved.phone;
      if (!$('dpContact').value) {
        for (let i = 0; i < 20 && !window.rt?.get; i += 1) await sleep(500);
        const r = await get(`api/dynamic/new_consultationorder?$top=20&$orderby=createdon desc&$select=new_equipmentcontact1,new_equipmentcontacttel&$filter=${encodeURIComponent('new_ordertype eq 3')}`);
        const o = (r?.Entities || []).find((x) => x.new_equipmentcontact1 && x.new_equipmentcontacttel);
        if (o && !$('dpContact').value) { $('dpContact').value = o.new_equipmentcontact1; $('dpPhone').value = o.new_equipmentcontacttel; }
      }
    } catch { /* 不影响 */ }
  })();

  // ---------- 执行 ----------
  async function run(dry) {
    if (state.running) return;
    const date = $('dpDate').value || today();
    const sns = [...state.checked].filter((k) => state.machines[k]).sort();
    if (!sns.length) return log('没有勾选机号');
    for (const sn of sns) if ((state.dates[sn] || '') > today()) return log(`${sn} 的交机日期 ${state.dates[sn]} 是以后的日子`);
    if (date > today()) return log('默认交机日期不能是以后的日子');
    const contact = { name: $('dpContact').value.trim(), phone: $('dpPhone').value.trim() };
    if (!dry && !confirm(`开始做交机：共 ${sns.length} 台，默认交机日期 ${date}。\n会在 DP 里建交机单、传照片、现场完工并提交审批。\n\n确定开始？`)) return;
    // 接着上次没做完的同一批
    const prev = Object.fromEntries(state.items.filter((x) => !dry && !x.dry).map((x) => [x.sn, x]));
    state.items = sns.map((sn) => {
      const p = prev[sn] && !['done', 'skipped'].includes(prev[sn].stage) ? prev[sn] : null;
      return { ...(p || { sn, next: 'resolve', stage: 'pending' }), dry, machine: state.machines[sn], hours: state.machines[sn].hours, date: state.dates[sn] || '' };
    });
    state.running = true;
    state.pause = false;
    const ctx = { dry, date, contact, description: $('dpDesc').value.trim(), log };
    log(`${dry ? '开始演练' : '开始执行'}：${sns.length} 台，默认交机日期 ${date}，账号 ${(await currentUser().catch(() => ({}))).name || ''}`);
    let done = 0; let skipped = 0; let failed = 0;
    for (const item of state.items) {
      if (state.pause) break;
      if (['done', 'skipped'].includes(item.stage)) continue;
      item.stage = '进行中';
      if (item.date) log(`${item.sn}：这台机的交机日期 ${item.date}`);
      render();
      let tries = 0;
      while (item.next && !state.pause) {
        if (state.skip) { state.skip = false; item.stage = 'skipped'; item.note = '手动跳过'; break; }
        try {
          item.next = await step(item, ctx);
          tries = 0;
          if (!dry) saveRun();
        } catch (e) {
          if (e instanceof Skip) { item.stage = 'skipped'; item.note = e.message; log(`${item.sn}：跳过：${e.message}`); break; }
          tries += 1;
          if (tries < 2) { log(`${item.sn}：出错，5 秒后重试这一步：${errText(e)}`); await sleep(5000); continue; }
          item.stage = 'failed'; item.note = `${item.next}：${errText(e)}`; log(`${item.sn}：出错：${item.note}`);
          break;
        }
      }
      if (!item.next && item.stage === '进行中') { item.stage = 'done'; done += 1; } else if (item.stage === 'skipped') skipped += 1; else if (item.stage === 'failed') failed += 1;
      if (item.stage === '进行中') item.stage = 'pending';
      if (!dry) saveRun();
      render();
    }
    state.running = false;
    log(state.pause ? '已暂停（再点“开始”从停下的地方接着做）' : `全部做完：完成 ${done}，跳过 ${skipped}，出错 ${failed}`);
  }
  $('dpDry').onclick = () => run(true);
  $('dpStart').onclick = () => run(false);
  $('dpPause').onclick = () => { if (state.running) { state.pause = true; log('收到暂停：这一步做完就停'); } };
  $('dpSkip').onclick = () => { if (state.running) { state.skip = true; log('收到跳过：这一步做完就跳过这台'); } };
  $('dpClear').onclick = () => { if (state.running) return log('正在执行，先暂停'); state.items = []; localStorage.removeItem(LS); render(); log('已清除任务'); };

  // 上次没做完的任务：选好同一个文件夹后点“开始”会接着做
  try {
    const saved = JSON.parse(localStorage.getItem(LS) || '{}');
    if (saved.items?.length) {
      state.items = saved.items;
      if (saved.date) $('dpDate').value = saved.date;
      const left = saved.items.filter((x) => !['done', 'skipped'].includes(x.stage)).length;
      if (left) log(`上次还有 ${left} 台没做完；点“沿用上次文件夹”再点“开始”会接着做`);
    }
  } catch { /* 无所谓 */ }
  render();
})();
