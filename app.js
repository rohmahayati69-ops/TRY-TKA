/**
 * LOGIKA UTAMA APLIKASI CBT TKA - SMP ISLAM NURUSSALAM AL-KHOIR
 * Mendukung: PG, PGK (Multi-Pilih), Menjodohkan (JODOH), dan Gambar pada Soal (Upload Drive & URL)
 * Terhubung ke Backend Google Apps Script melalui URL pada config.js (APP_CONFIG.API_URL)
 */

const CFG = window.APP_CONFIG || {};
const el = id => document.getElementById(id);

const JODOH_COLORS = ['#0b7a43', '#2563eb', '#d97706', '#7c3aed', '#dc2626', '#0891b2'];

let activeLogoSrc = CFG.DEFAULT_LOGO_DATA_URI || '';
let currentUser = null, soalList = [], jawaban = {}, raguMap = {}, idx = 0, fontSizePx = 15;
let selectedJodohLeft = null;
let pendingSoalImage = null;
let timerId = null, heartbeatId = null, proktorPollId = null;
let examActive = false, isSubmitting = false, pelanggaranCount = 0, lastViolTime = 0;
let proktorDataCache = null, isProktorFetching = false;
let proktorAuth = null;

// === KOMUNIKASI API KE GOOGLE APPS SCRIPT ===
async function callApi(action, payload = {}, useProktorAuth = false) {
  const apiUrl = String(CFG.API_URL || '').trim();

  if (!apiUrl || apiUrl.includes('PASTE_URL') || !/^https?:\/\//i.test(apiUrl)) {
    throw new Error('URL Google Apps Script belum diisi di file config.js (bagian API_URL).');
  }

  const controller = new AbortController();
  const timeoutMs = Number(CFG.REQUEST_TIMEOUT_MS) || 30000;
  const timeoutHandle = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const bodyObj = { action, payload };
    if (useProktorAuth && proktorAuth) {
      bodyObj.auth = proktorAuth;
    }

    const response = await fetch(apiUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(bodyObj),
      redirect: 'follow',
      signal: controller.signal
    });

    const rawText = await response.text();
    let data;
    try {
      data = JSON.parse(rawText);
    } catch (e) {
      throw new Error('Respons server bukan JSON. Pastikan Deploy Web App diatur "Who has access: Anyone".');
    }

    if (data && data.ok === false && data.error) {
      throw new Error(data.error);
    }
    return data;
  } catch (err) {
    if (err.name === 'AbortError') {
      throw new Error('Koneksi ke server melebihi batas waktu. Periksa jaringan internet Anda.');
    }
    throw err;
  } finally {
    clearTimeout(timeoutHandle);
  }
}

// === NORMALISASI & FALLBACK LINK GAMBAR (TERMASUK LINK GOOGLE DRIVE) ===
function extractDriveId(url) {
  const s = String(url || '').trim();
  const m1 = s.match(/\/file\/d\/([a-zA-Z0-9_-]+)/);
  if (m1) return m1[1];
  const m2 = s.match(/[?&]id=([a-zA-Z0-9_-]+)/);
  if (m2 && s.includes('drive.google.com')) return m2[1];
  const m3 = s.match(/googleusercontent\.com\/d\/([a-zA-Z0-9_-]+)/);
  if (m3) return m3[1];
  return '';
}

function normalizeImageUrl(url) {
  const s = String(url || '').trim();
  if (!s) return '';
  if (s.startsWith('data:image/')) return s;
  const driveId = extractDriveId(s);
  if (driveId) {
    return `https://drive.google.com/thumbnail?id=${driveId}&sz=w1200`;
  }
  return s;
}

function bindImageWithFallback(imgEl, rawUrl, errEl) {
  const primary = normalizeImageUrl(rawUrl);
  const driveId = extractDriveId(rawUrl);
  let triedFallback = false;
  if (errEl) errEl.classList.add('hidden');
  imgEl.classList.remove('hidden');
  imgEl.onerror = () => {
    if (driveId && !triedFallback) {
      triedFallback = true;
      imgEl.src = `https://lh3.googleusercontent.com/d/${driveId}`;
      return;
    }
    imgEl.classList.add('hidden');
    if (errEl) errEl.classList.remove('hidden');
  };
  imgEl.src = primary;
}

function bukaZoomGambar(src) {
  if (!src) return;
  el('zoomImgTarget').src = src;
  el('modalZoomImg').classList.remove('hidden');
}

function tutupZoomGambar() {
  el('modalZoomImg').classList.add('hidden');
}

function setLogoEverywhere(url) {
  activeLogoSrc = (url && String(url).trim()) ? normalizeImageUrl(url) : (CFG.DEFAULT_LOGO_DATA_URI || '');
  const img = el('hdrLogoImg');
  if (img) {
    img.src = activeLogoSrc;
    img.onerror = () => {
      activeLogoSrc = CFG.DEFAULT_LOGO_DATA_URI || '';
      img.src = activeLogoSrc;
    };
  }
}

function handleError(err, showAlert = false) {
  if (el('btnLoginSiswa')) el('btnLoginSiswa').disabled = false;
  if (el('btnLoginProktor')) el('btnLoginProktor').disabled = false;
  if (el('btnMulaiUjian')) {
    el('btnMulaiUjian').disabled = false;
    el('btnMulaiUjian').textContent = 'MULAI UJIAN (LAYAR PENUH)';
  }
  if (el('btnSimpanSoal')) {
    el('btnSimpanSoal').disabled = false;
    el('btnSimpanSoal').textContent = 'Simpan Soal';
  }
  const msg = (err && err.message) ? err.message : 'Terjadi kesalahan koneksi ke server.';
  if (el('loginMsg')) el('loginMsg').textContent = msg;
  if (isSubmitting) {
    isSubmitting = false;
    el('btnKumpul').disabled = false;
    el('btnKumpul').textContent = 'Kumpulkan';
    alert('Gagal menyimpan ke server: ' + msg + '. Silakan coba klik Kumpulkan lagi.');
    return;
  }
  if (showAlert) alert(msg);
}

// === INISIALISASI HALAMAN ===
window.addEventListener('load', async () => {
  setLogoEverywhere('');
  if (CFG.NAMA_SEKOLAH) {
    el('hdrSub').textContent = `${CFG.NAMA_SEKOLAH} • ${CFG.SUBTITLE || ''}`;
    el('ftrText').innerHTML = `${esc(CFG.NAMA_SEKOLAH)} ${esc(CFG.SUBTITLE || '')} &copy; ${esc(CFG.TAHUN || '2026')} &mdash; Sistem CBT TKA`;
  }

  const apiUrl = String(CFG.API_URL || '').trim();
  if (!apiUrl || !/^https?:\/\//i.test(apiUrl)) {
    el('configAlert').classList.remove('hidden');
    return;
  }

  try {
    const s = await callApi('getPublicSettings');
    if (s && s.logoUrl) setLogoEverywhere(s.logoUrl);
    if (s && s.namaSekolah) {
      el('hdrSub').textContent = `${s.namaSekolah} • ${s.subtitle || ''}`;
    }
  } catch (err) {
    console.warn('Gagal memuat pengaturan awal:', err.message);
  }
});

window.addEventListener('resize', () => {
  if (examActive && soalList[idx] && soalList[idx].tipe === 'JODOH') {
    drawJodohLines();
  }
});

document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && !el('modalZoomImg').classList.contains('hidden')) {
    tutupZoomGambar();
  }
});

function switchTab(role) {
  el('formSiswa').classList.toggle('hidden', role !== 'siswa');
  el('formProktor').classList.toggle('hidden', role !== 'proktor');
  el('tabSiswa').className = role === 'siswa' ? 'py-3.5 bg-emerald-700 text-white' : 'py-3.5 bg-gray-100 text-gray-600';
  el('tabProktor').className = role === 'proktor' ? 'py-3.5 bg-amber-500 text-white' : 'py-3.5 bg-gray-100 text-gray-600';
  el('loginMsg').textContent = '';
}

function switchProktorTab(tabName) {
  ['live', 'siswa', 'soal', 'nilai', 'setting'].forEach(t => {
    el('pTab_' + t).classList.toggle('hidden', t !== tabName);
    el('pTabBtn_' + t).className = t === tabName
      ? 'px-4 py-2 rounded-lg text-xs md:text-sm font-bold bg-emerald-700 text-white'
      : 'px-4 py-2 rounded-lg text-xs md:text-sm font-bold bg-gray-100 hover:bg-gray-200 text-gray-700';
  });
}

