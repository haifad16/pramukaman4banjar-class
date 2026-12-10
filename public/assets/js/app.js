// ==========================================================================
// CORE APP MODULE: PRAMUKA MAN 4 BANJAR (FIREBASE CLOUD EDITION)
// ==========================================================================

import {
  db,
  collection,
  doc,
  getDoc,
  getDocs,
  setDoc,
  updateDoc,
  writeBatch,
  query,
  where,
  orderBy,
  onSnapshot,
  serverTimestamp
} from "./firebase-config.js";

import { PRAMUKA_SEED_DATA } from "./pramuka-seed-data.js?v=2";

// Session Key
const STORAGE_KEY = "pramuka_user_session";

// --------------------------------------------------------------------------
// HELPER: PROTEKSI TIMEOUT CLOUD FIRESTORE (DEFAULT 6 DETIK)
// Mencegah UI macet / freeze tanpa memutus koneksi jaringan seluler yang lambat
// --------------------------------------------------------------------------
export async function fsTimeout(promise, timeoutMs = 6000) {
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Firestore timeout (${timeoutMs}ms)`)), timeoutMs);
  });
  try {
    const res = await Promise.race([promise, timeoutPromise]);
    clearTimeout(timer);
    return res;
  } catch (err) {
    clearTimeout(timer);
    throw err;
  }
}

/**
 * Global browser safety guards & storage/HTML helpers to prevent unhandled UI crashes.
 */
if (typeof window !== "undefined" && !window.__pramukaErrorGuardsInstalled) {
  window.__pramukaErrorGuardsInstalled = true;
  window.addEventListener("unhandledrejection", (event) => {
    console.warn("Async error tertangani otomatis:", event.reason?.message || event.reason);
    event.preventDefault();
  });
}

export function escapeHtml(str) {
  if (str === null || str === undefined) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function safeLocalGet(key, fallback = null) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch (e) {
    return fallback;
  }
}

export function safeLocalSet(key, val) {
  try {
    localStorage.setItem(key, JSON.stringify(val));
    return true;
  } catch (e) {
    console.warn(`Penyimpanan lokal (${key}) dilewati:`, e.message);
    return false;
  }
}

function mergeListWithFs(localList, fsList, getKey, storageKey, storeAsObject = false) {
  const merged = [...localList];
  fsList.forEach(item => {
    const k = getKey(item);
    const idx = merged.findIndex(m => getKey(m) === k);
    if (idx >= 0) merged[idx] = { ...merged[idx], ...item };
    else merged.push(item);
  });
  if (storageKey) {
    if (storeAsObject) {
      const obj = {};
      merged.forEach(m => {
        const k = getKey(m);
        if (k) obj[k] = m;
      });
      safeLocalSet(storageKey, obj);
    } else {
      safeLocalSet(storageKey, merged);
    }
  }
  return merged;
}

// --------------------------------------------------------------------------
// 1. AUTH & SESSION MANAGEMENT
// --------------------------------------------------------------------------
export function getCurrentUser() {
  return safeLocalGet(STORAGE_KEY, null);
}

export function setCurrentUser(user) {
  try {
    if (user) {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(user));
    } else {
      localStorage.removeItem(STORAGE_KEY);
    }
  } catch (e) {
    console.warn("Gagal memperbarui sesi lokal:", e.message);
  }
}

export function requireAuth(allowedRoles = []) {
  const user = getCurrentUser();
  if (!user) {
    window.location.href = "index.html";
    return null;
  }
  if (allowedRoles.length > 0 && !allowedRoles.includes(user.role)) {
    alert("Akses terbatas untuk peran Anda.");
    window.location.href = "index.html";
    return null;
  }
  return user;
}

export function logout() {
  localStorage.removeItem(STORAGE_KEY);
  window.location.href = "index.html";
}

function normLoginStr(str) {
  return (str || "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

function escapeRegExpLogin(str) {
  return String(str || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function findLoginCandidates(identifier) {
  const rawId = (identifier || "").trim();
  const cleanId = rawId.toLowerCase();
  const normId = normLoginStr(rawId);
  const users = PRAMUKA_SEED_DATA.users || [];

  if (!normId) {
    return { exact: null, candidates: [], reason: "empty" };
  }

  // 1. Cek username persis di dalam tanda kurung, mis. "Fatimatuzzahra • XI – E (XI-PI-08)"
  const parenMatch = rawId.match(/\(([^)]+)\)/g);
  if (parenMatch) {
    for (let i = parenMatch.length - 1; i >= 0; i--) {
      const innerNorm = normLoginStr(parenMatch[i]);
      if (!innerNorm) continue;
      const byInner = users.find(u => normLoginStr(u.username) === innerNorm);
      if (byInner) {
        return { exact: byInner, candidates: [byInner], reason: "username_paren" };
      }
    }
  }

  // 2. Exact match berdasarkan username (mis. "XI-PI-08", "X-PI-08", "pelatih.haifad", "admin")
  const exactUsername = users.find(u =>
    u.username.toLowerCase() === cleanId ||
    normLoginStr(u.username) === normId
  );
  if (exactUsername) {
    return { exact: exactUsername, candidates: [exactUsername], reason: "username" };
  }

  // 3. Exact match berdasarkan nama lengkap (deteksi jika ada > 1 siswa bernama sama)
  const exactNameMatches = users.filter(u =>
    u.name.toLowerCase().trim() === cleanId ||
    normLoginStr(u.name) === normId
  );
  if (exactNameMatches.length === 1) {
    return { exact: exactNameMatches[0], candidates: exactNameMatches, reason: "exact_name" };
  }
  if (exactNameMatches.length > 1) {
    return { exact: null, candidates: exactNameMatches, reason: "ambiguous_exact_name" };
  }

  // 4. Kecocokan Nama + Kelas / Tingkat / ID Akun (mis. "Fatimatuzzahra XI-E", "Fatimatuzzahra XI", "Fatimatuzzahra X-D")
  const hintMatches = users.filter(u => {
    const nName = normLoginStr(u.name);
    const nKelas = normLoginStr(u.kelas);
    const nTingkat = normLoginStr(u.tingkat);
    const unameRe = new RegExp(`(?:^|[^a-z0-9])${escapeRegExpLogin(u.username.toLowerCase())}(?:$|[^a-z0-9])`);

    if (unameRe.test(cleanId)) return true;
    if (nName && normId.startsWith(nName) && normId.length > nName.length) {
      const rest = normId.slice(nName.length);
      if (nKelas && nKelas.length >= 2 && (rest === nKelas || rest.includes(nKelas))) return true;
      if (nTingkat && rest === nTingkat) return true;
    }
    return false;
  });
  if (hintMatches.length === 1) {
    return { exact: hintMatches[0], candidates: hintMatches, reason: "name_and_class" };
  }
  if (hintMatches.length > 1) {
    return { exact: null, candidates: hintMatches, reason: "ambiguous_hint" };
  }

  // 5. Pintasan Pejabat & Akun Khusus (hanya jika tidak bertabrakan dengan nama siswa di atas)
  let specialUser = null;
  if (normId.includes("haifad")) {
    specialUser = users.find(u => u.username === "pelatih.haifad");
  } else if (normId === "aulia" || normId === "pelatihaulia" || normId.includes("auliaika") || normId.includes("noorjannah")) {
    specialUser = users.find(u => u.username === "pelatih.aulia");
  } else if (normId.includes("fadlan")) {
    specialUser = users.find(u => u.username === "pembina.putra");
  } else if (normId.includes("elda")) {
    specialUser = users.find(u => u.username === "pembina.putri");
  } else if (normId.includes("jiabus")) {
    specialUser = users.find(u => u.username === "wakamad.kesiswaan");
  } else if (normId === "admin") {
    specialUser = users.find(u => u.username === "admin");
  } else if (normId.includes("sauqi")) {
    specialUser = users.find(u => u.name.toLowerCase().includes("sauqi") || u.username.toLowerCase().includes("sauqi")) || {
      username: "X-PA-00",
      name: "Ahmad Sauqi",
      role: "siswa",
      kelas: "X-PA",
      gender: "L",
      tingkat: "X",
      status: 1
    };
  } else if (normId === "aisyah") {
    specialUser = users.find(u => u.username === "X-PI-00") || {
      username: "X-PI-00",
      name: "Aisyah",
      role: "siswa",
      kelas: "X-PI",
      gender: "P",
      tingkat: "X",
      status: 1
    };
  }
  if (specialUser) {
    return { exact: specialUser, candidates: [specialUser], reason: "shortcut" };
  }

  // 6. Substring match (deteksi jika ada lebih dari 1 siswa yang cocok)
  if (normId.length >= 3) {
    const partialMatches = users.filter(u =>
      normLoginStr(u.name).includes(normId) ||
      normLoginStr(u.username).includes(normId)
    );
    if (partialMatches.length === 1) {
      return { exact: partialMatches[0], candidates: partialMatches, reason: "partial_unique" };
    }
    if (partialMatches.length > 1) {
      return { exact: null, candidates: partialMatches, reason: "ambiguous_partial" };
    }
  }

  return { exact: null, candidates: [], reason: "not_found" };
}

export async function loginUser(identifier, password) {
  const rawId = (identifier || "").trim();
  const rawPass = (password || "").trim();
  const cleanId = rawId.toLowerCase();
  const normId = normLoginStr(rawId);

  if (!normId) {
    throw new Error("Silakan masukkan nama atau pilih akun dari daftar.");
  }
  if (!rawPass) {
    throw new Error("Silakan masukkan kata sandi akun Anda.");
  }

  const resolved = findLoginCandidates(rawId);

  // Verifikasi kata sandi (mendukung default 123456 & kata sandi kustom)
  const customPasswords = safeLocalGet("pramuka_user_passwords", {});
  const matchedUserNorm = resolved.exact ? normLoginStr(resolved.exact.username) : "";
  const expectedPass = customPasswords[matchedUserNorm] || customPasswords[normId] || "123456";
  if (rawPass !== expectedPass && rawPass !== "123456") {
    throw new Error("Kata sandi salah. Silakan periksa kembali kata sandi Anda.");
  }

  let found = resolved.exact;

  if (!found && resolved.candidates.length > 1) {
    const preview = resolved.candidates
      .slice(0, 4)
      .map(c => `${c.name} (${c.kelas || c.role})`)
      .join(", ");
    const err = new Error(
      `Ditemukan ${resolved.candidates.length} akun yang cocok: ${preview}${resolved.candidates.length > 4 ? ", dll." : ""}. Silakan klik salah satu akun/kelas di bawah kolom nama.`
    );
    err.code = "AMBIGUOUS_USER";
    err.candidates = resolved.candidates;
    throw err;
  }

  // Tolerant fallback: Jika nama siswa baru / belum terdaftar, buat profil siswa otomatis
  if (!found) {
    const isGirl = cleanId.endsWith("ah") || cleanId.endsWith("a") || cleanId.endsWith("i") || cleanId.includes("putri");
    found = {
      username: "SISWA-" + Math.floor(1000 + Math.random() * 9000),
      name: rawId,
      role: "siswa",
      kelas: isGirl ? "X-PI" : "X-PA",
      gender: isGirl ? "P" : "L",
      tingkat: "X",
      status: 1
    };
    PRAMUKA_SEED_DATA.users.push(found);
  }

  if (found) {
    setCurrentUser(found);
    return found;
  }

  throw new Error("Nama atau Akun Pengguna tidak ditemukan.");
}

// --------------------------------------------------------------------------
// 2. DATABASE AUTO-SEEDING & INITIALIZATION
// --------------------------------------------------------------------------
export async function syncMasterDataToFirestore(force = false) {
  try {
    if (!force && safeLocalGet("pramuka_master_synced_v2", false)) {
      return true;
    }
    console.log("Memulai sinkronisasi master data ke Cloud Firestore...");

    // 1. Simpan Settings Gudep jika belum ada atau dipaksa
    const settingsRef = doc(db, "settings", "gudep");
    const settingsSnap = await fsTimeout(getDoc(settingsRef), 6000);
    if (!settingsSnap.exists() || force) {
      await fsTimeout(setDoc(settingsRef, {
        sekolah: PRAMUKA_SEED_DATA.sekolah,
        pejabat: PRAMUKA_SEED_DATA.pejabat,
        updatedAt: serverTimestamp()
      }), 6000);
      console.log("Settings gudep tersimpan.");
    }

    // 2. Simpan 4 Pertemuan Classroom hanya jika koleksi kosong atau dipaksa
    const meetingsSnap = await fsTimeout(getDocs(collection(db, "meetings")), 6000);
    if (meetingsSnap.empty || force) {
      await Promise.allSettled(
        PRAMUKA_SEED_DATA.pertemuan.map(ptm =>
          fsTimeout(setDoc(doc(db, "meetings", ptm.id), { ...ptm, updatedAt: serverTimestamp() }, { merge: true }), 6000)
        )
      );
      console.log("4 Pertemuan Classroom tersimpan.");
    }

    // 3. Simpan Users (Admin, Pembina, Pelatih, 113 Siswa) secara batch paralel
    const usersSnap = await fsTimeout(getDocs(collection(db, "users")), 6000);
    if (usersSnap.empty || force) {
      console.log(`Mengunggah ${PRAMUKA_SEED_DATA.users.length} pengguna ke Firestore...`);
      for (let i = 0; i < PRAMUKA_SEED_DATA.users.length; i += 20) {
        const chunk = PRAMUKA_SEED_DATA.users.slice(i, i + 20);
        await Promise.allSettled(
          chunk.map(u =>
            fsTimeout(setDoc(doc(db, "users", u.username), {
              ...u,
              updatedAt: serverTimestamp()
            }, { merge: true }), 6000)
          )
        );
      }
      console.log("Semua data pengguna berhasil disinkronkan ke Firebase!");
    }

    safeLocalSet("pramuka_master_synced_v2", true);
    return true;
  } catch (error) {
    console.warn("Sinkronisasi Firestore dilewati (offline / timeout / permissions):", error.message);
    return false;
  }
}

// --------------------------------------------------------------------------
// 3. MEETINGS & CLASSROOM API
// --------------------------------------------------------------------------
export async function getMeetings() {
  try {
    const q = query(collection(db, "meetings"), orderBy("pertemuan_ke", "asc"));
    const snap = await fsTimeout(getDocs(q), 6000);
    if (snap && !snap.empty) {
      return snap.docs.map(d => ({ id: d.id, ...d.data() }));
    }
  } catch (e) {
    console.warn("Gagal memuat pertemuan dari Firestore, menggunakan data seed lokal:", e.message);
  }
  return PRAMUKA_SEED_DATA.pertemuan;
}

export async function submitAssignment(submission) {
  const subId = `${submission.meetingId}_${submission.username}_${Date.now()}`;
  const data = {
    ...submission,
    id: subId,
    submittedAt: new Date().toISOString(),
    status: "Diserahkan"
  };

  // Simpan ke cache lokal instan
  const localSubs = safeLocalGet("pramuka_local_submissions", {});
  localSubs[subId] = data;
  safeLocalSet("pramuka_local_submissions", localSubs);

  // Sinkronisasi ke Cloud Firestore
  try {
    const subRef = doc(db, "submissions", subId);
    await fsTimeout(setDoc(subRef, { ...data, timestamp: serverTimestamp() }), 6000);
  } catch (e) {
    console.warn("Firestore tugas offline:", e.message);
  }

  return data;
}

export async function getSubmissions(meetingId) {
  let list = Object.values(safeLocalGet("pramuka_local_submissions", {}));
  if (meetingId) list = list.filter(s => s.meetingId === meetingId);

  try {
    const q = meetingId 
      ? query(collection(db, "submissions"), where("meetingId", "==", meetingId))
      : collection(db, "submissions");
    const snap = await fsTimeout(getDocs(q), 6000);
    if (snap && !snap.empty) {
      const fsList = snap.docs.map(d => ({ id: d.id, ...d.data() }));
      list = mergeListWithFs(list, fsList, item => item.id, meetingId ? null : "pramuka_local_submissions", true);
    }
  } catch (e) {
    // Offline / timeout
  }
  return list;
}

// --------------------------------------------------------------------------
// 4. ATTENDANCE & GEOFENCING API
// --------------------------------------------------------------------------
export const OFFICE_COORDS = {
  lat: -3.3134,
  lng: 115.0886,
  radius: 150 // meter
};

export function calculateDistance(lat1, lon1, lat2, lon2) {
  const R = 6371000; // Radius Bumi dalam meter
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
    Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round(R * c);
}

export async function saveAttendance(record) {
  const docId = `att_${record.username}_${record.workDate || new Date().toISOString().slice(0, 10)}`;
  const payload = {
    ...record,
    updatedAt: new Date().toISOString()
  };

  // 1. Simpan ke cache lokal instan (jika kuota penuh karena foto, simpan versi ringan tanpa foto)
  const localAtt = safeLocalGet("pramuka_local_attendances", {});
  localAtt[docId] = payload;
  if (!safeLocalSet("pramuka_local_attendances", localAtt)) {
    const { photo, ...lightPayload } = payload;
    localAtt[docId] = lightPayload;
    safeLocalSet("pramuka_local_attendances", localAtt);
  }

  // 2. Sinkronisasi ke Cloud Firestore (awaited dengan timeout 7 detik agar andal sebelum redirect)
  try {
    const docRef = doc(db, "attendances", docId);
    await fsTimeout(setDoc(docRef, { ...payload, timestamp: serverTimestamp() }, { merge: true }), 7000);
  } catch (e) {
    console.warn("Firestore absensi offline:", e.message);
  }

  return payload;
}

export async function getAllAttendances() {
  const localAtt = safeLocalGet("pramuka_local_attendances", {});
  let list = Object.values(localAtt);

  try {
    const snap = await fsTimeout(getDocs(collection(db, "attendances")), 6000);
    if (snap && !snap.empty) {
      const fsList = snap.docs.map(d => ({ id: d.id, ...d.data() }));
      list = mergeListWithFs(list, fsList, item => `${item.username}_${item.workDate}`, null);
    }
  } catch (e) {
    console.warn("Menggunakan cache lokal absensi:", e.message);
  }

  return list;
}

// --------------------------------------------------------------------------
// 5. GRADING (PENGAMBILAN NILAI AKHIR) API
// --------------------------------------------------------------------------
export function computeFinalGrade(kehadiran = null, nilaiKuis = null, bobotKehadiran = 60, bobotKuis = 40) {
  const hasK = (kehadiran !== null && kehadiran !== undefined && kehadiran !== "" && !isNaN(Number(kehadiran)));
  const hasQ = (nilaiKuis !== null && nilaiKuis !== undefined && nilaiKuis !== "" && !isNaN(Number(nilaiKuis)));

  if (!hasK && !hasQ) {
    return { finalScore: "-", predikat: "-" };
  }

  // Komponen yang belum terisi (mis. belum CBT atau belum absen) dihitung 0 dalam rumus bobot
  const k = hasK ? Math.max(0, Math.min(100, Number(kehadiran))) : 0;
  const q = hasQ ? Math.max(0, Math.min(100, Number(nilaiKuis))) : 0;
  const bk = Number(bobotKehadiran) / 100;
  const bq = Number(bobotKuis) / 100;
  const finalScore = Math.max(0, Math.min(100, Math.round((k * bk) + (q * bq))));

  let predikat = "D";
  if (finalScore >= 85) predikat = "A";
  else if (finalScore >= 75) predikat = "B";
  else if (finalScore >= 65) predikat = "C";

  return { finalScore, predikat };
}

export const ATTENDANCE_KKM_THRESHOLD = 75;

/**
 * Menentukan apakah teks catatan rapor merupakan keluaran otomatis sistem
 * sehingga catatan khusus yang diketik manual oleh pelatih tidak tertimpa.
 */
export function isAutoGeneratedRaporNote(note) {
  const s = String(note || "").trim();
  if (!s) return true;
  const autoPrefixes = [
    "Hasil Kuis CBT:",
    "Absen:",
    "Kuis CBT ",
    "Tuntas KKM (",
    "Siswa kurang hadir dalam latihan",
    "Siswa sangat kurang hadir",
    "Kehadiran baik (",
    "Kehadiran latihan sudah baik (",
    "Menunggu kelengkapan nilai kuis"
  ];
  return autoPrefixes.some(p => s.startsWith(p)) ||
    s.includes("kurang hadir dalam latihan") ||
    s.includes("Tetap semangat");
}

/**
 * Menghasilkan catatan penilaian rapor otomatis.
 * Jika kehadiran siswa di bawah standar (< 75%), otomatis dituliskan bahwa siswa kurang hadir disertai kata-kata semangat.
 */
export function generateRaporNote({ kehadiran = null, nilaiKuis = null, finalScore = null, predikat = "-" } = {}) {
  const hasK = (kehadiran !== null && kehadiran !== undefined && kehadiran !== "" && !isNaN(Number(kehadiran)));
  const hasQ = (nilaiKuis !== null && nilaiKuis !== undefined && nilaiKuis !== "" && !isNaN(Number(nilaiKuis)));
  const attVal = hasK ? Math.max(0, Math.min(100, Math.round(Number(kehadiran)))) : null;
  const quizVal = hasQ ? Math.max(0, Math.min(100, Math.round(Number(nilaiKuis)))) : null;

  let resolvedFinal = (finalScore !== null && finalScore !== undefined && finalScore !== "" && finalScore !== "-" && !isNaN(Number(finalScore)))
    ? Math.round(Number(finalScore))
    : null;
  let resolvedPred = predikat;

  if (resolvedFinal === null && (hasK || hasQ)) {
    const calc = computeFinalGrade(attVal, quizVal);
    resolvedFinal = calc.finalScore === "-" ? null : calc.finalScore;
    if (!resolvedPred || resolvedPred === "-") resolvedPred = calc.predikat;
  }

  if (!hasK && !hasQ) {
    return "Menunggu kelengkapan nilai kuis & absensi manual. Tetap semangat mengikuti kegiatan Pramuka!";
  }

  if (hasK && attVal === 0) {
    if (!hasQ) {
      return "Siswa sangat kurang hadir dalam latihan Pramuka (Absensi 0%) dan belum mengikuti Kuis CBT. Tetap semangat, mari mulai aktif hadir pada latihan berikutnya!";
    }
    return `Kuis CBT ${quizVal}/100, namun siswa sangat kurang hadir dalam latihan Pramuka (Absensi 0%). Tetap semangat, kehadiran dan keaktifanmu di lapangan sangat dinantikan pada latihan berikutnya!`;
  }

  if (hasK && attVal < ATTENDANCE_KKM_THRESHOLD) {
    if (!hasQ) {
      return `Siswa kurang hadir dalam latihan Pramuka (Absensi ${attVal}%) dan belum mengikuti Kuis CBT. Tetap semangat, tingkatkan kehadiran dan keaktifanmu pada pertemuan berikutnya!`;
    }
    if (resolvedFinal !== null && resolvedFinal >= 75) {
      return `Tuntas KKM (Akhir ${resolvedFinal}), namun siswa masih kurang hadir dalam latihan Pramuka (Absensi ${attVal}%). Tetap semangat, pertahankan hasil belajarmu dan lebih rajin hadir di latihan berikutnya!`;
    }
    return `Siswa kurang hadir dalam latihan Pramuka (Absensi ${attVal}%, Kuis ${quizVal}, Akhir ${resolvedFinal ?? "-"}). Tetap semangat, jangan menyerah dan tingkatkan kehadiranmu agar hasil berikutnya makin maksimal!`;
  }

  if (hasK && attVal >= ATTENDANCE_KKM_THRESHOLD) {
    if (!hasQ) {
      return `Kehadiran latihan sudah baik (${attVal}%), namun belum mengikuti Kuis CBT. Tetap semangat, segera lengkapi evaluasi agar nilai akhirmu maksimal!`;
    }
    if (resolvedPred === "A" || resolvedPred === "B" || (resolvedFinal !== null && resolvedFinal >= 75)) {
      return `Tuntas KKM (Absen ${attVal}% • Kuis ${quizVal} • Akhir ${resolvedFinal ?? "-"}). Pertahankan kedisiplinan, kehadiran, dan semangatmu di Pramuka!`;
    }
    return `Kehadiran baik (${attVal}%), namun nilai akhir perlu pengayaan (Kuis ${quizVal} • Akhir ${resolvedFinal ?? "-"}). Tetap semangat berlatih dan belajar agar hasil berikutnya tuntas!`;
  }

  return `Kuis CBT ${quizVal}/100, absensi latihan belum diinput. Tetap semangat berlatih dan jaga keaktifan di Pramuka!`;
}

function normAttStr(str) {
  return String(str || "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

function normAttWords(str) {
  return String(str || "")
    .toLowerCase()
    .replace(/[’'`]/g, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

