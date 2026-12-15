// Saves every order to your OneDrive: a folder per order with the photos, documents, the order details and,
// once approved, the FIN 320 / certificate / FIN 355/MV. Connected once in Admin → Settings → OneDrive backup.
//
// Uses Microsoft Graph with your own Azure app registration. Two ways to choose in Settings:
// - "appfolder" (default): permission Files.ReadWrite.AppFolder. The app can only reach its own folder,
//   OneDrive → Apps → <app name>; Microsoft enforces that.
// - "folder": saves into a folder you name, e.g. "Work/PST Appraisals". Needs Files.ReadWrite, which
//   Microsoft grants for the whole OneDrive; this code only ever writes inside that folder.
// Works with a personal OneDrive or a work (Microsoft 365) one. The refresh token is kept in Settings.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const settings = require('./settings');
const UPLOAD_GROUPS = require('./uploads');

const GRAPH = 'https://graph.microsoft.com/v1.0';
const useAppFolder = () => (process.env.ONEDRIVE_ACCESS || 'appfolder') !== 'folder';
const scopes = () => `offline_access ${useAppFolder() ? 'Files.ReadWrite.AppFolder' : 'Files.ReadWrite'} User.Read`;
// Where paths start: the app's own folder, or the top of your OneDrive (then ONEDRIVE_FOLDER comes first).
const root = () => (useAppFolder() ? '/me/drive/special/approot' : '/me/drive/root');
const SMALL_UPLOAD = 4 * 1024 * 1024; // Graph's limit for a single-request upload
const CHUNK = 320 * 1024 * 16; // 5 MiB; upload-session chunks must be multiples of 320 KiB

const e = () => process.env;
const tenant = () => e().ONEDRIVE_TENANT || 'common';
const baseUrl = () => (e().BASE_URL || `http://localhost:${e().PORT || 3000}`).replace(/\/$/, '');
const redirectUri = () => `${baseUrl()}/admin/onedrive/callback`;
const isConfigured = () => Boolean(e().ONEDRIVE_CLIENT_ID && e().ONEDRIVE_CLIENT_SECRET);
// Changing "Where to save" changes the permission, so it needs a new sign-in.
const isConnected = () => isConfigured() && Boolean(e().ONEDRIVE_REFRESH_TOKEN) && (e().ONEDRIVE_CONNECTED_ACCESS || 'appfolder') === ((e().ONEDRIVE_ACCESS || 'appfolder') === 'folder' ? 'folder' : 'appfolder');
const needsReconnect = () => isConfigured() && Boolean(e().ONEDRIVE_REFRESH_TOKEN) && !isConnected();

// ---------- sign-in ----------
// The sign-in "state" is signed with the client secret and carries its own expiry, so whichever copy of
// the app receives Microsoft's reply can check it (several copies may be running).
const sign = (msg) => crypto.createHmac('sha256', String(e().ONEDRIVE_CLIENT_SECRET)).update(msg).digest('hex').slice(0, 32);
function newState() {
  const msg = `${Date.now() + 15 * 60 * 1000}.${crypto.randomBytes(8).toString('hex')}`;
  return `${msg}.${sign(msg)}`;
}
function validState(state) {
  const i = state.lastIndexOf('.');
  if (i < 0) return false;
  const msg = state.slice(0, i), sig = state.slice(i + 1);
  const a = Buffer.from(sig), b = Buffer.from(sign(msg));
  return a.length === b.length && crypto.timingSafeEqual(a, b) && Number(msg.split('.')[0]) > Date.now();
}

function authUrl() {
  const state = newState();
  const q = new URLSearchParams({ client_id: e().ONEDRIVE_CLIENT_ID, response_type: 'code', redirect_uri: redirectUri(), response_mode: 'query', scope: scopes(), state, prompt: 'select_account' });
  return `https://login.microsoftonline.com/${encodeURIComponent(tenant())}/oauth2/v2.0/authorize?${q}`;
}