// === UTILITAS TIPE SOAL & STATUS JAWABAN ===
function normalizeTipe(t) {
  const s = String(t || 'PG').trim().toUpperCase();
  if (s === 'PGK' || s.includes('KOMPLEKS')) return 'PGK';
  if (s === 'JODOH' || s.includes('JODOH') || s.includes('HUBUNG') || s.includes('SAMBUNG')) return 'JODOH';
  return 'PG';
}

function isSoalTerjawab(q) {
  const ans = jawaban[q.id];
  if (!ans) return false;
  const tipe = normalizeTipe(q.tipe);
  if (tipe === 'PGK') return Array.isArray(ans) && ans.length > 0;
  if (tipe === 'JODOH') return typeof ans === 'object' && Object.keys(ans).length > 0;
  return String(ans).trim() !== '';
}

function hitungSoalTerjawab() {
  return soalList.filter(isSoalTerjawab).length;
}

// === LOGIN & RUANG UJIAN SISWA ===
async function handleLoginSiswa(e) {
  e.preventDefault();
  el('btnLoginSiswa').disabled = true;
  el('loginMsg').textContent = 'Memeriksa akun...';
  try {
    const res = await callApi('loginSiswa', {
      nisn: el('inNisn').value,
      token: el('inToken').value,
      password: el('inPass').value
    });
    el('btnLoginSiswa').disabled = false;
    if (!res.ok) {
      el('loginMsg').textContent = res.message || 'Login gagal.';
      return;
    }
    currentUser = res.user;
    soalList = (res.soal || []).map(q => ({ ...q, tipe: normalizeTipe(q.tipe) }));
    pelanggaranCount = Number(currentUser.pelanggaranAwal || 0);
    jawaban = {};
    raguMap = {};
    selectedJodohLeft = null;
    if (res.settings && res.settings.logoUrl) setLogoEverywhere(res.settings.logoUrl);

    const cPg = soalList.filter(q => q.tipe === 'PG').length;
    const cPgk = soalList.filter(q => q.tipe === 'PGK').length;
    const cJodoh = soalList.filter(q => q.tipe === 'JODOH').length;
    const rincian = [
      cPg ? `${cPg} PG` : '',
      cPgk ? `${cPgk} PG Kompleks` : '',
      cJodoh ? `${cJodoh} Menjodohkan` : ''
    ].filter(Boolean).join(', ');

    el('viewLogin').classList.add('hidden');
    el('viewConfirm').classList.remove('hidden');
    el('txtMaxViol').textContent = currentUser.maxPelanggaran;
    el('confirmData').innerHTML = `
      <div><b>Nama:</b> ${esc(currentUser.nama)}</div>
      <div><b>NISN:</b> ${esc(currentUser.nisn)} | <b>Kelas:</b> ${esc(currentUser.kelas)}</div>
      <div><b>Mata Uji:</b> TKA ${esc(currentUser.mapel)} (${soalList.length} soal${rincian ? ': ' + rincian : ''})</div>
      <div><b>Durasi:</b> ${currentUser.durasi} menit</div>
      ${pelanggaranCount > 0 ? `<div class="text-red-600 font-bold">Catatan pelanggaran sesi sebelumnya: ${pelanggaranCount}/${currentUser.maxPelanggaran}</div>` : ''}
    `;
  } catch (err) {
    handleError(err);
  }
}

function masukFullscreen() {
  try {
    const root = document.documentElement;
    if (root.requestFullscreen) root.requestFullscreen().catch(() => {});
    else if (root.webkitRequestFullscreen) root.webkitRequestFullscreen();
  } catch (e) {}
}

async function mulaiUjianSekarang() {
  el('btnMulaiUjian').disabled = true;
  el('btnMulaiUjian').textContent = 'Menyiapkan ruang ujian...';
  masukFullscreen();

  try {
    const res = await callApi('mulaiSesiUjian', {
      nisn: currentUser.nisn,
      nama: currentUser.nama,
      kelas: currentUser.kelas,
      mapel: currentUser.mapel,
      totalSoal: soalList.length
    });
    el('btnMulaiUjian').disabled = false;
    el('btnMulaiUjian').textContent = 'MULAI UJIAN (LAYAR PENUH)';
    if (res && typeof res.pelanggaran === 'number') {
      pelanggaranCount = res.pelanggaran;
    }
    examActive = true;
    isSubmitting = false;
    el('viewConfirm').classList.add('hidden');
    el('viewExam').classList.remove('hidden');
    el('exNama').textContent = `${currentUser.nama} (${currentUser.kelas})`;
    el('exInfo').textContent = `NISN: ${currentUser.nisn} • TKA ${currentUser.mapel}`;
    updateViolBadge();
    startTimer(currentUser.durasi * 60);
    startHeartbeat();
    gantiSoal(0);
  } catch (err) {
    handleError(err, true);
  }
}

function ubahFont(delta) {
  fontSizePx = delta === 0 ? 15 : Math.max(12, Math.min(22, fontSizePx + delta));
  el('examQuestionBox').style.fontSize = fontSizePx + 'px';
  if (soalList[idx] && soalList[idx].tipe === 'JODOH') {
    setTimeout(drawJodohLines, 30);
  }
}

function toggleRagu() {
  const q = soalList[idx];
  if (!q) return;
  raguMap[q.id] = !raguMap[q.id];
  gantiSoal(idx);
}

async function kirimAktivitas(isViolation, keterangan) {
  if (!currentUser || isSubmitting) return;
  try {
    const res = await callApi('updateAktivitasSiswa', {
      nisn: currentUser.nisn,
      nama: currentUser.nama,
      kelas: currentUser.kelas,
      mapel: currentUser.mapel,
      soalTerjawab: hitungSoalTerjawab(),
      totalSoal: soalList.length,
      pelanggaran: pelanggaranCount,
      isViolation: Boolean(isViolation),
      keterangan: keterangan || 'Sedang mengerjakan'
    });
    if (!res || !examActive || isSubmitting) return;
    if (res.command === 'PAKSA_SELESAI') {
      alert('Proktor telah menghentikan sesi ujian Anda. Jawaban Anda sedang dikumpulkan sekarang.');
      kirimUjian('Dipaksa Selesai (Proktor)');
    } else if (res.command === 'RESET') {
      examActive = false;
      clearInterval(timerId);
      clearInterval(heartbeatId);
      alert('Status ujian Anda telah direset oleh Proktor. Halaman akan kembali ke login.');
      location.reload();
    }
  } catch (err) {
    console.warn('Heartbeat gagal:', err.message);
  }
}

function startHeartbeat() {
  clearInterval(heartbeatId);
  const interval = Number(CFG.HEARTBEAT_INTERVAL_MS) || 25000;
  heartbeatId = setInterval(() => {
    if (examActive && !isSubmitting) kirimAktivitas(false, 'Sedang mengerjakan');
  }, interval);
}

function catatPelanggaran(alasan) {
  if (!examActive || isSubmitting) return;
  const now = Date.now();
  if (now - lastViolTime < 1800) return;
  lastViolTime = now;

  pelanggaranCount++;
  updateViolBadge();

  if (pelanggaranCount >= currentUser.maxPelanggaran) {
    el('modalViol').classList.add('hidden');
    alert(`Pelanggaran mencapai batas maksimal (${pelanggaranCount}/${currentUser.maxPelanggaran}). Ujian otomatis dikumpulkan sekarang.`);
    kirimUjian('Otomatis (Pelanggaran)');
  } else {
    kirimAktivitas(true, alasan);
    el('modalViolText').textContent = `Anda terdeteksi ${alasan}. Pelanggaran ini langsung dikirim ke layar pengawasan Proktor.`;
    el('modalViolCount').textContent = `Pelanggaran ${pelanggaranCount} dari ${currentUser.maxPelanggaran}`;
    el('modalViol').classList.remove('hidden');
  }
}

function tutupModalPelanggaran() {
  el('modalViol').classList.add('hidden');
  masukFullscreen();
}