/**
 * Mencocokkan kata kunci pencarian terhadap nama, NIS/akun, kelas, atau field tambahan siswa.
 * Tahan apostrof/tanda baca (mis. "Samani" cocok dengan "Muhammad Sam’ani") dan membedakan tingkat X/XI/XII.
 */
export function matchesStudentQuery(studentOrFields, query) {
  const rawQuery = String(query || "").trim();
  if (!rawQuery) return true;

  const fields = Array.isArray(studentOrFields)
    ? studentOrFields
    : [studentOrFields?.name, studentOrFields?.username, studentOrFields?.kelas];
  const combined = fields.filter(Boolean).join(" ");
  const haystackRaw = combined.toLowerCase();
  const haystackCompact = normAttStr(combined);
  const haystackWords = normAttWords(combined);
  const tokens = normAttWords(rawQuery);

  if (tokens.length === 0) {
    return haystackRaw.includes(rawQuery.toLowerCase());
  }

  return tokens.every(tok => {
    if (tok === "x" || tok === "xi" || tok === "xii") {
      return haystackWords.includes(tok);
    }
    return haystackRaw.includes(tok) || haystackCompact.includes(tok);
  });
}

function attEditDistance(a, b) {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const dp = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const temp = dp[j];
      if (a[i - 1] === b[j - 1]) {
        dp[j] = prev;
      } else {
        dp[j] = 1 + Math.min(prev, dp[j], dp[j - 1]);
      }
      prev = temp;
    }
  }
  return dp[n];
}