async function tokenRequest(params) {
  const body = new URLSearchParams({ client_id: e().ONEDRIVE_CLIENT_ID, client_secret: e().ONEDRIVE_CLIENT_SECRET, scope: scopes(), ...params });
  const res = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(tenant())}/oauth2/v2.0/token`, { method: 'POST', body });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.access_token) throw new Error(json.error_description || json.error || `Microsoft sign-in failed (${res.status})`);
  if (json.refresh_token && json.refresh_token !== e().ONEDRIVE_REFRESH_TOKEN) settings.save({ ONEDRIVE_REFRESH_TOKEN: json.refresh_token });
  token = { value: json.access_token, expires: Date.now() + (json.expires_in - 120) * 1000 };
  return token.value;
}

async function finishSignIn(code, state) {
  if (!validState(state)) throw new Error('That sign-in link expired. Please click Connect OneDrive again.');
  await tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: redirectUri() });
  const me = await graph('GET', '/me');
  const appFolder = useAppFolder() ? await graph('GET', root()) : {}; // creates the app folder the first time
  settings.save({ ONEDRIVE_ACCOUNT: me.userPrincipalName || me.mail || me.displayName || 'connected', ONEDRIVE_APP_FOLDER: appFolder.name || '', ONEDRIVE_CONNECTED_ACCESS: useAppFolder() ? 'appfolder' : 'folder' });
}

function disconnect() {
  token = null;
  settings.save({ ONEDRIVE_REFRESH_TOKEN: null, ONEDRIVE_ACCOUNT: null, ONEDRIVE_APP_FOLDER: null, ONEDRIVE_CONNECTED_ACCESS: null });
}

let token = null;
async function accessToken() {
  if (token && token.expires > Date.now()) return token.value;
  if (!isConnected()) throw new Error('OneDrive isn\'t connected. Go to Admin → Settings → OneDrive backup.');
  return tokenRequest({ grant_type: 'refresh_token', refresh_token: e().ONEDRIVE_REFRESH_TOKEN });
}

// ---------- Graph calls ----------
async function graph(method, url, body, headers = {}) {
  const res = await fetch(url.startsWith('http') ? url : GRAPH + url, {
    method, body, headers: { Authorization: `Bearer ${await accessToken()}`, ...(body && !(body instanceof Buffer) ? { 'Content-Type': 'application/json' } : {}), ...headers },
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`OneDrive: ${(json.error && json.error.message) || res.status}`);
  return json;
}

// OneDrive path segments can't contain these characters or end in a dot or space.
const clean = (s) => String(s || '').replace(/["*:<>?/\\|#%]/g, '-').replace(/\s+/g, ' ').trim().replace(/[. ]+$/, '').slice(0, 120) || '-';
const drivePath = (p) => p.split('/').map((seg) => encodeURIComponent(seg)).join('/');

// Uploads (or replaces) one file; missing folders are created along the way.
async function putFile(filePath, buffer, contentType = 'application/octet-stream') {
  if (buffer.length <= SMALL_UPLOAD) {
    return graph('PUT', `${root()}:/${drivePath(filePath)}:/content`, buffer, { 'Content-Type': contentType });
  }
  const session = await graph('POST', `${root()}:/${drivePath(filePath)}:/createUploadSession`, JSON.stringify({ item: { '@microsoft.graph.conflictBehavior': 'replace' } }));
  let result;
  for (let start = 0; start < buffer.length; start += CHUNK) {
    const part = buffer.subarray(start, Math.min(start + CHUNK, buffer.length));
    const res = await fetch(session.uploadUrl, { method: 'PUT', body: part, headers: { 'Content-Range': `bytes ${start}-${start + part.length - 1}/${buffer.length}` } });
    if (!res.ok && res.status !== 202) throw new Error(`OneDrive upload failed (${res.status})`);
    result = await res.json().catch(() => ({}));
  }
  return result;
}

// ---------- what goes in each order's folder ----------
function baseFolder() {
  return String(e().ONEDRIVE_FOLDER || (useAppFolder() ? '' : 'PST Appraisals')).split('/').map((x) => x.trim()).filter(Boolean).map(clean).join('/');
}

// Keeps using the folder an order was first saved to (so renaming the customer doesn't start a new folder),
// unless you've since changed where orders are saved.
function folderFor(sub) {
  const prev = sub.onedrive && sub.onedrive.folder;
  const base = baseFolder();
  if (prev && (base ? prev.startsWith(base + '/') : true) && sub.onedrive.access === (useAppFolder() ? 'appfolder' : 'folder')) return prev;
  const d = sub.data;
  const vehicle = [d.year, d.make, d.model].filter(Boolean).join(' ');
  // The folder from Settings (may be nested, like "Work/PST Appraisals"), then a month folder, then the order.
  return [base, clean((sub.created_at || '').slice(0, 7)), clean(`${sub.ref} - ${sub.name} - ${vehicle}`)].filter(Boolean).join('/');
}

function detailsText(sub) {
  const d = sub.data;
  const line = (label, v) => (v === undefined || v === null || v === '' ? '' : `${label}: ${v}\n`);
  const fmt = (n) => (n ? '$' + Number(n).toLocaleString('en-CA', { minimumFractionDigits: 2 }) : '');
  const label = (g) => (UPLOAD_GROUPS.find((x) => x.key === g || (g === 'vin' && x.key === 'vinphoto')) || {}).label || g;
  return `ORDER ${sub.ref}\n${'='.repeat(40)}\n` +
    line('Status', { awaiting_payment: 'Awaiting payment', paid: 'Paid, ready to review', completed: 'Appraisal sent' }[sub.status] || sub.status) +
    line('Submitted', sub.created_at) + line('Paid', sub.paid_at) + line('Appraisal sent', sub.completed_at) +
    line('Payment', d.payment_method === 'etransfer' ? 'e-Transfer' : 'Card (Stripe)') +
    `\nCUSTOMER\n` + line('Name', sub.name) + line('Email', sub.email) + line('Phone', d.phone) +
    line('Address', [d.address, d.city, d.province || 'BC', d.postal].filter(Boolean).join(', ')) +
    `\nVEHICLE\n` + line('VIN', d.vin) + line('Year / make / model', [d.year, d.make, d.model, d.trim].filter(Boolean).join(' ')) +
    line('Colour', d.colour) + line('Plate', d.plate) + line('Odometer', d.odometer ? `${Number(d.odometer).toLocaleString('en-CA')} ${d.odometer_unit || 'km'}` : '') +
    line('Condition', d.condition) + line('Reported issues', [].concat(d.issues || []).join(', ')) + line('Condition notes', d.description) +
    `\nSALE\n` + line('Purchase price', fmt(d.purchase_price)) + line('Date of sale', d.sale_date) + line('Black Book value', fmt(d.black_book)) +
    line('Registered with ICBC', d.registered === 'yes' ? `Yes, on ${d.registered_date}` : 'Not yet') + line('PST paid', fmt(d.pst_paid)) +
    `\nAPPRAISAL\n` + line('Appraised value', fmt(sub.appraised_value)) + line('FIN 320 condition', sub.fin_condition) + line('Appraiser comments', sub.appraiser_notes) +
    line('Internal notes', d.admin_notes) + (d.photos_by_email ? 'Photos: customer is emailing them\n' : '') +
    ((sub.sent || []).length ? `\nSENT (${sub.sent.length})\n` + sub.sent.map((x) => `- ${x.at}: to ${x.name} <${x.email}>, appraised ${fmt(x.value)}\n`).join('') : '') +
    `\nFILES (${sub.photos.length})\n` + sub.photos.map((p) => `- ${label(p.group)}: ${p.name || p.file}\n`).join('');
}

// Saves the order folder. forms = [{ filename, content }] to add under Forms/ (after approval).
// Photos already in this folder (listed in `done`) are skipped unless full = true.
// Every sent version saved in sentDir/<ref>/<stamp>/ goes to Forms/<stamp> - <name>/.
async function syncOrder(sub, { uploadsDir, sentDir, forms = [], full = false } = {}) {
  const folder = folderFor(sub);
  const prev = sub.onedrive && sub.onedrive.folder === folder && !full ? new Set(sub.onedrive.done || []) : new Set();
  const done = [];
  const counts = {};
  for (const p of sub.photos.map((x) => (typeof x === 'string' ? { file: x, group: 'vehicle', name: x } : x))) {
    const src = path.join(uploadsDir, path.basename(p.file));
    if (!fs.existsSync(src)) continue;
    const box = clean((UPLOAD_GROUPS.find((x) => x.key === p.group || (p.group === 'vin' && x.key === 'vinphoto')) || {}).label || p.group);
    counts[box] = (counts[box] || 0) + 1;
    const ext = path.extname(p.file);
    const name = clean(`${counts[box]} - ${path.basename(p.name || p.file, path.extname(p.name || p.file))}`) + ext;
    done.push(p.file);
    if (prev.has(p.file)) continue;
    await putFile(`${folder}/Photos and documents/${box}/${name}`, fs.readFileSync(src), p.pdf ? 'application/pdf' : 'image/jpeg');
  }
  for (const sent of sub.sent || []) {
    for (const file of sent.files || []) {
      const key = `sent:${sent.stamp}/${file}`;
      done.push(key);
      if (prev.has(key)) continue;
      const src = path.join(sentDir || '', sub.ref, sent.stamp, file);
      if (!fs.existsSync(src)) continue;
      await putFile(`${folder}/Forms/${clean(`${sent.stamp} - ${sent.name}`)}/${clean(file.replace(/\.[^.]+$/, ''))}${path.extname(file)}`, fs.readFileSync(src), file.endsWith('.pdf') ? 'application/pdf' : 'text/plain');
    }
  }
  // Older orders sent before history was kept: the current version, rebuilt.
  for (const f of forms) await putFile(`${folder}/Forms/Current version/${clean(f.filename.replace(/\.pdf$/i, ''))}.pdf`, f.content, 'application/pdf');
  await putFile(`${folder}/Order details.txt`, Buffer.from(detailsText(sub), 'utf8'), 'text/plain');
  await putFile(`${folder}/order.json`, Buffer.from(JSON.stringify(sub, null, 2), 'utf8'), 'application/json');
  const item = await graph('GET', `${root()}:/${drivePath(folder)}`);
  return { url: item.webUrl, folder, done, access: useAppFolder() ? 'appfolder' : 'folder' };
}

// One sync at a time, so uploads don't compete and the sign-in token is only refreshed once.
let queue = Promise.resolve();
const enqueue = (job) => (queue = queue.then(job, job));

module.exports = { isConfigured, isConnected, needsReconnect, authUrl, finishSignIn, disconnect, syncOrder, enqueue, folderFor, redirectUri, detailsText };