function updateViolBadge() {
  const b = el('exViolBadge');
  b.textContent = `Pelanggaran: ${pelanggaranCount}/${currentUser.maxPelanggaran}`;
  b.className = pelanggaranCount > 0
    ? 'bg-red-100 text-red-700 text-xs font-bold px-3 py-1.5 rounded-lg border border-red-300'
    : 'bg-emerald-50 text-emerald-800 text-xs font-bold px-3 py-1.5 rounded-lg border border-emerald-200';
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden && examActive) catatPelanggaran('meninggalkan halaman / pindah tab');
});
window.addEventListener('blur', () => {
  if (examActive) catatPelanggaran('keluar dari jendela browser ujian');
});
document.addEventListener('fullscreenchange', () => {
  if (!document.fullscreenElement && examActive) catatPelanggaran('keluar dari mode layar penuh');
});
document.addEventListener('contextmenu', e => { if (examActive) e.preventDefault(); });
['copy', 'cut', 'paste'].forEach(ev => document.addEventListener(ev, e => { if (examActive) e.preventDefault(); }));

function startTimer(sec) {
  clearInterval(timerId);
  timerId = setInterval(() => {
    const m = String(Math.floor(sec / 60)).padStart(2, '0');
    const s = String(sec % 60).padStart(2, '0');
    el('exTimer').textContent = `${m}:${s}`;
    if (sec-- <= 0) {
      clearInterval(timerId);
      kirimUjian('Waktu Habis');
    }
  }, 1000);
}

// === RENDER SOAL (PG / PGK / JODOH + GAMBAR SOAL) ===
function gantiSoal(i) {
  if (i < 0 || i >= soalList.length) return;
  idx = i;
  selectedJodohLeft = null;
  const q = soalList[i];
  const tipe = normalizeTipe(q.tipe);

  el('qNumber').textContent = `Soal ${i + 1} dari ${soalList.length}`;
  el('qMapel').textContent = q.mapel;
  el('qWacana').textContent = q.wacana || '';
  el('qWacana').classList.toggle('hidden', !q.wacana);

  // Tampilkan gambar soal jika tersedia
  const gUrl = String(q.gambarUrl || '').trim();
  if (gUrl) {
    el('qGambarWrap').classList.remove('hidden');
    bindImageWithFallback(el('qGambarImg'), gUrl, el('qGambarErr'));
  } else {
    el('qGambarWrap').classList.add('hidden');
    el('qGambarImg').removeAttribute('src');
  }

  el('qTanya').textContent = q.pertanyaan;
  el('btnRagu').textContent = raguMap[q.id] ? 'Hapus Tanda Ragu' : 'Tandai Ragu-ragu';

  const badge = el('qTipeBadge');
  const hint = el('qHint');
  if (tipe === 'PGK') {
    badge.textContent = 'PG Kompleks (Multi-Pilih)';
    badge.className = 'text-xs px-2.5 py-1 rounded-full font-bold bg-purple-100 text-purple-800';
    hint.textContent = 'Petunjuk: Centang lebih dari satu pilihan yang menurut Anda benar.';
    hint.classList.remove('hidden');
    renderOpsiPGK(q);
  } else if (tipe === 'JODOH') {
    badge.textContent = 'Menjodohkan / Menghubungkan';
    badge.className = 'text-xs px-2.5 py-1 rounded-full font-bold bg-amber-100 text-amber-900';
    hint.textContent = 'Petunjuk: Klik 1 pernyataan di KOLOM KIRI, lalu klik pasangannya di KOLOM KANAN untuk menyambungkan garis.';
    hint.classList.remove('hidden');
    renderOpsiJodoh(q);
  } else {
    badge.textContent = 'Pilihan Ganda';
    badge.className = 'text-xs px-2.5 py-1 rounded-full font-bold bg-blue-100 text-blue-800';
    hint.classList.add('hidden');
    renderOpsiPG(q);
  }

  renderNav();
}

function renderOpsiPG(q) {
  const chosen = jawaban[q.id] || '';
  el('qOpsi').innerHTML = ['A', 'B', 'C', 'D'].filter(k => q.opsi && q.opsi[k]).map(k => {
    const active = chosen === k;
    return `<button type="button" onclick="pilihPG('${esc(q.id)}','${k}')" class="w-full text-left p-3 rounded-lg border-2 transition flex items-start gap-2.5 ${active ? 'bg-emerald-50 border-emerald-600 font-bold text-emerald-900' : 'hover:bg-gray-50 border-gray-200'}">
      <span class="w-6 h-6 rounded-full flex items-center justify-center text-xs font-extrabold shrink-0 ${active ? 'bg-emerald-700 text-white' : 'bg-gray-100 text-gray-700'}">${k}</span>
      <span>${esc(q.opsi[k])}</span>
    </button>`;
  }).join('');
}

function pilihPG(id, k) {
  jawaban[id] = k;
  gantiSoal(idx);
}

function renderOpsiPGK(q) {
  const selectedArr = Array.isArray(jawaban[q.id]) ? jawaban[q.id] : [];
  el('qOpsi').innerHTML = ['A', 'B', 'C', 'D'].filter(k => q.opsi && q.opsi[k]).map(k => {
    const checked = selectedArr.includes(k);
    return `<button type="button" onclick="togglePGK('${esc(q.id)}','${k}')" class="w-full text-left p-3 rounded-lg border-2 transition flex items-start gap-3 ${checked ? 'bg-emerald-50 border-emerald-600 font-bold text-emerald-900' : 'hover:bg-gray-50 border-gray-200'}">
      <span class="w-5 h-5 mt-0.5 rounded flex items-center justify-center border-2 text-xs font-black shrink-0 ${checked ? 'bg-emerald-700 border-emerald-700 text-white' : 'bg-white border-gray-400 text-transparent'}">&#10003;</span>
      <span><b class="mr-1">${k}.</b> ${esc(q.opsi[k])}</span>
    </button>`;
  }).join('');
}

function togglePGK(id, k) {
  let arr = Array.isArray(jawaban[id]) ? [...jawaban[id]] : [];
  if (arr.includes(k)) arr = arr.filter(x => x !== k);
  else arr.push(k);
  arr.sort();
  if (arr.length === 0) delete jawaban[id];
  else jawaban[id] = arr;
  gantiSoal(idx);
}

// === RENDER & INTERAKSI SOAL MENJODOHKAN / MENGHUBUNGKAN ===
function renderOpsiJodoh(q) {
  const kiri = q.kiri || [];
  const kanan = q.kanan || [];
  const pairs = (jawaban[q.id] && typeof jawaban[q.id] === 'object') ? jawaban[q.id] : {};

  const rightToLeft = {};
  Object.keys(pairs).forEach(lk => { rightToLeft[pairs[lk]] = lk; });

  const leftColorMap = {};
  kiri.forEach((item, i) => { leftColorMap[item.key] = JODOH_COLORS[i % JODOH_COLORS.length]; });

  const leftHtml = kiri.map((item) => {
    const pairedRight = pairs[item.key];
    const color = leftColorMap[item.key];
    const isSel = selectedJodohLeft === item.key;
    const style = pairedRight ? `border-color:${color}; background:${color}12;` : '';
    return `<button type="button" id="jL_${esc(item.key)}" onclick="klikJodohKiri('${esc(q.id)}','${esc(item.key)}')" class="jodoh-card ${isSel ? 'is-selected' : ''}" style="${style}">
      <div class="flex items-start gap-2 text-xs md:text-sm">
        <span class="w-5 h-5 rounded-full text-white text-xs font-bold flex items-center justify-center shrink-0" style="background:${color}">${item.key}</span>
        <span class="font-medium text-gray-800">${esc(item.text)}</span>
      </div>
      <span class="jodoh-dot" id="jLDot_${esc(item.key)}" style="${pairedRight ? `background:${color};border-color:${color};` : ''}"></span>
    </button>`;
  }).join('');

  const rightHtml = kanan.map(item => {
    const pairedLeft = rightToLeft[item.key];
    const color = pairedLeft ? leftColorMap[pairedLeft] : '';
    const style = pairedLeft ? `border-color:${color}; background:${color}12;` : '';
    return `<button type="button" id="jR_${esc(item.key)}" onclick="klikJodohKanan('${esc(q.id)}','${esc(item.key)}')" class="jodoh-card" style="${style}">
      <span class="jodoh-dot" id="jRDot_${esc(item.key)}" style="${pairedLeft ? `background:${color};border-color:${color};` : ''}"></span>
      <div class="flex-1 text-xs md:text-sm font-medium text-gray-800">${esc(item.text)}</div>
      ${pairedLeft ? `<span class="text-[11px] font-extrabold text-white px-1.5 py-0.5 rounded shrink-0" style="background:${color}">${pairedLeft}</span>` : ''}
    </button>`;
  }).join('');

  const pairCount = Object.keys(pairs).length;
  el('qOpsi').innerHTML = `
    <div id="jodohWrap" class="jodoh-wrap py-1">
      <svg id="jodohSvg" class="jodoh-svg"></svg>
      <div class="jodoh-grid">
        <div class="space-y-2.5">
          <div class="text-xs font-extrabold uppercase text-emerald-800 tracking-wide">Pernyataan</div>
          ${leftHtml}
        </div>
        <div class="space-y-2.5">
          <div class="text-xs font-extrabold uppercase text-amber-800 tracking-wide">Pasangan</div>
          ${rightHtml}
        </div>
      </div>
    </div>
    <div class="flex flex-wrap justify-between items-center gap-2 pt-2 text-xs">
      <span class="text-gray-600 font-semibold">Terhubung: <b>${pairCount}</b> dari <b>${kiri.length}</b> pasangan${selectedJodohLeft ? ` &bull; <span class="text-emerald-700 font-bold">Pilih pasangan kanan untuk No. ${esc(selectedJodohLeft)}</span>` : ''}</span>
      ${pairCount > 0 ? `<button type="button" onclick="resetJodoh('${esc(q.id)}')" class="text-red-600 hover:underline font-bold">Reset Semua Garis</button>` : ''}
    </div>
  `;

  requestAnimationFrame(drawJodohLines);
}