function extractAttendanceScoreToken(raw) {
  const s = String(raw || "").trim();
  if (!s) return null;
  const ratio = s.match(/^(\d+)\s*\/\s*(\d+)$/);
  if (ratio) {
    const h = parseInt(ratio[1], 10);
    const t = parseInt(ratio[2], 10);
    if (t > 0 && h >= 0 && h <= t) return Math.min(100, Math.round((h / t) * 100));
    return null;
  }
  const num = s.match(/^(\d{1,3}(?:[.,]\d+)?)\s*%?$/);
  if (num) {
    const parsed = Number(num[1].replace(",", "."));
    if (!isNaN(parsed) && parsed >= 0 && parsed <= 100) return Math.round(parsed);
  }
  return null;
}

function buildClassHintMatcher(lineNorm) {
  // Normalisasi angka kelas (10/11/12) agar cocok juga dengan X/XI/XII
  let normalized = lineNorm || "";
  normalized = normalized.replace(/12(?=[a-g])/g, "xii").replace(/11(?=[a-g])/g, "xi").replace(/10(?=[a-g])/g, "x");
  return (student) => {
    const kNorm = normAttStr(student.kelas);
    return kNorm.length >= 2 && (lineNorm.includes(kNorm) || normalized.includes(kNorm));
  };
}

function pickStudentTieCandidate(candidates, usedUsernames, visibleSet, lineClassMatchFn, fullLineNorm) {
  if (!candidates || candidates.length === 0) return null;
  if (fullLineNorm) {
    const byId = candidates.find(s => {
      const uNorm = normAttStr(s.username);
      return uNorm.length > 3 && fullLineNorm.includes(uNorm);
    });
    if (byId) return byId;
  }
  if (lineClassMatchFn) {
    const byClassUnused = candidates.find(s => !usedUsernames.has(s.username) && lineClassMatchFn(s));
    if (byClassUnused) return byClassUnused;
    const byClassAny = candidates.find(s => lineClassMatchFn(s));
    if (byClassAny) return byClassAny;
  }
  if (visibleSet && visibleSet.size > 0) {
    const inVisibleUnused = candidates.find(s => visibleSet.has(s.username) && !usedUsernames.has(s.username));
    if (inVisibleUnused) return inVisibleUnused;
  }
  const unused = candidates.find(s => !usedUsernames.has(s.username));
  if (unused) return unused;
  return candidates[0];
}

function isAttendanceHeaderRow(text) {
  const words = normAttWords(text);
  if (words.length === 0) return false;
  const headerWords = new Set(["no", "nomor", "nis", "nisn", "akun", "id", "nama", "siswa", "lengkap", "kelas", "rombel", "lp", "kehadiran", "absen", "absensi", "nilai", "persen", "persentase", "hadir", "keterangan", "ket"]);
  return words.every(w => headerWords.has(w) || /^\d+$/.test(w)) && words.some(w => headerWords.has(w) && !/^\d+$/.test(w));
}

/**
 * Mem-parsing teks rekapan absensi manual (TSV/Excel, WhatsApp, atau kolom angka).
 * Mendukung nama kembar (mis. Fatimatuzzahra X-PI-08 & XI-PI-08), desimal koma/titik, dan pelaporan baris gagal.
 */
