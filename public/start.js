const form = document.getElementById('appraisal'), err = document.getElementById('err');
const regFields = document.getElementById('reg-fields'), regDate = form.registered_date;

// Registration date and PST paid are only asked for when the vehicle is already registered.
function syncRegistered() {
  const yes = form.registered.value === 'yes';
  regFields.hidden = !yes;
  regDate.required = yes;
}
form.querySelectorAll('input[name=registered]').forEach((r) => r.addEventListener('change', syncRegistered));
syncRegistered();

// Each upload box keeps its own list, so customers can add files in several goes and remove mistakes.
const picked = {};
document.querySelectorAll('.up-box').forEach((box) => {
  const key = box.dataset.group, input = box.querySelector('input[type=file]'), previews = box.querySelector('.previews');
  picked[key] = [];
  const draw = () => {
    previews.innerHTML = '';
    picked[key].forEach((f, i) => {
      const tile = document.createElement('div');
      tile.className = 'tile';
      tile.innerHTML = f.type === 'application/pdf' ? `<span class="pdf">PDF</span><small></small>` : '<img alt="">';
      if (f.type === 'application/pdf') tile.querySelector('small').textContent = f.name; else tile.querySelector('img').src = URL.createObjectURL(f);
      const x = document.createElement('button');
      x.type = 'button'; x.className = 'rm'; x.setAttribute('aria-label', 'Remove ' + f.name); x.textContent = '×';
      x.onclick = () => { picked[key].splice(i, 1); draw(); };
      tile.appendChild(x);
      previews.appendChild(tile);
    });
    box.classList.toggle('has-files', picked[key].length > 0);
  };
  input.addEventListener('change', () => { picked[key].push(...input.files); input.value = ''; draw(); });
});