function klikJodohKiri(qId, leftKey) {
  selectedJodohLeft = (selectedJodohLeft === leftKey) ? null : leftKey;
  renderOpsiJodoh(soalList[idx]);
}

function klikJodohKanan(qId, rightKey) {
  const q = soalList[idx];
  if (!jawaban[qId] || typeof jawaban[qId] !== 'object') jawaban[qId] = {};
  const pairs = jawaban[qId];

  if (!selectedJodohLeft) {
    let removed = false;
    Object.keys(pairs).forEach(lk => {
      if (pairs[lk] === rightKey) {
        delete pairs[lk];
        removed = true;
      }
    });
    if (removed) {
      if (Object.keys(pairs).length === 0) delete jawaban[qId];
      renderOpsiJodoh(q);
      renderNav();
    }
    return;
  }

  Object.keys(pairs).forEach(lk => {
    if (pairs[lk] === rightKey) delete pairs[lk];
  });

  pairs[selectedJodohLeft] = rightKey;
  selectedJodohLeft = null;
  renderOpsiJodoh(q);
  renderNav();
}

function resetJodoh(qId) {
  delete jawaban[qId];
  selectedJodohLeft = null;
  renderOpsiJodoh(soalList[idx]);
  renderNav();
}

function drawJodohLines() {
  const wrap = el('jodohWrap');
  const svg = el('jodohSvg');
  const q = soalList[idx];
  if (!wrap || !svg || !q || q.tipe !== 'JODOH') return;

  const pairs = (jawaban[q.id] && typeof jawaban[q.id] === 'object') ? jawaban[q.id] : {};
  const wrapRect = wrap.getBoundingClientRect();
  svg.setAttribute('width', wrapRect.width);
  svg.setAttribute('height', wrapRect.height);

  const kiri = q.kiri || [];
  const leftColorMap = {};
  kiri.forEach((item, i) => { leftColorMap[item.key] = JODOH_COLORS[i % JODOH_COLORS.length]; });

  let paths = '';
  Object.keys(pairs).forEach(lk => {
    const rk = pairs[lk];
    const dotL = el('jLDot_' + lk);
    const dotR = el('jRDot_' + rk);
    if (!dotL || !dotR) return;
    const rL = dotL.getBoundingClientRect();
    const rR = dotR.getBoundingClientRect();
    const x1 = rL.left + rL.width / 2 - wrapRect.left;
    const y1 = rL.top + rL.height / 2 - wrapRect.top;
    const x2 = rR.left + rR.width / 2 - wrapRect.left;
    const y2 = rR.top + rR.height / 2 - wrapRect.top;
    const dx = Math.max(28, Math.abs(x2 - x1) * 0.45);
    const color = leftColorMap[lk] || '#0b7a43';
    paths += `<path d="M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}" fill="none" stroke="${color}" stroke-width="3" stroke-linecap="round" opacity="0.88" />`;
  });

  svg.innerHTML = paths;
}

function renderNav() {
  el('qNav').innerHTML = soalList.map((q, i) => {
    let cls = 'bg-gray-100 text-gray-700';
    if (i === idx) cls = 'bg-blue-600 text-white ring-2 ring-blue-300';
    else if (raguMap[q.id]) cls = 'bg-amber-400 text-black';
    else if (isSoalTerjawab(q)) cls = 'bg-emerald-700 text-white';
    return `<button type="button" onclick="gantiSoal(${i})" class="h-9 rounded font-bold text-xs ${cls}">${i + 1}</button>`;
  }).join('');
}

function konfirmasiSelesai() {
  const terjawab = hitungSoalTerjawab();
  if (!confirm(`Anda sudah menjawab ${terjawab} dari ${soalList.length} soal. Yakin ingin mengumpulkan sekarang?`)) return;
  kirimUjian('Normal');
}

async function kirimUjian(statusSubmit) {
  if (isSubmitting) return;
  isSubmitting = true;
  examActive = false;
  clearInterval(timerId);
  clearInterval(heartbeatId);
  el('btnKumpul').disabled = true;
  el('btnKumpul').textContent = 'Menyimpan...';
  try { if (document.fullscreenElement) document.exitFullscreen(); } catch (e) {}

  try {
    const res = await callApi('submitUjian', {
      nisn: currentUser.nisn,
      nama: currentUser.nama,
      kelas: currentUser.kelas,
      mapel: currentUser.mapel,
      jawaban: jawaban,
      pelanggaran: pelanggaranCount,
      statusSubmit: statusSubmit
    });
    el('viewExam').classList.add('hidden');
    el('modalViol').classList.add('hidden');
    el('viewResult').classList.remove('hidden');
    el('resStudent').textContent = `${currentUser.nama} (${currentUser.kelas}) • TKA ${currentUser.mapel}`;
    el('resSkor').textContent = res.skor;
    el('resDetail').textContent = `Poin Benar: ${res.benar} dari ${res.total} soal`;
    el('resViol').textContent = `Status: ${res.statusSubmit} • Pelanggaran tercatat: ${res.pelanggaran}`;
    el('resViol').className = res.pelanggaran > 0
      ? 'text-xs font-bold text-red-600 pt-1'
      : 'text-xs font-semibold text-emerald-700 pt-1';
  } catch (err) {
    handleError(err);
  }
}

// === KOMPRESI & PRATINJAU GAMBAR SOAL DI FORM PROKTOR ===
function compressImageFile(file, maxDim = 1000, quality = 0.82) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Gagal membaca file gambar.'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('File bukan gambar yang valid.'));
      img.onload = () => {
        let w = img.width;
        let h = img.height;
        if (w > maxDim || h > maxDim) {
          if (w >= h) { h = Math.round(h * maxDim / w); w = maxDim; }
          else { w = Math.round(w * maxDim / h); h = maxDim; }
        }
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, w, h);
        ctx.drawImage(img, 0, 0, w, h);
        const dataUrl = canvas.toDataURL('image/jpeg', quality);
        const base64 = dataUrl.split(',')[1];
        const safeName = (file.name || 'soal.jpg').replace(/\.[^.]+$/, '') + '.jpg';
        resolve({ dataUrl, base64, mimeType: 'image/jpeg', fileName: safeName, width: w, height: h });
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

async function handlePilihGambarSoal(ev) {
  const file = ev.target.files && ev.target.files[0];
  if (!file) {
    hapusGambarSoalForm();
    return;
  }
  try {
    const comp = await compressImageFile(file);
    pendingSoalImage = { base64: comp.base64, mimeType: comp.mimeType, fileName: comp.fileName };
    el('tqGambarUrl').value = '';
    el('tqGambarPreview').src = comp.dataUrl;
    const kb = Math.round((comp.base64.length * 3 / 4) / 1024);
    el('tqGambarInfo').textContent = `Siap diunggah ke Google Drive (${comp.width}x${comp.height}px, ~${kb} KB)`;
    el('tqGambarPreviewWrap').classList.remove('hidden');
    el('btnHapusPreviewImg').classList.remove('hidden');
  } catch (err) {
    alert(err.message);
    hapusGambarSoalForm();
  }
}