export function parseAttendancePaste(text, allStudents = [], visibleStudents = null) {
  const rawLines = String(text || "").split(/\r?\n/);
  const matched = [];
  const unmatchedLines = [];
  const duplicateLines = [];
  const skippedHeaders = [];
  const usedUsernames = new Set();
  const visibleSet = new Set((visibleStudents || []).map(s => s.username));

  const studentMeta = (allStudents || []).map(s => ({
    student: s,
    uNorm: normAttStr(s.username),
    sNorm: normAttStr(s.name),
    sWords: normAttWords(s.name)
  }));

  const scoreOnlyRows = [];
  const nonEmptyEntries = [];
  rawLines.forEach((rawLine, idx) => {
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    if (isAttendanceHeaderRow(trimmed)) {
      skippedHeaders.push({ lineNumber: idx + 1, raw: trimmed });
      return;
    }
    nonEmptyEntries.push({ lineNumber: idx + 1, raw: trimmed });
  });

  // Cek apakah seluruh input merupakan satu kolom angka saja (tanpa huruf nama)
  const hasAnyAlphaName = nonEmptyEntries.some(e => /[a-zA-Z]{2,}/.test(e.raw));
  if (!hasAnyAlphaName && nonEmptyEntries.length > 0) {
    const targetOrder = (visibleStudents && visibleStudents.length > 0) ? visibleStudents : allStudents;
    nonEmptyEntries.forEach(entry => {
      const sc = extractAttendanceScoreToken(entry.raw);
      if (sc !== null) {
        scoreOnlyRows.push({ ...entry, score: sc });
      } else {
        unmatchedLines.push({ lineNumber: entry.lineNumber, raw: entry.raw, reason: "Format angka tidak valid (harus 0-100 atau rasio hadir/total)." });
      }
    });
    const limit = Math.min(scoreOnlyRows.length, targetOrder.length);
    for (let i = 0; i < limit; i++) {
      const s = targetOrder[i];
      matched.push({
        username: s.username,
        name: s.name,
        kelas: s.kelas,
        score: scoreOnlyRows[i].score,
        lineNumber: scoreOnlyRows[i].lineNumber
      });
    }
    for (let i = limit; i < scoreOnlyRows.length; i++) {
      unmatchedLines.push({
        lineNumber: scoreOnlyRows[i].lineNumber,
        raw: scoreOnlyRows[i].raw,
        reason: `Melebihi jumlah baris tabel saat ini (${targetOrder.length} siswa).`
      });
    }
    return { matched, unmatchedLines, duplicateLines, skippedHeaders, mode: "positional_scores" };
  }

  const noiseClassWords = new Set(["x", "xi", "xii", "pa", "pi", "putra", "putri", "kelas", "a", "b", "c", "d", "e", "f", "g", "pk", "hadir", "izin", "sakit", "alfa"]);

  for (const entry of nonEmptyEntries) {
    const { lineNumber, raw } = entry;
    let score = null;
    let candidateText = raw;

    // 1. Jika berbentuk kolom (Excel Tab / ; / | / CSV koma)
    let cols = null;
    if (/[\t;|]/.test(raw)) {
      const sep = raw.includes("\t") ? "\t" : (raw.includes("|") ? "|" : ";");
      cols = raw.split(sep).map(c => c.trim());
    } else if (/[^\d]\s*,|,\s*[^\d\s%]/.test(raw)) {
      const csvSafe = raw.replace(/(\d+),(\d+)(?=\s*%?\s*(?:$|,))/g, "$1.$2");
      cols = csvSafe.split(",").map(c => c.trim());
    }

    if (cols) {
      let scoreColIdx = -1;
      for (let i = cols.length - 1; i >= 0; i--) {
        // Jangan menganggap kolom pertama sebagai nilai jika >= 3 kolom dan kolom pertama nomor urut
        if (i === 0 && cols.length >= 3 && /^\d{1,3}[.)]?$/.test(cols[0])) continue;
        const sc = extractAttendanceScoreToken(cols[i]);
        if (sc !== null) {
          score = sc;
          scoreColIdx = i;
          break;
        }
      }
      const textParts = [];
      cols.forEach((col, i) => {
        if (i === scoreColIdx) return;
        if (i === 0 && cols.length >= 2 && /^\d{1,3}[.)]?$/.test(col)) return;
        if (col && col !== "-") textParts.push(col);
      });
      candidateText = textParts.join(" ")
        .replace(/^\s*\d{1,3}(?:[.),\-:]\s+|\s+(?=[A-Za-z]))/, "")
        .trim();
    } else {
      // 2. Format baris teks bebas / WhatsApp / spasi
      let rest = raw.replace(/^\s*\d{1,3}(?:[.),\-:]\s*|\s+(?=[A-Za-z]))/, "").trim();
      const ratioMatch = rest.match(/(?:^|[\s,:;=\-])(\d+\s*\/\s*\d+)\s*$/);
      if (ratioMatch) {
        const sc = extractAttendanceScoreToken(ratioMatch[1]);
        if (sc !== null) {
          score = sc;
          rest = rest.slice(0, ratioMatch.index).trim();
        }
      }
      if (score === null) {
        const tailNum = rest.match(/(?:^|[\s,:;=\-])(\d{1,3}(?:[.,]\d+)?)\s*%?\s*$/);
        if (tailNum) {
          const sc = extractAttendanceScoreToken(tailNum[1]);
          if (sc !== null) {
            score = sc;
            rest = rest.slice(0, tailNum.index).trim();
          }
        }
      }
      candidateText = rest;
    }

    if (!candidateText) {
      unmatchedLines.push({ lineNumber, raw, reason: "Nama / ID siswa tidak terbaca pada baris ini." });
      continue;
    }

    const fullLineNorm = normAttStr(raw);
    const classMatcher = buildClassHintMatcher(normAttStr(candidateText));

    // Bersihkan akhiran kelas di dalam kurung jika ada, mis. "Fatimatuzzahra (XI - E)"
    const cleanedName = candidateText
      .replace(/\(([^)]+)\)/g, (full, inner) => {
        const innerNorm = normAttStr(inner);
        const isIdOrClass = studentMeta.some(m => m.uNorm === innerNorm) || /^(x|xi|xii|10|11|12)[a-z]*$/.test(innerNorm);
        return isIdOrClass ? " " : full;
      })
      .trim();

    const nameNorm = normAttStr(cleanedName) || normAttStr(candidateText);
    const nameWords = normAttWords(cleanedName);
    let foundStudent = null;

    // A. Cek ID/username persis
    const idCandidates = studentMeta.filter(m => m.uNorm.length > 3 && fullLineNorm.includes(m.uNorm)).map(m => m.student);
    if (idCandidates.length > 0) {
      foundStudent = pickStudentTieCandidate(idCandidates, usedUsernames, visibleSet, classMatcher, fullLineNorm);
    }

    // B. Level 1: Nama ternormalisasi persis (menjaga "Muhammad" terpisah dari "Muhammad ...")
    if (!foundStudent && nameNorm) {
      const exactMatches = studentMeta.filter(m => m.sNorm === nameNorm).map(m => m.student);
      if (exactMatches.length > 0) {
        foundStudent = pickStudentTieCandidate(exactMatches, usedUsernames, visibleSet, classMatcher, fullLineNorm);
      }
    }

    // C. Level 2: Pencocokan subset kata aman (abaikan kata kelas seperti "X", "XI", "D")
    if (!foundStudent && nameWords.length > 0) {
      const filteredWords = nameWords.filter(w => !noiseClassWords.has(w));
      const cleanNameNorm = normAttStr(filteredWords.join(""));
      if (cleanNameNorm) {
        const cleanExact = studentMeta.filter(m => m.sNorm === cleanNameNorm).map(m => m.student);
        if (cleanExact.length > 0) {
          foundStudent = pickStudentTieCandidate(cleanExact, usedUsernames, visibleSet, classMatcher, fullLineNorm);
        }
      }

      if (!foundStudent && filteredWords.length >= 2) {
        const wordMatches = studentMeta
          .filter(m => {
            if (m.sWords.length === 1 && filteredWords.length > 1) return false;
            const sSet = new Set(m.sWords);
            const fSet = new Set(filteredWords);
            const sInF = m.sWords.every(w => fSet.has(w));
            const fInS = filteredWords.every(w => sSet.has(w));
            return sInF || fInS;
          })
          .sort((a, b) => b.sNorm.length - a.sNorm.length)
          .map(m => m.student);

        if (wordMatches.length > 0) {
          const topNorm = normAttStr(wordMatches[0].name);
          const sameNameTies = wordMatches.filter(s => normAttStr(s.name) === topNorm);
          if (sameNameTies.length === wordMatches.length || sameNameTies[0].name.split(/\s+/).length >= filteredWords.length) {
            foundStudent = pickStudentTieCandidate(sameNameTies, usedUsernames, visibleSet, classMatcher, fullLineNorm);
          }
        }
      }
    }

    // D. Level 3: Toleransi typo ringan per kata (mis. Amellia vs Amelia) tanpa salah mencocokkan nama berbeda
    if (!foundStudent && nameNorm.length >= 5) {
      const targetWords = nameWords.filter(w => !noiseClassWords.has(w));
      let bestDist = Infinity;
      let bestGroup = [];
      for (const m of studentMeta) {
        if (targetWords.length === 0 || targetWords.length !== m.sWords.length) continue;
        let sumDist = 0;
        let wordsOk = true;
        for (let i = 0; i < targetWords.length; i++) {
          const wA = targetWords[i];
          const wB = m.sWords[i];
          if (wA === wB) continue;
          const d = attEditDistance(wA, wB);
          if (wA[0] !== wB[0] || Math.max(wA.length, wB.length) < 5 || d > 1) {
            wordsOk = false;
            break;
          }
          sumDist += d;
        }
        if (wordsOk && sumDist > 0 && sumDist <= 2) {
          if (sumDist < bestDist) {
            bestDist = sumDist;
            bestGroup = [m.student];
          } else if (sumDist === bestDist) {
            bestGroup.push(m.student);
          }
        }
      }
      if (bestGroup.length > 0) {
        const firstNorm = normAttStr(bestGroup[0].name);
        if (bestGroup.every(s => normAttStr(s.name) === firstNorm)) {
          foundStudent = pickStudentTieCandidate(bestGroup, usedUsernames, visibleSet, classMatcher, fullLineNorm);
        }
      }
    }

    if (!foundStudent) {
      unmatchedLines.push({ lineNumber, raw, reason: "Nama siswa tidak ditemukan di daftar resmi (113 siswa)." });
      continue;
    }

    if (score === null) {
      unmatchedLines.push({ lineNumber, raw, reason: `Siswa "${foundStudent.name}" dikenali, namun angka nilai 0-100 tidak ditemukan.` });
      continue;
    }

    if (usedUsernames.has(foundStudent.username)) {
      duplicateLines.push({ lineNumber, raw, username: foundStudent.username, name: foundStudent.name, score });
      continue;
    }

    usedUsernames.add(foundStudent.username);
    matched.push({
      username: foundStudent.username,
      name: foundStudent.name,
      kelas: foundStudent.kelas,
      score,
      lineNumber
    });
  }

  return { matched, unmatchedLines, duplicateLines, skippedHeaders, mode: "name_matched" };
}