// Shows an error. With offerEmail, also offers to send the order without files and email the photos instead.
function showError(text, offerEmail = false) {
  err.innerHTML = '';
  const p = document.createElement('p');
  p.textContent = text;
  err.appendChild(p);
  if (offerEmail) {
    const box = document.createElement('div');
    box.className = 'email-instead';
    box.innerHTML = '<p><b>Having trouble with the photos?</b> Continue without them and email them to us after you pay. Your order number will be on the next page.</p>';
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'btn';
    b.textContent = 'Email my photos instead and continue';
    b.onclick = () => submitOrder(false);
    box.appendChild(b);
    err.appendChild(box);
  }
  err.hidden = false;
  err.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

form.addEventListener('submit', (e) => {
  e.preventDefault();
  err.hidden = true;
  if (!form.checkValidity()) return form.reportValidity();
  const missing = [...document.querySelectorAll('.up-box[data-required]')].filter((b) => !picked[b.dataset.group].length);
  if (missing.length) { missing.forEach((b) => b.classList.add('missing')); return showError('Please add: ' + missing.map((b) => b.querySelector('b').textContent).join('; ') + '.', true); }
  if (picked.vehicle.length < 4) return showError('Please add at least 4 vehicle photos: front, back, a side and the odometer.', true);
  submitOrder(true);
});

// withPhotos = false sends the order without any files; the customer emails them instead.
async function submitOrder(withPhotos) {
  if (!form.checkValidity()) return form.reportValidity();
  const btn = form.querySelector('button[type=submit]');
  const label = btn.dataset.label || (btn.dataset.label = btn.innerHTML);
  const status = (t) => { btn.textContent = t; };
  btn.disabled = true;
  err.hidden = true;
  try {
    status(withPhotos ? 'Preparing photos…' : 'Sending your order…');
    const body = new FormData(form);
    for (const [key, files] of Object.entries(picked)) {
      body.delete(key);
      if (!withPhotos) continue;
      for (const f of files) {
        const out = await shrink(f);
        body.append(key, out, out === f ? f.name : f.name.replace(/\.[^.]+$/, '') + '.jpg');
      }
    }
    if (!withPhotos) body.append('photos_by_email', '1');
    if (form.registered.value !== 'yes') { body.delete('registered_date'); body.delete('pst_paid'); }
    const json = await upload(body, (pct) => status(pct < 100 ? `Uploading… ${pct}%` : 'Opening secure payment…'));
    location.href = json.url;
  } catch (ex) {
    // Offer the email route for anything to do with sending files; not for a form field the customer needs to fix.
    showError(ex.message, withPhotos && ex.offerEmail !== false);
    btn.disabled = false; btn.innerHTML = label;
  }
}
if (location.search.includes('cancelled')) showError("Payment was cancelled. Your details are saved, so you can try again.");

// VIN lookup: once 17 valid characters are typed, fill in year, make, model and trim from NHTSA's free
// vehicle database (covers almost every car sold in Canada). Only fills boxes the customer hasn't typed in.
const vinInput = document.getElementById('vin-input'), vinStatus = document.getElementById('vin-status');
const autoFields = ['year', 'make', 'model', 'trim'].map((n) => form.querySelector(`input[name="${n}"]`));
autoFields.forEach((f) => f.addEventListener('input', () => { delete f.dataset.auto; }));
const titleCase = (s) => (/[a-z]/.test(s) ? s : s.toLowerCase().replace(/\b[a-z]/g, (c) => c.toUpperCase()).replace(/\bBmw\b|\bGmc\b|\bRam\b/g, (m) => m.toUpperCase()));
let lastVin = '';

async function lookUpVin() {
  const vin = vinInput.value.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (vin !== vinInput.value) vinInput.value = vin;
  vinStatus.className = 'vin-status';
  if (vin.length < 17) { lastVin = ''; vinStatus.textContent = vin ? `${17 - vin.length} more character${vin.length === 16 ? '' : 's'} to go.` : "Enter the VIN and we'll fill in the year, make and model for you."; return; }
  if (/[IOQ]/.test(vin)) { vinStatus.className = 'vin-status bad'; vinStatus.textContent = "VINs never use the letters I, O or Q. Check for a 1 or 0 typed as a letter."; return; }
  if (vin === lastVin) return;
  lastVin = vin;
  vinStatus.textContent = 'Looking up this VIN…';
  try {
    const res = await fetch(`https://vpic.nhtsa.dot.gov/api/vehicles/DecodeVinValues/${vin}?format=json`);
    const v = (await res.json()).Results[0];
    if (vin !== lastVin) return; // the VIN changed while we were waiting
    const found = { year: v.ModelYear, make: v.Make && titleCase(v.Make), model: v.Model, trim: v.Trim || v.Series };
    if (!found.year || !found.make) throw new Error('not found');
    for (const f of autoFields) {
      const val = found[f.name];
      if (val && (!f.value || f.dataset.auto)) { f.value = val; f.dataset.auto = '1'; }
    }
    vinStatus.className = 'vin-status ok';
    vinStatus.textContent = `Found: ${[found.year, found.make, found.model, found.trim].filter(Boolean).join(' ')}. Please check it matches the vehicle.`;
  } catch {
    vinStatus.className = 'vin-status';
    vinStatus.textContent = "We couldn't look up this VIN automatically. Please fill in the vehicle details below.";
  }
}
vinInput.addEventListener('input', lookUpVin);
lookUpVin();

// Phone photos are often 3–8 MB each. Resize to at most 2000 px and re-save as JPEG (usually under 0.5 MB)
// so the upload is quick on mobile data. PDFs, small images and anything the browser can't read are sent as-is.
async function shrink(file) {
  if (!file.type.startsWith('image/') || file.size < 600 * 1024) return file;
  try {
    const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
    const scale = Math.min(1, 2000 / Math.max(bmp.width, bmp.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bmp.width * scale); canvas.height = Math.round(bmp.height * scale);
    canvas.getContext('2d').drawImage(bmp, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.82));
    return blob && blob.size < file.size ? blob : file;
  } catch { return file; }
}

// Sends the order with upload progress, and gives up with a clear message instead of spinning forever.
function upload(body, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/submit');
    xhr.timeout = 4 * 60 * 1000;
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100)); };
    xhr.upload.onload = () => onProgress(100);
    xhr.onload = () => {
      let json = {};
      try { json = JSON.parse(xhr.responseText); } catch {}
      if (xhr.status >= 200 && xhr.status < 300 && json.url) return resolve(json);
      if (xhr.status === 413) return reject(new Error('Your photos are too large to upload together. Try removing a few, or call us at 604.635.3867.'));
      const e = new Error(json.error || `Something went wrong (error ${xhr.status}). Please try again, or call us at 604.635.3867.`);
      if (xhr.status === 400 && json.field) e.offerEmail = false; // a form field to fix, not a photo problem
      reject(e);
    };
    const fail = (msg) => () => reject(new Error(msg));
    xhr.onerror = fail('The connection dropped while sending your order. Please check your internet and try again.');
    xhr.ontimeout = fail('This is taking too long. Your connection may be slow. Please try again on Wi-Fi, or call us at 604.635.3867.');
    xhr.send(body);
  });
}