function handleUrlGambarSoal() {
  const raw = (el('tqGambarUrl').value || '').trim();
  if (!raw) {
    if (!pendingSoalImage) {
      el('tqGambarPreviewWrap').classList.add('hidden');
      el('btnHapusPreviewImg').classList.add('hidden');
    }
    return;
  }
  pendingSoalImage = null;
  el('tqGambarFile').value = '';
  const norm = normalizeImageUrl(raw);
  el('tqGambarPreview').src = norm;
  el('tqGambarInfo').textContent = 'Pratinjau dari Link URL / Google Drive';
  el('tqGambarPreviewWrap').classList.remove('hidden');
  el('btnHapusPreviewImg').classList.remove('hidden');
}

function hapusGambarSoalForm() {
  pendingSoalImage = null;
  el('tqGambarFile').value = '';
  el('tqGambarUrl').value = '';
  el('tqGambarPreview').removeAttribute('src');
  el('tqGambarPreviewWrap').classList.add('hidden');
  el('btnHapusPreviewImg').classList.add('hidden');
}

// === PANEL PROKTOR ===
async function handleLoginProktor(e) {
  e.preventDefault();
  el('btnLoginProktor').disabled = true;
  el('loginMsg').textContent = 'Memeriksa akun Proktor...';
  const username = el('pUser').value;
  const password = el('pPass').value;
  try {
    const res = await callApi('loginProktor', { username, password });
    el('btnLoginProktor').disabled = false;
    if (!res.ok) {
      el('loginMsg').textContent = res.message || 'Login Proktor gagal.';
      return;
    }
    proktorAuth = { username, password };
    el('viewLogin').classList.add('hidden');
    el('viewProktor').classList.remove('hidden');
    renderProktor(res.data, true);
    toggleAutoRefresh();
  } catch (err) {
    handleError(err);
  }
}

function keluarProktor() {
  clearInterval(proktorPollId);
  proktorAuth = null;
  location.reload();
}

function toggleAutoRefresh() {
  clearInterval(proktorPollId);
  if (el('chkAutoRefresh') && el('chkAutoRefresh').checked) {
    const interval = Number(CFG.PROKTOR_REFRESH_MS) || 15000;
    proktorPollId = setInterval(() => {
      if (!isProktorFetching) refreshProktor(true);
    }, interval);
  }
}

async function refreshProktor(isAuto) {
  isProktorFetching = true;
  try {
    const res = await callApi('getDashboardProktor', {}, true);
    isProktorFetching = false;
    if (res && res.ok && res.data) {
      renderProktor(res.data, !isAuto);
    }
  } catch (err) {
    isProktorFetching = false;
    if (!isAuto) handleError(err, true);
  }
}

function renderProktor(d, updateInputs) {
  proktorDataCache = d;
  el('pSummary').textContent = `Token Lit: ${d.settings.TOKEN_LITERASI || '-'} | Token Num: ${d.settings.TOKEN_NUMERASI || '-'} | Soal: ${d.soalCount.total} (Lit: ${d.soalCount.literasi}, Num: ${d.soalCount.numerasi}) | Peserta: ${d.siswa.length}`;
  el('statTime').textContent = d.serverTime || '--:--:--';
  setLogoEverywhere(d.settings.LOGO_URL || '');

  const mon = d.monitoring || [];
  el('statOnline').textContent = mon.filter(m => m.status === 'Mengerjakan').length;
  el('statViol').textContent = mon.filter(m => m.pelanggaran > 0 && m.status !== 'Direset').length;
  el('statDone').textContent = mon.filter(m => m.status === 'Selesai').length;

  if (updateInputs) {
    el('setTokLit').value = d.settings.TOKEN_LITERASI || '';
    el('setTokNum').value = d.settings.TOKEN_NUMERASI || '';
    el('setDurLit').value = d.settings.DURASI_LITERASI || 60;
    el('setDurNum').value = d.settings.DURASI_NUMERASI || 60;
    el('setMaxViol').value = d.settings.MAX_PELANGGARAN || 3;
    el('setLogoUrl').value = d.settings.LOGO_URL || '';
    el('setProkUser').value = d.settings.PROKTOR_USER || 'proktor';
    el('setProkPass').value = d.settings.PROKTOR_PASS || '123';
  }

  const prevKelas = el('filterKelasKartu').value || 'ALL';
  const kelasSet = [...new Set(d.siswa.map(s => s[2]).filter(Boolean))].sort();
  el('filterKelasKartu').innerHTML = '<option value="ALL">Semua Kelas (' + d.siswa.length + ' siswa)</option>' +
    kelasSet.map(k => `<option value="${esc(k)}">Kelas ${esc(k)}</option>`).join('');
  if (kelasSet.includes(prevKelas)) el('filterKelasKartu').value = prevKelas;

  el('tblMonitoring').innerHTML = mon.map(m => {
    const isLive = m.status === 'Mengerjakan';
    const isStale = isLive && m.idleSec > 90;
    const badgeStatus = isLive
      ? (isStale
          ? `<span class="px-2 py-0.5 rounded-full text-xs font-bold bg-amber-100 text-amber-800">Tidak Aktif (${Math.floor(m.idleSec / 60)}m)</span>`
          : `<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-bold bg-emerald-100 text-emerald-800"><span class="w-2 h-2 rounded-full bg-emerald-600 live-dot"></span> Mengerjakan</span>`)
      : (m.status === 'Selesai'
          ? `<span class="px-2 py-0.5 rounded-full text-xs font-bold bg-blue-100 text-blue-800">Selesai</span>`
          : `<span class="px-2 py-0.5 rounded-full text-xs font-bold bg-gray-100 text-gray-600">${esc(m.status)}</span>`);

    const rowBg = (m.pelanggaran > 0 && isLive) ? 'bg-red-50/70' : 'hover:bg-gray-50';
    const isPendingForce = m.perintah === 'PAKSA_SELESAI';

    return `
      <tr class="${rowBg}">
        <td class="p-2 border">
          <div class="font-bold text-gray-800">${esc(m.nama)}</div>
          <div class="text-xs text-gray-500 font-mono">${esc(m.nisn)} &bull; ${esc(m.kelas)}</div>
        </td>
        <td class="p-2 border font-semibold">${esc(m.mapel)}</td>
        <td class="p-2 border">${badgeStatus}</td>
        <td class="p-2 border font-mono text-xs">
          <div>Mulai: ${esc(m.waktuMulai)}</div>
          <div class="text-gray-500">Aktif: ${esc(m.aktivitasTerakhir)}</div>
        </td>
        <td class="p-2 border font-bold text-gray-700">${m.soalTerjawab}/${m.totalSoal}</td>
        <td class="p-2 border font-extrabold ${m.pelanggaran > 0 ? 'text-red-600' : 'text-emerald-700'}">${m.pelanggaran}x</td>
        <td class="p-2 border text-xs ${String(m.keterangan).indexOf('PELANGGARAN') === 0 ? 'text-red-700 font-bold' : 'text-gray-600'}">${esc(m.keterangan)}</td>
        <td class="p-2 border space-y-1">
          ${isLive ? `<button type="button" ${isPendingForce ? 'disabled' : ''} onclick="paksaSelesai('${esc(m.nisn)}','${esc(m.mapel)}')" class="w-full bg-red-600 hover:bg-red-700 disabled:opacity-50 text-white px-2 py-1 rounded text-xs font-bold">${isPendingForce ? 'Menunggu...' : 'Paksa Selesai'}</button>` : ''}
          <button type="button" onclick="resetSiswa('${esc(m.nisn)}','${esc(m.mapel)}')" class="w-full bg-amber-100 hover:bg-amber-200 text-amber-900 px-2 py-1 rounded text-xs font-bold">Reset</button>
        </td>
      </tr>
    `;
  }).join('') || '<tr><td colspan="8" class="p-4 text-center text-gray-400">Belum ada siswa yang login atau memulai ujian.</td></tr>';

  el('tblHasil').innerHTML = d.hasil.map(r => `
    <tr class="hover:bg-gray-50">
      <td class="p-2 border">${esc(r[0])}</td>
      <td class="p-2 border font-mono">${esc(r[1])}</td>
      <td class="p-2 border font-semibold">${esc(r[2])}</td>
      <td class="p-2 border">${esc(r[3])}</td>
      <td class="p-2 border">${esc(r[4])}</td>
      <td class="p-2 border">${r[5]}/${r[6]}</td>
      <td class="p-2 border font-extrabold text-emerald-700">${r[7]}</td>
      <td class="p-2 border font-bold ${r[8] > 0 ? 'text-red-600' : 'text-emerald-700'}">${r[8]}x</td>
      <td class="p-2 border"><span class="px-2 py-0.5 rounded text-xs font-semibold ${String(r[9]).includes('Pelanggaran') || String(r[9]).includes('Dipaksa') ? 'bg-red-100 text-red-700' : 'bg-emerald-100 text-emerald-800'}">${esc(r[9])}</span></td>
    </tr>
  `).join('') || '<tr><td colspan="9" class="p-4 text-center text-gray-400">Belum ada hasil ujian tersimpan.</td></tr>';

  el('tblSiswa').innerHTML = d.siswa.map(s => `
    <tr class="hover:bg-gray-50">
      <td class="p-2 border font-mono">${esc(s[0])}</td>
      <td class="p-2 border font-semibold">${esc(s[1])}</td>
      <td class="p-2 border">${esc(s[2])}</td>
      <td class="p-2 border font-mono">${esc(s[3])}</td>
      <td class="p-2 border font-semibold ${s[4] === 'Mengerjakan' ? 'text-emerald-700' : ''}">${esc(s[4])}</td>
      <td class="p-2 border font-semibold ${s[5] === 'Mengerjakan' ? 'text-emerald-700' : ''}">${esc(s[5])}</td>
      <td class="p-2 border">
        <div class="flex flex-wrap gap-1">
          <button type="button" onclick="bukaModalKartu('${esc(s[0])}')" class="bg-emerald-700 hover:bg-emerald-800 text-white px-2 py-1 rounded text-xs font-bold">Kartu</button>
          <button type="button" onclick="resetSiswa('${esc(s[0])}','Literasi')" class="bg-amber-100 hover:bg-amber-200 text-amber-900 px-2 py-1 rounded text-xs font-bold">Reset Lit</button>
          <button type="button" onclick="resetSiswa('${esc(s[0])}','Numerasi')" class="bg-amber-100 hover:bg-amber-200 text-amber-900 px-2 py-1 rounded text-xs font-bold">Reset Num</button>
          <button type="button" onclick="hapusSiswaKlik('${esc(s[0])}')" class="bg-red-100 hover:bg-red-200 text-red-700 px-2 py-1 rounded text-xs font-bold">Hapus</button>
        </div>
      </td>
    </tr>
  `).join('') || '<tr><td colspan="7" class="p-4 text-center text-gray-400">Belum ada data siswa.</td></tr>';

  renderTabelSoal();
}