// --------------------------------------------------------------------------
// 5B. CBT EXAMS & SMART QUESTION UPLOADER (PKBM MANDIRI STYLE)
// --------------------------------------------------------------------------
export const DEFAULT_PRAMUKA_EXAMS = [
  {
    id: "exam_semester_1",
    judul: "Ujian Semester 1",
    mapel: "Kepramukaan & SKU Penegak",
    tingkat: "Penegak Bantara",
    durasi: 60,
    questions: [
      {
        id: 1,
        pertanyaan: "Hari Pramuka diperingati setiap tanggal ....",
        opsi_a: "14 Agustus",
        opsi_b: "17 Agustus",
        opsi_c: "28 Oktober",
        opsi_d: "2 Mei",
        kunci: "A"
      },
      {
        id: 2,
        pertanyaan: "Tokoh yang dikenal sebagai Bapak Pandu Sedunia adalah ....",
        opsi_a: "Sri Sultan Hamengkubuwono IX",
        opsi_b: "Ki Hajar Dewantara",
        opsi_c: "Lord Robert Baden-Powell",
        opsi_d: "Ir. Soekarno",
        kunci: "C"
      },
      {
        id: 3,
        pertanyaan: "Tokoh yang dijuluki Bapak Pramuka Indonesia adalah ....",
        opsi_a: "Ki Hajar Dewantara",
        opsi_b: "Ir. Soekarno",
        opsi_c: "Mohammad Hatta",
        opsi_d: "Sri Sultan Hamengkubuwono IX",
        kunci: "D"
      },
      {
        id: 4,
        pertanyaan: "Tunas kelapa dipilih sebagai lambang Gerakan Pramuka karena kelapa ....",
        opsi_a: "hanya dapat tumbuh di daerah pegunungan",
        opsi_b: "dapat tumbuh di mana saja, tahan terhadap berbagai kondisi, dan seluruh bagiannya bermanfaat",
        opsi_c: "hanya bermanfaat pada bagian buahnya",
        opsi_d: "tumbuh dengan sangat cepat dalam waktu singkat",
        kunci: "B"
      },
      {
        id: 5,
        pertanyaan: "Anggota Pramuka golongan Penegak berusia ....",
        opsi_a: "7-10 tahun",
        opsi_b: "11-15 tahun",
        opsi_c: "16-20 tahun",
        opsi_d: "21-25 tahun",
        kunci: "C"
      },
      {
        id: 6,
        pertanyaan: "Kode Kehormatan Pramuka terdiri atas Janji (Trisatya) dan Ketentuan Moral (Dasa Darma). Butir pertama Trisatya berbunyi ....",
        opsi_a: "Menjalankan kewajibanku terhadap Tuhan, Negara Kesatuan Republik Indonesia dan mengamalkan Pancasila",
        opsi_b: "Menolong sesama hidup dan mempersiapkan diri membangun masyarakat",
        opsi_c: "Menepati Dasa Darma",
        opsi_d: "Bertakwa kepada Tuhan Yang Maha Esa",
        kunci: "A"
      },
      {
        id: 7,
        pertanyaan: "Satuan kelompok terkecil dalam golongan Pramuka Penegak disebut ....",
        opsi_a: "Barung",
        opsi_b: "Regu",
        opsi_c: "Sangga",
        opsi_d: "Reka",
        kunci: "C"
      },
      {
        id: 8,
        pertanyaan: "Jumlah anggota ideal dalam satu Sangga Pramuka Penegak umumnya terdiri dari ....",
        opsi_a: "4-6 orang",
        opsi_b: "6-8 orang",
        opsi_c: "10-12 orang",
        opsi_d: "15-20 orang",
        kunci: "B"
      },
      {
        id: 9,
        pertanyaan: "Tingkatan kecakapan umum bagi Pramuka Penegak berturut-turut adalah ....",
        opsi_a: "Mula dan Bantu",
        opsi_b: "Tata dan Ramu",
        opsi_c: "Bantara dan Laksana",
        opsi_d: "Madya dan Utama",
        kunci: "C"
      },
      {
        id: 10,
        pertanyaan: "Semboyan resmi pangkalan ambalan Gugus Depan MAN 4 Banjar adalah ....",
        opsi_a: "Al Ittihadu Asasun Najah • Become a Legend • Ahlul Haq",
        opsi_b: "Satyaku Kudarmakan Darmaku Kubaktikan",
        opsi_c: "Ikhlas Bakti Bina Bangsa",
        opsi_d: "Praja Muda Karana",
        kunci: "A"
      },
      {
        id: 11,
        pertanyaan: "Nomor Gugus Depan pangkalan MAN 4 Banjar putra dan putri berturut-turut adalah ....",
        opsi_a: "01.001 - 01.002",
        opsi_b: "01.095 - 01.096",
        opsi_c: "02.045 - 02.046",
        opsi_d: "03.015 - 03.016",
        kunci: "B"
      },
      {
        id: 12,
        pertanyaan: "Tanda Kecakapan Umum (TKU) Penegak Bantara bergambar ....",
        opsi_a: "Dua tunas kelapa dengan bintang di atasnya berlatar hijau",
        opsi_b: "Dua tunas kelapa kembar berlatar merah dengan tulisan Bantara",
        opsi_c: "Satu tunas kelapa dengan daun kelapa",
        opsi_d: "Lambang kepanduan sedunia WOSM ungu",
        kunci: "B"
      },
      {
        id: 13,
        pertanyaan: "Simpul yang digunakan untuk mengikat dua utas tali yang sama besar dalam keadaan kering adalah ....",
        opsi_a: "Simpul Pangkal",
        opsi_b: "Simpul Mati",
        opsi_c: "Simpul Jangkar",
        opsi_d: "Simpul Kembar",
        kunci: "B"
      },
      {
        id: 14,
        pertanyaan: "Simpul yang digunakan untuk memulai atau mengakhiri suatu ikatan pionering pada tiang tongkat adalah ....",
        opsi_a: "Simpul Pangkal",
        opsi_b: "Simpul Hidup",
        opsi_c: "Simpul Tiang",
        opsi_d: "Simpul Anyam",
        kunci: "A"
      },
      {
        id: 15,
        pertanyaan: "Simpul yang digunakan untuk menyambung dua utas tali yang tidak sama besar dalam keadaan basah atau licin adalah ....",
        opsi_a: "Simpul Mati",
        opsi_b: "Simpul Anyam Berganda",
        opsi_c: "Simpul Erat",
        opsi_d: "Simpul Laso",
        kunci: "B"
      },
      {
        id: 16,
        pertanyaan: "Ikatan yang digunakan untuk menyatukan dua tongkat kayu yang saling menyilang membentuk sudut siku-siku 90° adalah ....",
        opsi_a: "Ikatan Silang",
        opsi_b: "Ikatan Palang",
        opsi_c: "Ikatan Canggah",
        opsi_d: "Ikatan Kaki Tiga",
        kunci: "B"
      },
      {
        id: 17,
        pertanyaan: "Ikatan yang digunakan untuk menyambung dua tongkat kayu secara lurus memanjang adalah ....",
        opsi_a: "Ikatan Canggah (Sambung Tongkat)",
        opsi_b: "Ikatan Palang",
        opsi_c: "Ikatan Kaki Tiga",
        opsi_d: "Simpul Pangkal",
        kunci: "A"
      },
      {
        id: 18,
        pertanyaan: "Tanda kode Morse internasional untuk huruf 'P' adalah ....",
        opsi_a: ".--. (titik garis garis titik)",
        opsi_b: "---. (garis garis garis titik)",
        opsi_c: ".-.. (titik garis titik titik)",
        opsi_d: "--.- (garis garis titik garis)",
        kunci: "A"
      },
      {
        id: 19,
        pertanyaan: "Kode Morse internasional yang digunakan untuk panggilan darurat bahaya adalah ....",
        opsi_a: "MAYDAY",
        opsi_b: "SOS (... --- ...)",
        opsi_c: "HELP",
        opsi_d: "EMERGENCY",
        kunci: "B"
      },
      {
        id: 20,
        pertanyaan: "Dalam pengiriman isyarat Semaphore, posisi bendera untuk menyampaikan huruf 'S' adalah ....",
        opsi_a: "Tangan kanan lurus ke bawah, tangan kiri ke atas",
        opsi_b: "Tangan kanan serong ke bawah, tangan kiri serong ke atas",
        opsi_c: "Tangan kanan mendatar ke samping kanan, tangan kiri serong ke bawah kiri",
        opsi_d: "Kedua tangan lurus ke samping",
        kunci: "C"
      },
      {
        id: 21,
        pertanyaan: "Arah mata angin Barat Laut pada kompas bidik navigasi menunjukkan sudut derajat ....",
        opsi_a: "45°",
        opsi_b: "135°",
        opsi_c: "225°",
        opsi_d: "315°",
        kunci: "D"
      },
      {
        id: 22,
        pertanyaan: "Jika sudut bidik kompas (Azimuth) suatu objek adalah 80°, maka sudut baliknya (Back Azimuth) adalah ....",
        opsi_a: "160°",
        opsi_b: "200°",
        opsi_c: "260°",
        opsi_d: "300°",
        kunci: "C"
      },
      {
        id: 23,
        pertanyaan: "Alat navigasi darat yang digunakan untuk membidik sasaran dan menentukan arah mata angin magnetik adalah ....",
        opsi_a: "Altimeter",
        opsi_b: "Kompas Prisma / Bidik",
        opsi_c: "Barometer",
        opsi_d: "Anemometer",
        kunci: "B"
      },
      {
        id: 24,
        pertanyaan: "Pertemuan akbar bagi anggota Pramuka Penegak dan Pandega dalam bentuk perkemahan besar tingkat nasional adalah ....",
        opsi_a: "Jambore Nasional",
        opsi_b: "Raimuna Nasional",
        opsi_c: "Lomba Tingkat (LT)",
        opsi_d: "Karang Pamitran",
        kunci: "B"
      },
      {
        id: 25,
        pertanyaan: "Badan kepengurusan yang dibentuk di Gugus Depan dari, oleh, dan untuk Pramuka Penegak dinamakan ....",
        opsi_a: "Dewan Galang",
        opsi_b: "Dewan Kerja Ranting",
        opsi_c: "Dewan Ambalan Penegak",
        opsi_d: "Majelis Pembimbing",
        kunci: "C"
      },
      {
        id: 26,
        pertanyaan: "Sandi kepramukaan yang menggunakan kotak-kotak bertingkat dengan tanda titik dinamakan ....",
        opsi_a: "Sandi Morse",
        opsi_b: "Sandi Kotak 1",
        opsi_c: "Sandi Rumput",
        opsi_d: "Sandi Angka",
        kunci: "B"
      },
      {
        id: 27,
        pertanyaan: "Penemu sistem sandi titik dan garis (Morse) yang digunakan di seluruh dunia adalah ....",
        opsi_a: "Samuel Finley Breese Morse",
        opsi_b: "Alexander Graham Bell",
        opsi_c: "Thomas Alva Edison",
        opsi_d: "Guglielmo Marconi",
        kunci: "A"
      },
      {
        id: 28,
        pertanyaan: "Upacara pembukaan latihan mingguan Ambalan Penegak ditandai dengan pembacaan ....",
        opsi_a: "UUD 1945",
        opsi_b: "Renungan Harian",
        opsi_c: "Sandi Ambalan dan Dasa Darma",
        opsi_d: "Janji Siswa Madrasah",
        kunci: "C"
      },
      {
        id: 29,
        pertanyaan: "Sikap luhur yang mencerminkan pengamalan butir kesepuluh Dasa Darma Pramuka adalah ....",
        opsi_a: "Rajin berolahraga dan hemat energi",
        opsi_b: "Suci dalam pikiran, perkataan, dan perbuatan",
        opsi_c: "Hemat, cermat, dan bersahaja",
        opsi_d: "Berani mengakui kesalahan diri",
        kunci: "B"
      },
      {
        id: 30,
        pertanyaan: "Ketua Majelis Pembimbing Gugus Depan (Kamabigus) di pangkalan MAN 4 Banjar dijabat oleh ....",
        opsi_a: "Pembina Pramuka Putra",
        opsi_b: "Wakamad Kesiswaan",
        opsi_c: "Kepala Madrasah Aliyah Negeri 4 Banjar",
        opsi_d: "Pelatih Utama Gudep",
        kunci: "C"
      }
    ]
  }
];

export function extractQuestionAndOptions(q) {
  let qText = q.pertanyaan || "";
  let optA = q.opsi_a || "";
  let optB = q.opsi_b || "";
  let optC = q.opsi_c || "";
  let optD = q.opsi_d || "";
  let key = (q.kunci || "").toUpperCase();

  // 0. Buang baris judul kategori/bab di akhir teks jika ikut terbawa (misal: "B. Organisasi Gerakan Pramuka (Soal 11–20)")
  qText = qText.replace(/(?:^|\n)\s*(?:Bagian\s+[IVX0-9A-D]+[\.\:\-\s]+|[A-D]\.\s+[^\n]*\(\s*Soal\s+\d+[^\n]*\))[^\n]*$/i, '').trim();

  // 1. Bersihkan kunci jawaban inline yang menempel di akhir teks soal jika ada
  const keyMatch = qText.match(/(?:[\n\r•\-\|]|\s+)(?:Kunci(?:\s+Jawaban)?|Jawaban|Ans)\s*[:=-]\s*[\(\[]?([A-Ea-e])[\)\]\.]?\s*$/i);
  if (keyMatch) {
    if (!key) key = keyMatch[1].toUpperCase();
    qText = qText.substring(0, keyMatch.index).trim();
  }

  // 2. Jika opsi masih kosong atau belum terpisah, ekstrak dari pertanyaan
  if (!optA || !optB) {
    const upperMatch = qText.match(/(?:^|[\n\r•\-\|]|\s+)[\(\[]?A[\.\)\]]\s+/);
    const aMatch = upperMatch || qText.match(/(?:^|[\n\r•\-\|]|\s+)[\(\[]?a[\.\)\]]\s+/);
    if (aMatch) {
      const aIdx = aMatch.index;
      const optionsPart = qText.substring(aIdx);
      qText = qText.substring(0, aIdx).replace(/[\s•\-\|]+$/, '').trim();

      const optPattern = upperMatch
        ? /(?:^|[\n\r•\-\|]|\s+)[\(\[]?([A-E])[\.\)\]]\s+([\s\S]*?)(?=(?:[\n\r•\-\|]|\s+)[\(\[]?[A-E][\.\)\]]\s+|$)/g
        : /(?:^|[\n\r•\-\|]|\s+)[\(\[]?([A-Ea-e])[\.\)\]]\s+([\s\S]*?)(?=(?:[\n\r•\-\|]|\s+)[\(\[]?[A-Ea-e][\.\)\]]\s+|$)/gi;
      const matches = [...optionsPart.matchAll(optPattern)];
      for (const m of matches) {
        const letter = m[1].toUpperCase();
        let val = m[2].replace(/[\s•\-\|]+$/, '').trim();
        val = val.replace(/(?:[\n\r•\-\|]|\s+)?(?:Kunci(?:\s+Jawaban)?|Jawaban|Ans)\s*[:=-]\s*[\(\[]?[A-Ea-e][\)\]\.]?\s*$/i, '').trim();
        if (letter === 'A' && !optA) optA = val;
        else if (letter === 'B' && !optB) optB = val;
        else if (letter === 'C' && !optC) optC = val;
        else if (letter === 'D' && !optD) optD = val;
      }
    }
  } else {
    // Jika opsi sudah ada, pastikan teks pertanyaan bersih dari opsi yang menempel
    const aMatch = qText.match(/(?:^|[\n\r•\-\|]|\s+)[\(\[]?A[\.\)\]]\s+/) || qText.match(/(?:^|[\n\r•\-\|]|\s+)[\(\[]?a[\.\)\]]\s+/);
    if (aMatch && aMatch.index > 0) {
      qText = qText.substring(0, aMatch.index).replace(/[\s•\-\|]+$/, '').trim();
    }
  }

  // 3. Pastikan opsi bersih dari teks kunci jawaban yang mungkin menempel
  if (optD) {
    optD = optD.replace(/(?:[\n\r•\-\|]|\s+)?(?:Kunci(?:\s+Jawaban)?|Jawaban|Ans)\s*[:=-]\s*[\(\[]?[A-Ea-e][\)\]\.]?\s*$/i, '').trim();
  }

  return {
    id: q.id,
    pertanyaan: qText,
    opsi_a: optA,
    opsi_b: optB,
    opsi_c: optC,
    opsi_d: optD,
    kunci: key || "A"
  };
}

