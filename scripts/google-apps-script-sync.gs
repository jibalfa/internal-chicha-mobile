/**
 * ============================================================================
 * GOOGLE APPS SCRIPT — AUTO-SYNC SISTEM INTERNAL CHICHA MOBILE
 * ============================================================================
 * Cara Pasang (2 Menit):
 * 1. Buka Google Spreadsheet Anda -> klik menu "Extensions" -> "Apps Script".
 * 2. Hapus kode bawaan, tempel seluruh isi file ini, lalu klik Save (Ctrl+S).
 * 3. Ganti nilai SYNC_SECRET di bawah (HARUS SAMA PERSIS dengan GOOGLE_SHEETS_SYNC_SECRET di .env VPS Sumopod),
 *    atau jalankan fungsi setupSyncSecret() setelah mengisi properti skrip.
 * 4. Klik "Deploy" -> "New deployment":
 *    - Type: "Web app"
 *    - Description: "ChiCha Mobile Sync v1"
 *    - Execute as: "Me" (akun pemilik spreadsheet)
 *    - Who has access: "Anyone" (Siapa saja — aman karena request divalidasi dengan SYNC_SECRET)
 * 5. Salin Web App URL (.../exec) dan masukkan ke .env VPS Sumopod sebagai GOOGLE_SHEETS_WEBHOOK_URL.
 *
 * CATATAN KEAMANAN RUMUS:
 * Skrip ini HANYA menulis ke sel input mentah (kolom C, D, E, F, M, O, Q di baris 9..39
 * serta kolom omzet servis teknisi di baris 44..74). Seluruh rumus di kolom G, H, I, J, K, L,
 * N, P, R, S, T, blok Jasa Teknisi, Bagian Chicha, KPI, dan Progres Bulanan TIDAK PERNAH ditimpa.
 */

var DEFAULT_SYNC_SECRET = "GANTI_DENGAN_SECRET_YANG_SAMA_DENGAN_ENV_VPS";

function getExpectedSecret_() {
  var prop = PropertiesService.getScriptProperties().getProperty("SYNC_SECRET");
  return (prop && prop.trim()) ? prop.trim() : DEFAULT_SYNC_SECRET;
}

function doGet() {
  return ContentService
    .createTextOutput(JSON.stringify({ ok: true, service: "ChiCha Mobile Sheet Sync", status: "ready" }))
    .setMimeType(ContentService.MimeType.JSON);
}