function onTipeSoalChange() {
  const tipe = el('tqTipe').value;
  el('boxOpsiPG').classList.toggle('hidden', tipe === 'JODOH');
  el('boxKunciPG').classList.toggle('hidden', tipe !== 'PG');
  el('boxKunciPGK').classList.toggle('hidden', tipe !== 'PGK');
  el('boxOpsiJodoh').classList.toggle('hidden', tipe !== 'JODOH');
}

function renderTabelSoal() {
  if (!proktorDataCache) return;
  const fMapel = el('filterMapelSoal').value;
  const fTipe = el('filterTipeSoal').value;
  const list = (proktorDataCache.soal || []).filter(q => {
    const t = normalizeTipe(q.tipe);
    const okMapel = fMapel === 'ALL' || q.mapel.toLowerCase() === fMapel.toLowerCase();
    const okTipe = fTipe === 'ALL' || t === fTipe;
    return okMapel && okTipe;
  });

  el('tblSoal').innerHTML = list.map(q => {
    const t = normalizeTipe(q.tipe);
    const badgeCls = t === 'PGK'
      ? 'bg-purple-100 text-purple-800'
      : (t === 'JODOH' ? 'bg-amber-100 text-amber-900' : 'bg-blue-100 text-blue-800');
    const imgSrc = q.gambarUrl ? normalizeImageUrl(q.gambarUrl) : '';
    const imgCell = imgSrc
      ? `<img src="${esc(imgSrc)}" alt="Gambar" onclick="bukaZoomGambar('${esc(imgSrc)}')" class="w-12 h-12 object-cover rounded border cursor-zoom-in mx-auto">`
      : '<span class="text-gray-300">-</span>';
    return `
      <tr class="hover:bg-gray-50 align-top">
        <td class="p-2 border font-mono font-bold whitespace-nowrap">${esc(q.id)}</td>
        <td class="p-2 border font-semibold">${esc(q.mapel)}</td>
        <td class="p-2 border"><span class="px-2 py-0.5 rounded-full text-[11px] font-bold ${badgeCls}">${t}</span></td>
        <td class="p-2 border text-center">${imgCell}</td>
        <td class="p-2 border">
          ${q.wacana ? `<div class="text-gray-500 italic mb-1 line-clamp-2">${esc(q.wacana)}</div>` : ''}
          <div class="font-semibold text-gray-800">${esc(q.pertanyaan)}</div>
        </td>
        <td class="p-2 border font-mono font-extrabold text-emerald-700 text-center whitespace-nowrap">${esc(q.kunci)}</td>
        <td class="p-2 border text-center">
          <button type="button" onclick="hapusSoalKlik('${esc(q.id)}')" class="bg-red-100 hover:bg-red-200 text-red-700 px-2 py-1 rounded font-bold">Hapus</button>
        </td>
      </tr>
    `;
  }).join('') || '<tr><td colspan="7" class="p-4 text-center text-gray-400">Belum ada soal.</td></tr>';
}

// === CETAK KARTU PESERTA UJIAN ===
function buildKartuHTML(siswaRow, settings) {
  const namaSekolah = (settings.NAMA_SEKOLAH || CFG.NAMA_SEKOLAH || 'SMP Islam Nurussalam Al-Khoir').toUpperCase();
  const subtitle = (settings.SUBTITLE || CFG.SUBTITLE || 'Sukoharjo').toUpperCase();
  const tokLit = settings.TOKEN_LITERASI || 'LIT2026';
  const tokNum = settings.TOKEN_NUMERASI || 'NUM2026';
  return `
    <div class="kartu-peserta">
      <div class="kartu-header">
        <div style="width:44px;height:44px;background:#fff;border-radius:50%;padding:3px;display:flex;align-items:center;justify-content:center;flex-shrink:0;">
          <img src="${esc(activeLogoSrc)}" alt="Logo" style="width:100%;height:100%;object-fit:contain;">
        </div>
        <div style="line-height:1.2;">
          <div style="font-size:10px;font-weight:800;letter-spacing:0.4px;color:#fde047;">KARTU PESERTA UJIAN CBT TKA</div>
          <div style="font-size:11.5px;font-weight:800;">${esc(namaSekolah)}</div>
          <div style="font-size:9px;opacity:0.9;">${esc(subtitle)} &bull; LITERASI &amp; NUMERASI</div>
        </div>
      </div>
      <div style="padding:10px 12px;font-size:11px;color:#1f2937;">
        <table style="width:100%;border-collapse:collapse;margin-bottom:8px;">
          <tr>
            <td style="width:34%;padding:2px 0;color:#4b5563;font-weight:600;">Nama Peserta</td>
            <td style="width:4%;">:</td>
            <td style="font-weight:800;color:#064e3b;">${esc(siswaRow[1])}</td>
          </tr>
          <tr>
            <td style="padding:2px 0;color:#4b5563;font-weight:600;">Kelas</td>
            <td>:</td>
            <td style="font-weight:700;">${esc(siswaRow[2])}</td>
          </tr>
          <tr>
            <td style="padding:2px 0;color:#4b5563;font-weight:600;">NISN (Username)</td>
            <td>:</td>
            <td style="font-family:monospace;font-size:12px;font-weight:800;">${esc(siswaRow[0])}</td>
          </tr>
          <tr>
            <td style="padding:2px 0;color:#4b5563;font-weight:600;">Password</td>
            <td>:</td>
            <td style="font-family:monospace;font-size:12px;font-weight:800;">${esc(siswaRow[3])}</td>
          </tr>
        </table>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;margin-bottom:8px;">
          <div style="background:#ecfdf5;border:1px solid #a7f3d0;border-radius:6px;padding:5px 7px;text-align:center;">
            <div style="font-size:8.5px;font-weight:700;color:#047857;text-transform:uppercase;">Token Literasi</div>
            <div style="font-family:monospace;font-size:12.5px;font-weight:900;color:#064e3b;letter-spacing:0.6px;">${esc(tokLit)}</div>
          </div>
          <div style="background:#fffbeb;border:1px solid #fde68a;border-radius:6px;padding:5px 7px;text-align:center;">
            <div style="font-size:8.5px;font-weight:700;color:#b45309;text-transform:uppercase;">Token Numerasi</div>
            <div style="font-family:monospace;font-size:12.5px;font-weight:900;color:#78350f;letter-spacing:0.6px;">${esc(tokNum)}</div>
          </div>
        </div>
        <div style="display:flex;justify-content:space-between;align-items:flex-end;border-top:1px solid #e5e7eb;padding-top:6px;font-size:9px;color:#6b7280;">
          <div>Harap dibawa saat ujian.<br>Jaga kerahasiaan akun.</div>
          <div style="text-align:center;">
            <div>Proktor / Panitia</div>
            <div style="margin-top:16px;border-top:1px solid #9ca3af;padding-top:1px;min-width:78px;">( ........................ )</div>
          </div>
        </div>
      </div>
    </div>
  `;
}