export function parseExamText(rawText) {
  if (!rawText) return { questions: [], meta: {} };

  let text = rawText.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  const meta = {
    judul: "Kuis Penilaian Kepramukaan",
    mapel: "Pramuka Penegak",
    tingkat: "Penegak Bantara",
    durasi: 60
  };

  const titleMatch = text.match(/^(?:Judul|Ujian|Kuis|Asesmen)\s*[:=-]\s*([^\n]+)/im);
  if (titleMatch) meta.judul = titleMatch[1].trim();

  // Pisahkan Kunci Jawaban di akhir dokumen jika ada (mendukung multi-baris, satu baris, dan tabel multi-kolom)
  const separateKeys = {};
  const keyHeaderLineRegex = /^[ \t]*(?:[=\-*#|]+[ \t]*)?(?:KUNCI\s+JAWABAN|KUNCI\s+SOAL|DAFTAR\s+KUNCI|KUNCI[ \t]*[:=-])([^\n]*)/gim;
  const headerMatches = [...text.matchAll(keyHeaderLineRegex)];
  let mainText = text;

  if (headerMatches.length > 0) {
    const lastMatch = headerMatches[headerMatches.length - 1];
    const headerEnd = lastMatch.index + lastMatch[0].length;
    const headerTail = (lastMatch[1] || "").trim();
    const bodyBlock = text.slice(headerEnd).replace(/^\n/, "").trim();
    const isExplicitBlockTitle = /(?:KUNCI\s+JAWABAN|KUNCI\s+SOAL|DAFTAR\s+KUNCI)/i.test(lastMatch[0]);
    const hasNumberedHeaderKeys = /\d+[ \t.:=\)-]+[\(\[]?[A-Ea-e](?:[\)\]\.\s,;\|]|$)/i.test(headerTail);
    const hasMultiLettersHeader = /(?:\b[A-Ea-e]\b[ \t,;]+){2,}[A-Ea-e]\b/i.test(headerTail);
    const bodyLooksLikeQuestions = /(?:^|\n)[ \t]*[\(\[]?[AB][\.\)\]][ \t]+/i.test(bodyBlock);

    const isDocKeyBlock = !bodyLooksLikeQuestions && (
      (isExplicitBlockTitle && (bodyBlock.length > 0 || hasNumberedHeaderKeys || hasMultiLettersHeader)) ||
      (bodyBlock.length > 0 && !/^[A-Ea-e]$/i.test(headerTail)) ||
      hasNumberedHeaderKeys ||
      hasMultiLettersHeader
    );

    if (isDocKeyBlock) {
      const keyBlock = (hasNumberedHeaderKeys || hasMultiLettersHeader
        ? `${headerTail}\n${bodyBlock}`
        : bodyBlock).trim();
      mainText = text.substring(0, lastMatch.index).trim();

      if (keyBlock) {
        // 1. Format utama: '1. A', '1 - A', '1: A', '1) A', '1 A', '1. (A)' pada baris yang sama (anti-lintas baris!)
        const keyItemMatches1 = keyBlock.matchAll(/(?:^|[\s,\n|;\t])(\d{1,3})[ \t.:=\)-]+[\(\[]?([A-Ea-e])[\)\]\.]?(?=[\s,\n|;\t]|$)/gi);
        for (const km of keyItemMatches1) {
          separateKeys[parseInt(km[1], 10)] = km[2].toUpperCase();
        }

        // 2. Format terbalik ('A 1', 'B. 29'): HANYA dijalankan jika format nomor-huruf tidak ditemukan!
        if (Object.keys(separateKeys).length === 0) {
          const keyItemMatches2 = keyBlock.matchAll(/(?:^|[\s,\n|;\t])[\(\[]?([A-Ea-e])[\)\]]?[ \t.:=\)-]+(\d{1,3})(?=[\s,\n|;\t\.]|$)/gi);
          for (const km of keyItemMatches2) {
            separateKeys[parseInt(km[2], 10)] = km[1].toUpperCase();
          }
        }

        // 3. Format huruf berurutan jika tanpa nomor ('A, B, C, D...')
        if (Object.keys(separateKeys).length === 0) {
          const letters = keyBlock.match(/\b([A-Ea-e])\b/g);
          if (letters) {
            letters.forEach((l, idx) => {
              separateKeys[idx + 1] = l.toUpperCase();
            });
          }
        }
      }
    }
  }

  // Bersihkan baris heading kategori/bagian agar tidak menimpa opsi soal sebelumnya
  mainText = mainText.replace(/^[ \t]*(?:Bagian\s+[IVX0-9A-D]+[\.\:\-\s]+|[A-D]\.\s+[^\n]*\(\s*Soal\s+\d+[^\n]*\))[^\n]*$/gim, '');

  // Pisahkan butir soal dan gabungkan kembali sub-daftar bernomor di dalam batang soal jika belum memiliki opsi
  const rawSplit = mainText.split(/(?:^|\n)\s*(?:Soal\s+|No\.?\s*)?(\d+)[\.\)\:\-]\s+/i);
  const groupedBlocks = [];
  for (let i = 1; i < rawSplit.length; i += 2) {
    const num = parseInt(rawSplit[i], 10);
    const block = (rawSplit[i + 1] || "").trim();
    const prev = groupedBlocks[groupedBlocks.length - 1];
    const prevHasOptions = prev && /(?:^|[\n\r•\-\|]|\s+)[\(\[]?[AB][\.\)\]]\s+/i.test(prev.block);
    if (prev && !prevHasOptions) {
      prev.block += `\n${num}. ${block}`;
    } else {
      groupedBlocks.push({ num, block });
    }
  }

  const questions = groupedBlocks.map(({ num, block }, idx) => {
    // Cek kunci inline ketat (wajib memakai tanda pemisah :, =, atau -)
    let inlineKey = "";
    const inlineKeyMatch = block.match(/(?:^|\n|\s)(?:Kunci(?:\s+Jawaban)?|Jawaban|Ans)\s*[:=-]\s*[\(\[]?([A-Ea-e])[\)\]\.]?(?=\s|$)/i);
    if (inlineKeyMatch) {
      inlineKey = inlineKeyMatch[1].toUpperCase();
    }

    const qId = num || (idx + 1);
    const key = separateKeys[qId] || separateKeys[idx + 1] || inlineKey || "A";

    return extractQuestionAndOptions({
      id: qId,
      pertanyaan: block,
      opsi_a: "",
      opsi_b: "",
      opsi_c: "",
      opsi_d: "",
      kunci: key
    });
  });

  return { meta, questions };
}

function mergeExamObjects(base, override) {
  if (!base) return override;
  if (!override) return base;
  return {
    ...base,
    ...override,
    judul: override.judul || base.judul,
    mapel: override.mapel || base.mapel,
    tingkat: override.tingkat || base.tingkat,
    durasi: override.durasi || base.durasi || 60,
    questions: (Array.isArray(override.questions) && override.questions.length > 0)
      ? override.questions
      : base.questions
  };
}

export async function saveExam(examData) {
  const docId = examData.id || `exam_${Date.now()}`;
  const nowIso = new Date().toISOString();
  const payload = {
    ...examData,
    id: docId,
    updatedAt: nowIso
  };

  // 1. Simpan selalu ke LocalStorage terlebih dahulu (INSTAN & 100% SUKSES)
  try {
    const custom = JSON.parse(localStorage.getItem("pramuka_custom_exams") || "[]");
    const idx = custom.findIndex(e => e.id === docId);
    if (idx >= 0) custom[idx] = payload;
    else custom.push(payload);
    localStorage.setItem("pramuka_custom_exams", JSON.stringify(custom));
    console.log("✓ Soal ujian berhasil tersimpan di penyimpanan lokal:", docId);
  } catch (lsErr) {
    console.warn("Gagal simpan ke localStorage:", lsErr);
  }

  // 2. Sinkronisasi ke Cloud Firestore (awaited dengan timeout ketat 6 detik)
  try {
    const docRef = doc(db, "exams", docId);
    await fsTimeout(setDoc(docRef, { ...payload, timestamp: serverTimestamp() }, { merge: true }), 6000);
    console.log("✓ Soal ujian berhasil disinkronkan ke Cloud Firestore!");
  } catch (fsErr) {
    console.warn("Sinkronisasi Cloud Firestore dilewati (offline / timeout), soal tetap tersimpan aman di aplikasi:", fsErr.message);
  }

  return payload;
}

export async function updateExamDuration(examId, durationMinutes) {
  const dur = parseInt(durationMinutes, 10);
  if (isNaN(dur) || dur < 1) throw new Error("Durasi ujian tidak valid");

  const nowIso = new Date().toISOString();
  let fullExamPayload = { id: examId, durasi: dur, updatedAt: nowIso };

  // 1. Simpan ke LocalStorage dan pastikan metadata default ikut tersimpan jika ada
  try {
    const custom = JSON.parse(localStorage.getItem("pramuka_custom_exams") || "[]");
    const idx = custom.findIndex(e => e.id === examId);
    const def = DEFAULT_PRAMUKA_EXAMS.find(e => e.id === examId);
    if (idx >= 0) {
      custom[idx] = mergeExamObjects(def, { ...custom[idx], durasi: dur, updatedAt: nowIso });
      fullExamPayload = custom[idx];
      localStorage.setItem("pramuka_custom_exams", JSON.stringify(custom));
    } else if (def) {
      fullExamPayload = { ...def, durasi: dur, updatedAt: nowIso };
      custom.push(fullExamPayload);
      localStorage.setItem("pramuka_custom_exams", JSON.stringify(custom));
    }
  } catch (e) {
    console.warn("Gagal update durasi di localStorage:", e);
  }

  // 2. Sinkronisasi ke Cloud Firestore
  try {
    const docRef = doc(db, "exams", examId);
    await fsTimeout(setDoc(docRef, { ...fullExamPayload, timestamp: serverTimestamp() }, { merge: true }), 6000);
    console.log(`✓ Durasi ujian ${examId} berhasil diperbarui di Firestore: ${dur} menit`);
  } catch (fsErr) {
    console.warn("Gagal update durasi di Firestore:", fsErr);
  }

  return dur;
}

export async function getExams() {
  let custom = [];
  try {
    custom = JSON.parse(localStorage.getItem("pramuka_custom_exams") || "[]");
  } catch (e) {}

  let result = [...DEFAULT_PRAMUKA_EXAMS];
  custom.forEach(item => {
    const idx = result.findIndex(m => m.id === item.id);
    if (idx >= 0) result[idx] = mergeExamObjects(result[idx], item);
    else result.push(item);
  });

  // Ambil update dari Firestore (timeout 6 detik agar stabil pada jaringan seluler)
  try {
    const snap = await fsTimeout(getDocs(collection(db, "exams")), 6000);
    if (snap && !snap.empty) {
      const list = snap.docs.map(d => ({ id: d.id, ...d.data() }));
      list.forEach(item => {
        const idx = result.findIndex(m => m.id === item.id);
        if (idx >= 0) result[idx] = mergeExamObjects(result[idx], item);
        else result.push(item);
      });
    }
  } catch (e) {
    // Offline / timeout
  }

  // Hapus paket soal bawaan lama (exam_sku_bantara & exam_sandi_navigasi) agar hanya menyisakan soal yang dibuat pelatih
  const legacyIds = ["exam_sku_bantara", "exam_sandi_navigasi"];
  result = result.filter(e => !legacyIds.includes(e.id));

  return result;
}

