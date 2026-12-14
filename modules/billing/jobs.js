const { pool, withTransaction } = require('../../db');
const { addDays, todayWIB } = require('../../utils/datetime');
const { releaseRoom } = require('../../utils/room-status');
const { issueInvoice } = require('./invoice');

// Batas hari toleransi keterlambatan sebelum kontrak aktif diakhiri otomatis
function getOverdueTerminateDays() {
  const raw = Number(process.env.OVERDUE_TERMINATE_DAYS);
  return Number.isInteger(raw) && raw > 0 ? raw : 10;
}

// Job harian: akhiri kontrak menunggak, tutup kontrak berakhir, dan terbitkan invoice periodik
async function runDailyBilling() {
  const today = todayWIB();
  const batasTerbit = addDays(today, 7);
  const overdueDays = getOverdueTerminateDays();
  const batasTelat = addDays(today, -overdueDays);
  let issued = 0;
  let completedCount = 0;
  let terminatedCount = 0;

  // Kontrak active dengan invoice terbuka lewat batas hari dan tanpa payment hidup: terminated
  const overdue = (await pool.query(
    `SELECT c.id, c.room_id
     FROM tenancy_contracts c
     WHERE c.status = 'active'
       AND EXISTS (
         SELECT 1 FROM invoices i
         WHERE i.contract_id = c.id AND i.status IN ('unpaid', 'pending') AND i.due_date < $1
       )
       AND NOT EXISTS (
         SELECT 1 FROM payments p
         JOIN invoices i ON i.id = p.invoice_id
         WHERE i.contract_id = c.id AND p.status = 'pending' AND p.expires_at > now()
       )
     ORDER BY c.id`,
    [batasTelat]
  )).rows;
  for (const row of overdue) {
    try {
      await withTransaction(async (client) => {
        // Kunci kontrak: status atau pembayaran bisa berubah sejak pengecekan awal
        const c = (await client.query(
          `SELECT id, room_id, status FROM tenancy_contracts WHERE id = $1 FOR UPDATE`,
          [row.id]
        )).rows[0];
        if (!c || c.status !== 'active') return;
        const stillOverdue = await client.query(
          `SELECT 1 FROM invoices
           WHERE contract_id = $1 AND status IN ('unpaid', 'pending') AND due_date < $2 LIMIT 1`,
          [c.id, batasTelat]
        );
        if (stillOverdue.rows.length === 0) return;
        const livePayment = await client.query(
          `SELECT 1 FROM payments p
           JOIN invoices i ON i.id = p.invoice_id
           WHERE i.contract_id = $1 AND p.status = 'pending' AND p.expires_at > now() LIMIT 1`,
          [c.id]
        );
        if (livePayment.rows.length > 0) return;
        await client.query(
          `UPDATE invoices SET status = 'cancelled', paid_at = NULL
           WHERE contract_id = $1 AND status IN ('unpaid', 'pending')`,
          [c.id]
        );
        await client.query(
          `UPDATE tenancy_contracts SET status = 'terminated', terminated_at = now(), updated_at = now()
           WHERE id = $1`,
          [c.id]
        );
        await releaseRoom(client, c.room_id);
        terminatedCount += 1;
      });
    } catch (err) {
      console.error(`[job-harian] gagal mengakhiri kontrak menunggak #${row.id}:`, err.message);
    }
  }

  // Kontrak active dengan end_date sudah lewat dan tanpa invoice terbuka: completed, kamar dibebaskan
  const finished = (await pool.query(
    `SELECT c.id, c.room_id
     FROM tenancy_contracts c
     WHERE c.status = 'active' AND c.end_date IS NOT NULL AND c.end_date < $1
       AND NOT EXISTS (
         SELECT 1 FROM invoices i WHERE i.contract_id = c.id AND i.status IN ('unpaid', 'pending')
       )
     ORDER BY c.id`,
    [today]
  )).rows;
  for (const row of finished) {
    try {
      await withTransaction(async (client) => {
        // Kunci kontrak: status bisa berubah sejak pengecekan awal
        const c = (await client.query(
          `SELECT id, room_id, status FROM tenancy_contracts WHERE id = $1 FOR UPDATE`,
          [row.id]
        )).rows[0];
        if (!c || c.status !== 'active') return;
        const open = await client.query(
          `SELECT 1 FROM invoices WHERE contract_id = $1 AND status IN ('unpaid', 'pending') LIMIT 1`,
          [c.id]
        );
        if (open.rows.length > 0) return;
        await client.query(
          `UPDATE tenancy_contracts SET status = 'completed', updated_at = now() WHERE id = $1`,
          [c.id]
        );
        await releaseRoom(client, c.room_id);
        completedCount += 1;
      });
    } catch (err) {
      console.error(`[job-harian] gagal menutup kontrak #${row.id}:`, err.message);
    }
  }

  // Kontrak active tanpa invoice terbuka: terbitkan invoice bila next_due_date sampai tujuh hari, tidak melewati end_date
  const due = (await pool.query(
    `SELECT id, monthly_rate, next_due_date, end_date
     FROM tenancy_contracts
     WHERE status = 'active' AND next_due_date IS NOT NULL AND next_due_date <= $1
       AND (end_date IS NULL OR next_due_date <= end_date)
       AND NOT EXISTS (
         SELECT 1 FROM invoices i WHERE i.contract_id = tenancy_contracts.id AND i.status IN ('unpaid', 'pending')
       )
     ORDER BY id`,
    [batasTerbit]
  )).rows;
  for (const row of due) {
    try {
      await withTransaction(async (client) => {
        // Kunci kontrak: status bisa berubah sejak pengecekan awal
        const c = (await client.query(
          `SELECT id, monthly_rate, next_due_date, end_date, status FROM tenancy_contracts WHERE id = $1 FOR UPDATE`,
          [row.id]
        )).rows[0];
        if (!c || c.status !== 'active' || !c.next_due_date) return;
        if (c.end_date && c.next_due_date > c.end_date) return;
        const inv = await issueInvoice(c, client);
        if (inv) issued += 1;
      });
    } catch (err) {
      console.error(`[job-harian] gagal menerbitkan invoice kontrak #${row.id}:`, err.message);
    }
  }

  return { issued, completed: completedCount, terminated: terminatedCount };
}