function bukaModalKartu(modeOrNisn) {
  if (!proktorDataCache || !proktorDataCache.siswa.length) {
    return alert('Belum ada data siswa untuk dicetak kartunya.');
  }
  let targetList = [];
  if (modeOrNisn === 'FILTER') {
    const kelas = el('filterKelasKartu').value;
    targetList = kelas === 'ALL'
      ? proktorDataCache.siswa
      : proktorDataCache.siswa.filter(s => s[2] === kelas);
  } else {
    targetList = proktorDataCache.siswa.filter(s => s[0] === modeOrNisn);
  }

  if (!targetList.length) return alert('Tidak ada siswa yang sesuai filter.');

  const htmlCards = targetList.map(s => buildKartuHTML(s, proktorDataCache.settings)).join('');
  el('kartuCountInfo').textContent = `Total ${targetList.length} kartu peserta siap cetak (Format kertas A4, 2 kolom per baris).`;
  el('kartuPreviewContainer').innerHTML = htmlCards;
  el('printCardsGrid').innerHTML = htmlCards;
  el('modalKartu').classList.remove('hidden');
}

function tutupModalKartu() {
  el('modalKartu').classList.add('hidden');
}

function cetakKartuSekarang() {
  window.print();
}

// === AKSI CRUD PROKTOR ===
async function paksaSelesai(nisn, mapel) {
  if (!confirm(`Paksa selesaikan ujian ${mapel} untuk NISN ${nisn}? Sistem akan menghentikan ujian di perangkat siswa dan menyimpan nilainya.`)) return;
  try {
    const r = await callApi('paksaSelesaiSiswa', { nisn, mapel }, true);
    if (r.ok) renderProktor(r.data, false);
    else alert(r.message);
  } catch (err) {
    handleError(err, true);
  }
}

async function simpanPengaturan() {
  const newUser = el('setProkUser').value;
  const newPass = el('setProkPass').value;
  try {
    const r = await callApi('updatePengaturan', {
      TOKEN_LITERASI: el('setTokLit').value,
      TOKEN_NUMERASI: el('setTokNum').value,
      DURASI_LITERASI: el('setDurLit').value,
      DURASI_NUMERASI: el('setDurNum').value,
      MAX_PELANGGARAN: el('setMaxViol').value,
      LOGO_URL: el('setLogoUrl').value,
      PROKTOR_USER: newUser,
      PROKTOR_PASS: newPass
    }, true);
    if (r.ok) {
      proktorAuth = { username: newUser, password: newPass };
      renderProktor(r.data, true);
      alert('Pengaturan berhasil diperbarui!');
    } else {
      alert(r.message);
    }
  } catch (err) {
    handleError(err, true);
  }
}

async function simpanSiswa() {
  try {
    const r = await callApi('tambahSiswa', {
      nisn: el('tsNisn').value,
      nama: el('tsNama').value,
      kelas: el('tsKelas').value,
      password: el('tsPass').value
    }, true);
    if (!r.ok) return alert(r.message);
    renderProktor(r.data, false);
    el('tsNisn').value = el('tsNama').value = el('tsKelas').value = el('tsPass').value = '';
    alert('Siswa berhasil ditambahkan!');
  } catch (err) {
    handleError(err, true);
  }
}

function handleFileSiswa(ev) {
  const f = ev.target.files && ev.target.files[0];
  if (!f) return;
  const reader = new FileReader();
  reader.onload = () => { el('pasteSiswaBox').value = reader.result; };
  reader.readAsText(f);
}

async function importSiswaDariTeks() {
  const raw = (el('pasteSiswaBox').value || '').trim();
  if (!raw) return alert('Silakan pilih file CSV atau tempel daftar siswa terlebih dahulu.');
  const parsed = parseCSVRows(raw);
  const rows = [];
  for (let i = 0; i < parsed.length; i++) {
    const cols = parsed[i];
    if (!cols || cols.length < 2) continue;
    if (i === 0 && String(cols[0]).toLowerCase().includes('nisn')) continue;
    rows.push({
      nisn: cols[0] || '',
      nama: cols[1] || '',
      kelas: cols[2] || '',
      password: cols[3] || '12345'
    });
  }
  if (!rows.length) return alert('Format data tidak terbaca. Gunakan urutan: NISN, Nama, Kelas, Password.');
  try {
    const r = await callApi('importSiswaMassal', { rows }, true);
    if (!r.ok) return alert(r.message);
    renderProktor(r.data, false);
    el('pasteSiswaBox').value = '';
    el('fileSiswaCsv').value = '';
    alert(`Import selesai! Berhasil ditambahkan: ${r.inserted} siswa (dilewati/duplikat: ${r.skipped}).`);
  } catch (err) {
    handleError(err, true);
  }
}

async function hapusSiswaKlik(nisn) {
  if (!confirm(`Hapus siswa dengan NISN ${nisn} dari daftar peserta?`)) return;
  try {
    const r = await callApi('hapusSiswa', { nisn }, true);
    if (r.ok) renderProktor(r.data, false);
    else alert(r.message);
  } catch (err) {
    handleError(err, true);
  }
}

async function resetSiswa(nisn, mapel) {
  if (!confirm(`Reset status ${mapel} untuk NISN ${nisn} agar bisa mengerjakan ulang?`)) return;
  try {
    const r = await callApi('resetStatusSiswa', { nisn, mapel }, true);
    if (r.ok) renderProktor(r.data, false);
    else alert(r.message);
  } catch (err) {
    handleError(err, true);
  }
}

async function simpanSoal() {
  const tipe = el('tqTipe').value;
  let opsiA = '', opsiB = '', opsiC = '', opsiD = '', kunci = '';

  if (tipe === 'JODOH') {
    const letters = ['A', 'B', 'C', 'D'];
    const pairs = [];
    for (let n = 1; n <= 4; n++) {
      const k = (el('jKiri' + n).value || '').trim();
      const kn = (el('jKanan' + n).value || '').trim();
      if (k && kn) pairs.push({ kiri: k, kanan: kn });
    }
    if (pairs.length < 2) return alert('Minimal isi 2 pasangan Kiri dan Kanan untuk soal Menjodohkan.');
    opsiA = pairs[0] ? `${pairs[0].kiri} || ${pairs[0].kanan}` : '';
    opsiB = pairs[1] ? `${pairs[1].kiri} || ${pairs[1].kanan}` : '';
    opsiC = pairs[2] ? `${pairs[2].kiri} || ${pairs[2].kanan}` : '';
    opsiD = pairs[3] ? `${pairs[3].kiri} || ${pairs[3].kanan}` : '';
    kunci = pairs.map((_, i) => `${i + 1}-${letters[i]}`).join(',');
  } else {
    opsiA = el('tqA').value;
    opsiB = el('tqB').value;
    opsiC = el('tqC').value;
    opsiD = el('tqD').value;
    if (tipe === 'PGK') {
      const checked = ['A', 'B', 'C', 'D'].filter(k => el('kPgk' + k).checked);
      if (checked.length < 1) return alert('Centang minimal 1 kunci jawaban benar untuk soal PGK.');
      kunci = checked.join(',');
    } else {
      kunci = el('tqKunciPG').value;
    }
  }

  const btn = el('btnSimpanSoal');
  btn.disabled = true;
  btn.textContent = pendingSoalImage ? 'Mengunggah gambar & menyimpan soal...' : 'Menyimpan soal...';

  try {
    let gambarUrl = (el('tqGambarUrl').value || '').trim();
    if (pendingSoalImage) {
      const up = await callApi('uploadGambarSoal', {
        base64: pendingSoalImage.base64,
        mimeType: pendingSoalImage.mimeType,
        fileName: (el('tqId').value || 'soal') + '_' + pendingSoalImage.fileName
      }, true);
      if (!up.ok) {
        btn.disabled = false;
        btn.textContent = 'Simpan Soal';
        return alert(up.message || 'Gagal mengunggah gambar ke Google Drive.');
      }
      gambarUrl = up.url;
    }

    const r = await callApi('tambahSoal', {
      id: el('tqId').value,
      mapel: el('tqMapel').value,
      wacana: el('tqWacana').value,
      pertanyaan: el('tqTanya').value,
      opsiA, opsiB, opsiC, opsiD, kunci,
      pembahasan: el('tqBahasan').value,
      tipe,
      gambarUrl
    }, true);

    btn.disabled = false;
    btn.textContent = 'Simpan Soal';
    if (!r.ok) return alert(r.message);

    renderProktor(r.data, false);
    el('tqId').value = el('tqWacana').value = el('tqTanya').value = el('tqBahasan').value = '';
    el('tqA').value = el('tqB').value = el('tqC').value = el('tqD').value = '';
    ['A', 'B', 'C', 'D'].forEach(k => { el('kPgk' + k).checked = false; });
    for (let n = 1; n <= 4; n++) { el('jKiri' + n).value = ''; el('jKanan' + n).value = ''; }
    hapusGambarSoalForm();
    alert('Soal berhasil disimpan ke Google Sheet!');
  } catch (err) {
    handleError(err, true);
  }
}