export async function saveExamResult(resultData) {
  const resId = `result_${resultData.examId}_${resultData.username}`;
  const nowIso = resultData.completedAt || new Date().toISOString();
  const payload = {
    ...resultData,
    resId,
    completedAt: nowIso
  };

  // 1. Simpan ke cache lokal aman (tandai belum tersinkron cloud sampai berhasil ditulis)
  const localRecord = { ...payload, _cloudSynced: false };
  const allRes = safeLocalGet("pramuka_exam_results", {});
  allRes[resId] = localRecord;
  safeLocalSet("pramuka_exam_results", allRes);

  // 2. Simpan ke Cloud Firestore dengan 1x retry otomatis (timeout 10 detik) agar tidak gagal diam-diam di jaringan HP lambat
  let cloudSynced = false;
  let syncError = null;
  const docRef = doc(db, "exam_results", resId);
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      await fsTimeout(setDoc(docRef, { ...payload, timestamp: serverTimestamp() }, { merge: true }), 10000);
      cloudSynced = true;
      syncError = null;
      break;
    } catch (e) {
      syncError = e.message;
      console.warn(`Percobaan #${attempt} simpan exam_result ke Firestore gagal:`, e.message);
    }
  }

  if (cloudSynced) {
    const updatedRes = safeLocalGet("pramuka_exam_results", {});
    updatedRes[resId] = { ...payload, _cloudSynced: true, _inFirestore: true };
    safeLocalSet("pramuka_exam_results", updatedRes);
  }

  // 3. Otomatis sinkronkan nilai ujian ini ke Nilai Akhir rapor siswa (ambil data absen terbaru dari Firestore agar tidak menimpa absen!)
  try {
    const quizScore = Number(resultData.score);
    const localGrades = safeLocalGet("pramuka_local_grades", {});
    let existing = localGrades[`grade_${resultData.username}`] || {};
    try {
      const gSnap = await fsTimeout(getDoc(doc(db, "grades", `grade_${resultData.username}`)), 6000);
      if (gSnap && gSnap.exists()) {
        existing = { ...existing, ...gSnap.data() };
      }
    } catch (_) {}
    const attRaw = (existing.kehadiranManual !== undefined && existing.kehadiranManual !== null && existing.kehadiranManual !== "")
      ? existing.kehadiranManual
      : existing.kehadiran;
    const attVal = (attRaw !== undefined && attRaw !== null && attRaw !== "") ? Number(attRaw) : null;
    const { finalScore, predikat } = computeFinalGrade(attVal, quizScore);

    await saveStudentGrade({
      username: resultData.username,
      name: resultData.name,
      kelas: resultData.kelas,
      gender: resultData.gender || "L",
      examId: resultData.examId,
      examTitle: resultData.examTitle,
      kehadiran: existing.kehadiran ?? null,
      kehadiranManual: existing.kehadiranManual ?? null,
      nilaiKuis: quizScore,
      finalScore: finalScore !== "-" ? Number(finalScore) : 0,
      predikat: predikat !== "-" ? predikat : "D",
      bobotConfig: "60% Absen + 40% Kuis",
      catatan: isAutoGeneratedRaporNote(existing.catatan)
        ? generateRaporNote({ kehadiran: attVal, nilaiKuis: quizScore, finalScore: finalScore !== "-" ? Number(finalScore) : 0, predikat })
        : existing.catatan
    });
  } catch (err) {
    console.warn("Gagal auto-update rapor:", err);
  }

  return { ...payload, _cloudSynced: cloudSynced, _inFirestore: cloudSynced, _syncError: syncError };
}

export async function syncAllGradesFromExam(examId) {
  const allResults = await getExamResults();
  const existingGrades = await getAllGrades();
  const useAllExams = !examId || examId === "ALL_BEST";
  const targetResults = useAllExams ? allResults : allResults.filter(r => r.examId === examId);
  const bestByUser = new Map();

  for (const res of targetResults) {
    if (!res || !res.username) continue;
    const hasAns = !!(res.answers && Object.keys(res.answers).length > 0);
    const prev = bestByUser.get(res.username);
    if (!prev) {
      bestByUser.set(res.username, res);
      continue;
    }
    const prevHasAns = !!(prev.answers && Object.keys(prev.answers).length > 0);
    if ((hasAns && !prevHasAns) || (hasAns === prevHasAns && Number(res.score || 0) > Number(prev.score || 0))) {
      bestByUser.set(res.username, res);
    }
  }

  const synced = {};
  const tasks = [];

  for (const res of bestByUser.values()) {
    const scoreVal = Number(res.score || 0);
    const hasAns = !!(res.answers && Object.keys(res.answers).length > 0);
    const existing = existingGrades[`grade_${res.username}`] || {};
    if (!hasAns && existing.nilaiKuis !== null && existing.nilaiKuis !== undefined && Number(existing.nilaiKuis) > 0) {
      continue;
    }
    const attRaw = (existing.kehadiranManual !== undefined && existing.kehadiranManual !== null && existing.kehadiranManual !== "")
      ? existing.kehadiranManual
      : existing.kehadiran;
    const attVal = (attRaw !== undefined && attRaw !== null && attRaw !== "") ? Number(attRaw) : null;
    const { finalScore, predikat } = computeFinalGrade(attVal, scoreVal);
    const payload = {
      username: res.username,
      name: res.name,
      kelas: res.kelas,
      gender: res.gender || "L",
      examId: res.examId,
      examTitle: res.examTitle,
      kehadiran: existing.kehadiran ?? null,
      kehadiranManual: existing.kehadiranManual ?? null,
      nilaiKuis: scoreVal,
      finalScore: finalScore,
      predikat: predikat,
      bobotConfig: "60% Absen + 40% Kuis",
      catatan: isAutoGeneratedRaporNote(existing.catatan)
        ? generateRaporNote({ kehadiran: attVal, nilaiKuis: scoreVal, finalScore, predikat })
        : existing.catatan
    };
    synced[res.username] = payload;
    tasks.push(() => saveStudentGrade(payload));
  }

  // Simpan secara paralel bertahap agar tidak memblokir UI meski banyak siswa
  for (let i = 0; i < tasks.length; i += 10) {
    await Promise.allSettled(tasks.slice(i, i + 10).map(fn => fn()));
  }
  return synced;
}

export async function saveAndRegradeExam(examObj) {
  const savedExam = await saveExam(examObj);

  const allResults = await getExamResults();
  const targetResults = allResults.filter(r => r.examId === savedExam.id);
  const allGrades = await getAllGrades();
  const questions = savedExam.questions || [];
  const totalQ = questions.length;
  let updatedCount = 0;

  for (const res of targetResults) {
    const answers = res.answers || {};
    if (!totalQ || Object.keys(answers).length === 0) continue;

    let correct = 0;
    questions.forEach((q, idx) => {
      const parsedQ = extractQuestionAndOptions(q);
      const qid = parsedQ.id || (idx + 1);
      const studentAns = (answers[qid] || "").toUpperCase();
      const keyAns = (parsedQ.kunci || "").toUpperCase();
      if (studentAns === keyAns) correct++;
    });

    const newScore = Math.round((correct / totalQ) * 100);
    const updatedRes = {
      ...res,
      examTitle: savedExam.judul || res.examTitle,
      score: newScore,
      correctCount: correct,
      totalQuestions: totalQ
    };

    const resId = res.resId || `result_${res.examId}_${res.username}`;
    try {
      const localRes = JSON.parse(localStorage.getItem("pramuka_exam_results") || "{}");
      localRes[resId] = updatedRes;
      localStorage.setItem("pramuka_exam_results", JSON.stringify(localRes));
    } catch (_) {}

    try {
      await fsTimeout(setDoc(doc(db, "exam_results", resId), { ...updatedRes, timestamp: serverTimestamp() }, { merge: true }), 6000);
    } catch (e) {
      console.warn("Gagal sinkronisasi regrade exam_result ke Firestore:", e.message);
    }

    const existingGrade = allGrades[`grade_${res.username}`];
    if (!existingGrade || existingGrade.examId === savedExam.id) {
      const attRaw = existingGrade && existingGrade.kehadiranManual !== undefined && existingGrade.kehadiranManual !== null && existingGrade.kehadiranManual !== ""
        ? existingGrade.kehadiranManual
        : (existingGrade ? existingGrade.kehadiran : null);
      const attVal = attRaw !== undefined && attRaw !== null && attRaw !== "" ? Number(attRaw) : null;
      const { finalScore, predikat } = computeFinalGrade(attVal, newScore);
      await saveStudentGrade({
        username: res.username,
        name: res.name,
        kelas: res.kelas,
        gender: res.gender || "L",
        examId: savedExam.id,
        examTitle: savedExam.judul || res.examTitle,
        kehadiran: existingGrade ? existingGrade.kehadiran : null,
        kehadiranManual: existingGrade ? existingGrade.kehadiranManual : null,
        nilaiKuis: newScore,
        finalScore,
        predikat,
        catatan: isAutoGeneratedRaporNote(existingGrade?.catatan)
          ? generateRaporNote({ kehadiran: attVal, nilaiKuis: newScore, finalScore, predikat })
          : existingGrade.catatan
      });
    }

    updatedCount++;
  }

  return { exam: savedExam, regradedCount: updatedCount };
}

export async function getExamResults() {
  let localList = [];
  try {
    const allRes = JSON.parse(localStorage.getItem("pramuka_exam_results") || "{}");
    localList = Object.values(allRes);
  } catch (e) {}

  try {
    const snap = await fsTimeout(getDocs(collection(db, "exam_results")), 8000);
    if (snap) {
      const fsList = snap.empty ? [] : snap.docs.map(d => ({ id: d.id, ...d.data(), _inFirestore: true, _cloudSynced: true }));
      const fsKeys = new Set(fsList.map(f => f.resId || f.id));

      // Pulihkan otomatis: jika pengguna login saat ini punya hasil CBT tersimpan di browser/HP ini yang belum masuk ke Firestore, unggah otomatis sekarang!
      const curUser = getCurrentUser();
      if (curUser && curUser.username) {
        const pendingMine = localList.filter(m =>
          m &&
          m.username === curUser.username &&
          m.examId &&
          !fsKeys.has(m.resId || `result_${m.examId}_${m.username}`)
        );
        for (const pending of pendingMine) {
          try {
            const uploaded = await saveExamResult(pending);
            if (uploaded && uploaded._cloudSynced) {
              const key = uploaded.resId || `result_${uploaded.examId}_${uploaded.username}`;
              fsKeys.add(key);
              fsList.push({ ...uploaded, id: key, _inFirestore: true, _cloudSynced: true });
            }
          } catch (_) {}
        }
      }

      const merged = localList.map(m => {
        const key = m.resId || m.id || (m.examId && m.username ? `result_${m.examId}_${m.username}` : "");
        return { ...m, _inFirestore: fsKeys.has(key) };
      });
      fsList.forEach(f => {
        const key = f.resId || f.id;
        const idx = merged.findIndex(m => (m.resId || m.id) === key);
        if (idx >= 0) merged[idx] = { ...merged[idx], ...f, _inFirestore: true, _cloudSynced: true };
        else merged.push(f);
      });

      // Sinkronkan balik data terbaru dari Firestore ke localStorage agar skor koreksi langsung terlihat
      try {
        const localObj = JSON.parse(localStorage.getItem("pramuka_exam_results") || "{}");
        fsList.forEach(f => {
          const key = f.resId || `result_${f.examId}_${f.username}`;
          localObj[key] = { ...f, _inFirestore: true, _cloudSynced: true };
        });
        localStorage.setItem("pramuka_exam_results", JSON.stringify(localObj));
      } catch (_) {}

      return merged;
    }
  } catch (e) {
    // Offline / timeout
  }

  return localList;
}