// Job 15 menit: payment pending yang kedaluwarsa jadi expire, invoice kembali unpaid
async function expirePayments() {
  let expired = 0;

  const stale = (await pool.query(
    `SELECT id FROM payments WHERE status = 'pending' AND expires_at <= now() ORDER BY id`
  )).rows;
  for (const row of stale) {
    try {
      await withTransaction(async (client) => {
        // Kunci payment: status bisa berubah sejak pengecekan awal
        const p = (await client.query(
          `SELECT id, invoice_id, status FROM payments WHERE id = $1 FOR UPDATE`,
          [row.id]
        )).rows[0];
        if (!p || p.status !== 'pending') return;
        await client.query(
          `UPDATE payments SET status = 'expire', updated_at = now() WHERE id = $1`,
          [p.id]
        );
        // Invoice kembali unpaid hanya bila statusnya masih pending dan tidak ada payment hidup lain
        await client.query(
          `UPDATE invoices SET status = 'unpaid'
           WHERE id = $1 AND status = 'pending'
             AND NOT EXISTS (
               SELECT 1 FROM payments
               WHERE invoice_id = $1 AND status = 'pending' AND expires_at > now()
             )`,
          [p.invoice_id]
        );
        expired += 1;
      });
    } catch (err) {
      console.error(`[job-kedaluwarsa] gagal mengexpirkan payment #${row.id}:`, err.message);
    }
  }

  return { expired };
}

module.exports = { runDailyBilling, expirePayments };