function uploadFileSoal() {
  const f = el('fileSoalUpload').files && el('fileSoalUpload').files[0];
  if (!f) return alert('Pilih file soal (.csv atau .json) terlebih dahulu.');
  const reader = new FileReader();
  reader.onload = async () => {
    const text = String(reader.result || '').trim();
    let items = [];
    try {
      if (f.name.toLowerCase().endsWith('.json')) {
        const arr = JSON.parse(text);
        items = (Array.isArray(arr) ? arr : []).map(it => ({
          id: it.id || it.ID || '',
          mapel: it.mapel || it.Mapel || 'Literasi',
          wacana: it.wacana || it.Wacana_Stimulus || '',
          pertanyaan: it.pertanyaan || it.Pertanyaan || '',
          opsiA: it.opsiA || it.Opsi_A || (it.opsi && it.opsi.A) || '',
          opsiB: it.opsiB || it.Opsi_B || (it.opsi && it.opsi.B) || '',
          opsiC: it.opsiC || it.Opsi_C || (it.opsi && it.opsi.C) || '',
          opsiD: it.opsiD || it.Opsi_D || (it.opsi && it.opsi.D) || '',
          kunci: it.kunci || it.Kunci || 'A',
          pembahasan: it.pembahasan || it.Pembahasan || '',
          tipe: it.tipe || it.Tipe_Soal || 'PG',
          gambarUrl: it.gambarUrl || it.Gambar_URL || ''
        }));
      } else {
        const rows = parseCSVRows(text);
        for (let i = 0; i < rows.length; i++) {
          const c = rows[i];
          if (!c || c.length < 4) continue;
          if (i === 0 && String(c[0]).toLowerCase() === 'id') continue;
          items.push({
            id: c[0] || '', mapel: c[1] || 'Literasi', wacana: c[2] || '', pertanyaan: c[3] || '',
            opsiA: c[4] || '', opsiB: c[5] || '', opsiC: c[6] || '', opsiD: c[7] || '',
            kunci: c[8] || 'A', pembahasan: c[9] || '', tipe: c[10] || 'PG', gambarUrl: c[11] || ''
          });
        }
      }
    } catch (err) {
      return alert('Gagal membaca file: ' + err.message);
    }

    if (!items.length) return alert('Tidak ditemukan soal valid dalam file.');
    el('uploadSoalMsg').textContent = `Mengunggah ${items.length} soal ke Google Sheet...`;
    try {
      const r = await callApi('importSoalMassal', { items }, true);
      if (!r.ok) {
        el('uploadSoalMsg').textContent = r.message;
        return alert(r.message);
      }
      renderProktor(r.data, false);
      el('fileSoalUpload').value = '';
      el('uploadSoalMsg').textContent = `Berhasil mengimpor ${r.inserted} soal (dilewati/ID duplikat: ${r.skipped}).`;
    } catch (err) {
      el('uploadSoalMsg').textContent = err.message;
      handleError(err, true);
    }
  };
  reader.readAsText(f);
}

async function hapusSoalKlik(id) {
  if (!confirm(`Hapus soal ID ${id} dari Google Sheet?`)) return;
  try {
    const r = await callApi('hapusSoal', { id }, true);
    if (r.ok) renderProktor(r.data, false);
    else alert(r.message);
  } catch (err) {
    handleError(err, true);
  }
}

// === UTILITAS CSV & DOWNLOAD ===
function parseCSVRows(text) {
  const firstLine = text.split(/\r?\n/)[0] || '';
  const delim = firstLine.includes('\t') ? '\t' : (firstLine.includes(';') && !firstLine.includes(',') ? ';' : ',');
  const rows = [];
  let row = [], cur = '', inQ = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i], next = text[i + 1];
    if (inQ) {
      if (ch === '"' && next === '"') { cur += '"'; i++; }
      else if (ch === '"') inQ = false;
      else cur += ch;
    } else {
      if (ch === '"') inQ = true;
      else if (ch === delim) { row.push(cur.trim()); cur = ''; }
      else if (ch === '\n' || ch === '\r') {
        if (ch === '\r' && next === '\n') i++;
        row.push(cur.trim());
        if (row.some(x => x !== '')) rows.push(row);
        row = []; cur = '';
      } else cur += ch;
    }
  }
  if (cur !== '' || row.length) {
    row.push(cur.trim());
    if (row.some(x => x !== '')) rows.push(row);
  }
  return rows;
}

function triggerDownload(filename, content, mime) {
  const blob = new Blob([content], { type: mime });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
}

function downloadTemplateSiswa() {
  const csv = '\uFEFFNISN,Nama_Lengkap,Kelas,Password\n0091234564,Fatimah Az-Zahra,9A,12345\n0091234565,Abdullah Hakim,9B,12345\n';
  triggerDownload('Template_Siswa_CBT_Nurussalam.csv', csv, 'text/csv;charset=utf-8;');
}

function downloadTemplateSoal() {
  const csv = '\uFEFFID,Mapel,Wacana_Stimulus,Pertanyaan,Opsi_A,Opsi_B,Opsi_C,Opsi_D,Kunci,Pembahasan,Tipe_Soal,Gambar_URL\n' +
    'LIT-05,Literasi,"Teks wacana singkat di sini.","Apa gagasan utama teks di atas?","Pilihan A","Pilihan B","Pilihan C","Pilihan D",A,"Penjelasan singkat",PG,""\n' +
    'LIT-06,Literasi,"Wacana literasi.","Pilih dua pernyataan yang benar!","Pernyataan A","Pernyataan B","Pernyataan C","Pernyataan D","A,C","A dan C benar",PGK,""\n' +
    'NUM-05,Numerasi,"Perhatikan diagram/tabel berikut.","Hubungkan operasi hitung dengan hasilnya!","3 x 7 || 21","45 : 5 || 9","18 + 14 || 32","50 - 19 || 31","1-A,2-B,3-C,4-D","Pasangan sesuai hasil hitung",JODOH,"https://drive.google.com/file/d/CONTOH_ID_GAMBAR/view"\n';
  triggerDownload('Template_Soal_CBT_Nurussalam_Lengkap.csv', csv, 'text/csv;charset=utf-8;');
}

function backupSoalJSON() {
  if (!proktorDataCache || !proktorDataCache.soal.length) return alert('Belum ada soal untuk dibackup.');
  triggerDownload('Backup_Soal_CBT_Nurussalam.json', JSON.stringify(proktorDataCache.soal, null, 2), 'application/json');
}

function downloadRekapCSV() {
  if (!proktorDataCache || !proktorDataCache.hasil.length) return alert('Belum ada data nilai untuk diunduh.');
  const header = ['Waktu', 'NISN', 'Nama Lengkap', 'Kelas', 'Mapel', 'Poin/Benar', 'Total Soal', 'Nilai', 'Jumlah Pelanggaran', 'Status Submit'];
  const rows = proktorDataCache.hasil.map(r => r.map(v => `"${String(v).replace(/"/g, '""')}"`).join(','));
  const csv = '\uFEFF' + [header.join(','), ...rows].join('\n');
  triggerDownload('Rekap_Nilai_CBT_TKA_Nurussalam.csv', csv, 'text/csv;charset=utf-8;');
}

function esc(s) {
  return String(s !== undefined && s !== null ? s : '').replace(/[&<>"']/g, m => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[m]));
}