function doPost(e) {
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);

  try {
    if (!e || !e.postData || !e.postData.contents) {
      return jsonResponse_({ ok: false, error: "Payload POST kosong" });
    }

    var payload = JSON.parse(e.postData.contents);
    var expectedSecret = getExpectedSecret_();

    if (!payload.secret || String(payload.secret).trim() !== expectedSecret) {
      return jsonResponse_({ ok: false, error: "Unauthorized: SYNC_SECRET tidak cocok" });
    }

    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var sheetName = String(payload.sheetName || "").trim();
    if (!sheetName) {
      return jsonResponse_({ ok: false, error: "sheetName wajib diisi" });
    }

    var sheet = ss.getSheetByName(sheetName);
    var sheetCreated = false;

    if (!sheet && payload.autoCreateFromPrevious) {
      sheet = createMonthlySheetFromTemplate_(ss, sheetName);
      sheetCreated = Boolean(sheet);
    }

    if (!sheet) {
      return jsonResponse_({ ok: false, error: 'Tab "' + sheetName + '" tidak ditemukan di Google Sheet.' });
    }

    // Baca header matriks INPUT SERVIS HARIAN PER TEKNISI di baris 43 (mulai kolom B sampai sebelum "Total Servis Harian")
    // Berhenti saat bertemu "Total Servis Harian" agar tidak menimpa tabel rumus Jasa Teknisi di sisi kanan (kolom L..R)!
    var headerValues = sheet.getRange(43, 2, 1, 25).getValues()[0]; // B43:Z43 -> index 0 = B (col 2)
    var headerToCol = {};
    for (var idx = 0; idx < headerValues.length; idx++) {
      var rawHeader = String(headerValues[idx] || "").trim();
      if (!rawHeader) continue;
      var normHeader = rawHeader.toUpperCase();
      if (normHeader === "TANGGAL") {
        continue;
      }
      if (normHeader === "TOTAL SERVIS HARIAN" || normHeader === "TOTAL JASA TEKNISI") {
        break;
      }
      if (!headerToCol[normHeader]) {
        headerToCol[normHeader] = idx + 2; // 1-based column number (B = 2)
      }
    }

    var rows = Array.isArray(payload.rows) ? payload.rows : [];
    var updatedDays = [];
    var matchedColumnsMap = {};
    var missingHeadersMap = {};

    for (var rIdx = 0; rIdx < rows.length; rIdx++) {
      var item = rows[rIdx];
      var day = parseInt(item.day, 10);
      if (isNaN(day) || day < 1 || day > 31) continue;

      var mainRow = 8 + day;      // Hari 1 -> R9, Hari 31 -> R39
      var serviceRow = 43 + day;  // Hari 1 -> R44, Hari 31 -> R74

      // Tulis HANYA sel input di tabel utama (JANGAN sentuh G,H,I,J,K,L,N,P,R,S,T)
      sheet.getRange(mainRow, 3).setValue(Number(item.pulsa || 0));          // C: Pulsa
      sheet.getRange(mainRow, 4).setValue(Number(item.voucherAqua || 0));    // D: Voucher / Aqua
      sheet.getRange(mainRow, 5).setValue(Number(item.aksesoris || 0));      // E: Aksesoris
      sheet.getRange(mainRow, 6).setValue(Number(item.modalAksesoris || 0)); // F: Modal Aksesoris
      sheet.getRange(mainRow, 13).setValue(Number(item.uangKeluar || 0));    // M: Uang Keluar
      sheet.getRange(mainRow, 15).setValue(Number(item.pulsaTrxCount || 0)); // O: Jml Trx Pulsa
      sheet.getRange(mainRow, 17).setValue(Number(item.serviceCount || 0));  // Q: Jml Servis

      // Tulis HANYA sel input omzet servis teknisi di baris 44..74 berdasarkan pencocokan header baris 43
      var techMap = item.technicianServices || {};
      var techKeys = Object.keys(techMap);
      for (var tIdx = 0; tIdx < techKeys.length; tIdx++) {
        var label = techKeys[tIdx];
        var colNum = headerToCol[String(label).trim().toUpperCase()];
        if (colNum) {
          sheet.getRange(serviceRow, colNum).setValue(Number(techMap[label] || 0));
          matchedColumnsMap[label] = true;
        } else {
          missingHeadersMap[label] = true;
        }
      }

      updatedDays.push(day);
    }

    SpreadsheetApp.flush();

    return jsonResponse_({
      ok: true,
      sheetName: sheetName,
      sheetCreated: sheetCreated,
      updatedDays: updatedDays,
      matchedColumns: Object.keys(matchedColumnsMap),
      missingHeaders: Object.keys(missingHeadersMap),
    });
  } catch (err) {
    return jsonResponse_({ ok: false, error: err && err.message ? err.message : String(err) });
  } finally {
    lock.releaseLock();
  }
}

function createMonthlySheetFromTemplate_(ss, targetSheetName) {
  var allSheets = ss.getSheets();
  var templateSheet = null;
  for (var i = allSheets.length - 1; i >= 0; i--) {
    var n = allSheets[i].getName();
    if (/^Chicha Mobile \(.+\)$/i.test(n)) {
      templateSheet = allSheets[i];
      break;
    }
  }
  if (!templateSheet) return null;

  var cloned = templateSheet.copyTo(ss);
  cloned.setName(targetSheetName);

  // Reset hanya sel input di tab baru agar rumus tetap utuh
  cloned.getRange("C9:F39").setValue(0);
  cloned.getRange("M9:M39").setValue(0);
  cloned.getRange("O9:O39").setValue(0);
  cloned.getRange("Q9:Q39").setValue(0);

  // Reset hanya kolom input teknisi di baris 44..74 (sebelum kolom Total Servis Harian)
  var headerRow = cloned.getRange(43, 2, 1, 12).getValues()[0];
  for (var c = 0; c < headerRow.length; c++) {
    var h = String(headerRow[c] || "").trim().toUpperCase();
    if (!h || h === "TANGGAL") continue;
    if (h === "TOTAL SERVIS HARIAN") break;
    cloned.getRange(44, c + 2, 31, 1).setValue(0);
  }

  return cloned;
}

function jsonResponse_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