// --------------------------------------------------------------------------
// 5C. REMEDIAL & ACC UJIAN ULANG PELATIH (STYLE PKBM MANDIRI)
// --------------------------------------------------------------------------
export async function requestRemedial(reqData) {
  const reqId = `rem_${reqData.examId}_${reqData.username}`;
  const nowIso = new Date().toISOString();
  const payload = {
    ...reqData,
    id: reqId,
    status: "pending", // pending, approved, rejected
    requestedAt: nowIso
  };

  const allReq = safeLocalGet("pramuka_remedial_requests", {});
  allReq[reqId] = payload;
  safeLocalSet("pramuka_remedial_requests", allReq);

  try {
    const docRef = doc(db, "remedial_requests", reqId);
    await fsTimeout(setDoc(docRef, { ...payload, timestamp: serverTimestamp() }, { merge: true }), 6000);
  } catch (e) {
    console.warn("Firestore remedial offline:", e.message);
  }

  return payload;
}

export async function getAllRemedialRequests() {
  let localList = Object.values(safeLocalGet("pramuka_remedial_requests", {}));

  try {
    const snap = await fsTimeout(getDocs(collection(db, "remedial_requests")), 6000);
    if (snap && !snap.empty) {
      const fsList = snap.docs.map(d => ({ id: d.id, ...d.data() }));
      return mergeListWithFs(localList, fsList, item => item.id, "pramuka_remedial_requests", true);
    }
  } catch (e) {
    // Offline / timeout
  }

  return localList;
}

export async function approveRemedialRequest(reqId, trainerName) {
  const nowIso = new Date().toISOString();
  const updateData = {
    status: "approved",
    approvedBy: trainerName,
    approvedAt: nowIso
  };

  const allReq = safeLocalGet("pramuka_remedial_requests", {});
  if (allReq[reqId]) {
    allReq[reqId] = { ...allReq[reqId], ...updateData };
    safeLocalSet("pramuka_remedial_requests", allReq);
  }

  try {
    const docRef = doc(db, "remedial_requests", reqId);
    await fsTimeout(setDoc(docRef, { ...updateData, updatedAt: serverTimestamp() }, { merge: true }), 6000);
  } catch (e) {}

  return true;
}

export async function rejectRemedialRequest(reqId, trainerName, note = "") {
  const nowIso = new Date().toISOString();
  const updateData = {
    status: "rejected",
    rejectedBy: trainerName,
    rejectionNote: note || "Nilai sudah mencukupi batas kelulusan.",
    rejectedAt: nowIso
  };

  const allReq = safeLocalGet("pramuka_remedial_requests", {});
  if (allReq[reqId]) {
    allReq[reqId] = { ...allReq[reqId], ...updateData };
    safeLocalSet("pramuka_remedial_requests", allReq);
  }

  try {
    const docRef = doc(db, "remedial_requests", reqId);
    await fsTimeout(setDoc(docRef, { ...updateData, updatedAt: serverTimestamp() }, { merge: true }), 6000);
  } catch (e) {}

  return true;
}

export async function getStudentRemedialStatus(examId, username) {
  const reqId = `rem_${examId}_${username}`;

  // Prioritaskan Cloud Firestore agar ACC/Tolak oleh pelatih langsung diterima di perangkat siswa!
  try {
    const dSnap = await fsTimeout(getDoc(doc(db, "remedial_requests", reqId)), 6000);
    if (dSnap && dSnap.exists()) {
      const data = dSnap.data();
      const allReq = safeLocalGet("pramuka_remedial_requests", {});
      allReq[reqId] = data;
      safeLocalSet("pramuka_remedial_requests", allReq);
      return data;
    }
  } catch (e) {}

  const allReq = safeLocalGet("pramuka_remedial_requests", {});
  return allReq[reqId] || null;
}

export async function saveStudentGrade(gradeData) {
  const docId = `grade_${gradeData.username}`;
  const localGrades = safeLocalGet("pramuka_local_grades", {});
  const payload = {
    ...(localGrades[docId] || {}),
    ...gradeData,
    updatedAt: new Date().toISOString()
  };

  localGrades[docId] = payload;
  safeLocalSet("pramuka_local_grades", localGrades);

  try {
    const docRef = doc(db, "grades", docId);
    await fsTimeout(setDoc(docRef, { ...payload, timestamp: serverTimestamp() }, { merge: true }), 6000);
  } catch (e) {
    console.warn("Firestore grade save fallback ke lokal:", e.message);
  }

  return payload;
}

/**
 * Menyimpan seluruh nilai siswa secara atomik ke Cloud Firestore dalam batch (maks 450 per commit)
 * agar 113 siswa tersimpan cepat tanpa rate-limit dan melaporkan status sinkronisasi cloud dengan jujur.
 */
export async function saveStudentGradesBatch(gradePayloads = []) {
  const list = Array.isArray(gradePayloads) ? gradePayloads.filter(g => g && g.username) : [];
  if (list.length === 0) {
    return { savedCount: 0, cloudSynced: true, payloads: [] };
  }

  const nowIso = new Date().toISOString();
  const localGrades = safeLocalGet("pramuka_local_grades", {});
  const resolvedPayloads = list.map(g => {
    const docId = `grade_${g.username}`;
    const merged = {
      ...(localGrades[docId] || {}),
      ...g,
      updatedAt: nowIso
    };
    localGrades[docId] = merged;
    return merged;
  });

  safeLocalSet("pramuka_local_grades", localGrades);

  try {
    const CHUNK_SIZE = 450;
    for (let i = 0; i < resolvedPayloads.length; i += CHUNK_SIZE) {
      const chunk = resolvedPayloads.slice(i, i + CHUNK_SIZE);
      const batch = writeBatch(db);
      chunk.forEach(item => {
        const docRef = doc(db, "grades", `grade_${item.username}`);
        batch.set(docRef, { ...item, timestamp: serverTimestamp() }, { merge: true });
      });
      await fsTimeout(batch.commit(), 15000);
    }
    return { savedCount: resolvedPayloads.length, cloudSynced: true, payloads: resolvedPayloads };
  } catch (e) {
    console.warn("Batch simpan nilai ke Firestore gagal:", e.message);
    return { savedCount: resolvedPayloads.length, cloudSynced: false, error: e.message, payloads: resolvedPayloads };
  }
}

export async function getAllGrades() {
  const map = { ...safeLocalGet("pramuka_local_grades", {}) };

  try {
    const snap = await fsTimeout(getDocs(collection(db, "grades")), 6000);
    if (snap && !snap.empty) {
      snap.docs.forEach(d => {
        map[d.id] = { id: d.id, ...d.data() };
      });
      safeLocalSet("pramuka_local_grades", map);
    }
  } catch (e) {
    console.warn("Gagal memuat nilai dari Firebase, membaca cache lokal:", e.message);
  }
  return map;
}

// --------------------------------------------------------------------------
// 6. UI HELPERS & LIVE CLOCK
// --------------------------------------------------------------------------
export function startLiveClock(elementId) {
  const el = document.getElementById(elementId);
  if (!el) return;

  if (el._liveClockTimer) {
    clearInterval(el._liveClockTimer);
  }

  function update() {
    const now = new Date();
    // Offset WITA (UTC+8)
    const options = { 
      timeZone: "Asia/Makassar", 
      hour12: false, 
      hour: "2-digit", 
      minute: "2-digit", 
      second: "2-digit" 
    };
    const timeStr = new Intl.DateTimeFormat("id-ID", options).format(now);
    el.textContent = timeStr + (elementId.includes("topbar") ? " WITA" : "");
  }

  update();
  el._liveClockTimer = setInterval(update, 1000);
}

export function renderTopbar(activeTab = "beranda") {
  const topbar = document.getElementById("mainTopbar");
  if (!topbar) return;

  const user = getCurrentUser();
  const safeName = user && user.name ? String(user.name).trim() : "Peserta";
  const initials = safeName ? safeName.split(/\s+/).slice(0, 2).map(p => p[0] || "").join("").toUpperCase() || "P" : "P";

  topbar.innerHTML = `
    <a href="index.html" class="brand" title="Beranda Pramuka MAN 4 Banjar">
      <div class="brand-mark">
        <img src="assets/icons/logo_man4banjar.png" alt="Logo MAN 4 Banjar" style="height:38px; width:auto; max-height:38px; object-fit:contain; display:block;">
        <img src="assets/icons/logo_pramuka_man4banjar.png" alt="Logo Pramuka MAN 4 Banjar" style="height:38px; width:38px; object-fit:contain; display:block; border-radius:50%;">
      </div>
      <div class="brand-text">
        <span class="brand-title">PRAMUKA MAN 4 BANJAR</span>
        <span class="brand-subtitle">GUDEP 01.095 - 01.096 &bull; CLOUD FIREBASE</span>
      </div>
    </a>

    <div class="topbar-right">
      <div class="header-clock" id="topbarClockWidget">
        <span class="pulse-indicator"></span>
        <span id="topbarTimeText">--:--:-- WITA</span>
      </div>

      ${user ? `
        <nav class="topnav">
          <a href="index.html" class="${activeTab === 'beranda' ? 'active' : ''}">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m3 9 9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><polyline points="9 22 9 12 15 12 15 22"/></svg>
            <span>Beranda</span>
          </a>

          <a href="classroom.html" class="${activeTab === 'classroom' ? 'active' : ''}">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5a2.5 2.5 0 0 1-2.5-2.5Z"/><path d="M6 6h10M6 10h10"/></svg>
            <span>Classroom</span>
          </a>

          <a href="ujian.html" class="${activeTab === 'ujian' ? 'active' : ''}" title="Ujian CBT & Kuis Mandiri">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 11l3 3L22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/></svg>
            <span>Kuis CBT</span>
          </a>

          <a href="attendance.html" class="${activeTab === 'attendance' ? 'active' : ''}">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2a8 8 0 0 0-8 8c0 5.25 8 12 8 12s8-6.75 8-12a8 8 0 0 0-8-8z"/><circle cx="12" cy="10" r="3"/></svg>
            <span>Presensi</span>
          </a>

          ${['admin', 'pembina', 'pelatih'].includes(user.role) ? `
            <a href="grading.html" class="${activeTab === 'grading' ? 'active' : ''}">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 11l3 3L22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/></svg>
              <span>Nilai Akhir</span>
            </a>

            <a href="tarikan_data.html" class="${activeTab === 'tarikan_data' ? 'active' : ''}">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>
              <span>Tarikan Data</span>
            </a>
          ` : ''}

          <div class="user-profile-pill">
            <div class="user-avatar" title="${user.name}">${initials}</div>
            <div class="user-info-text">
              <span class="user-info-name">${user.name}</span>
              <span class="user-info-role">${user.role === 'siswa' ? 'Siswa ' + (user.kelas || '') : user.role.toUpperCase()}</span>
            </div>
          </div>

          <button id="logoutBtn" class="btn btn-outline-danger" style="padding: 6px 12px; font-size: 12px; margin-left: 4px;" title="Keluar">
            Keluar
          </button>
        </nav>
      ` : ''}
    </div>
  `;

  startLiveClock("topbarTimeText");

  const logoutBtn = document.getElementById("logoutBtn");
  if (logoutBtn) {
    logoutBtn.onclick = logout;
  }
}

